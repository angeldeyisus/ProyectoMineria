import * as grpc from '@grpc/grpc-js';
import {
  IdentityMaterials,
  loadSecurityConfig,
  MvtsSecurityConfig,
  readIdentityMaterials
} from './SecurityConfig';
import {
  GrpcOperation,
  isControllerIdentity,
  isServiceIdentity,
  isVehicleIdentity,
  mayCallGrpc,
  MvtsIdentity,
  ServiceIdentity
} from './SecurityPolicy';

/** Llamada gRPC entrante de la que solo necesitamos el contexto de autenticación TLS. */
export interface GrpcAuthenticatedCall {
  getAuthContext(): { transportSecurityType?: string; sslPeerCertificate?: { subject?: { CN?: unknown } } };
}

export type GrpcAuthorizationResult =
  | { readonly allowed: true; readonly identity: MvtsIdentity | null }
  | { readonly allowed: false; readonly error: Partial<grpc.StatusObject> };

/** Tiempo máximo por defecto de una llamada gRPC (ms) si el cliente no indica otro. */
export const DEFAULT_GRPC_DEADLINE_MS = 5000;

export function grpcDeadline(ms = DEFAULT_GRPC_DEADLINE_MS): Date {
  return new Date(Date.now() + ms);
}

/**
 * Seguridad del canal gRPC para una identidad concreta del sistema.
 *
 * - Modo "secure": TLS mutuo (mTLS). El servidor exige certificado de cliente emitido
 *   por la CA local y el cliente verifica que el servidor sea la identidad esperada
 *   (p. ej. "vehicle-manager"), no solo "alguien con certificado de la CA".
 * - Modo "demo": canal sin cifrar y sin autorización (requiere consentimiento explícito
 *   en el orquestador). Se mantiene para la demostración local heredada.
 */
export class GrpcSecurity {
  private constructor(
    public readonly mode: 'demo' | 'secure',
    public readonly identity: MvtsIdentity,
    private readonly materials: IdentityMaterials | null
  ) {}

  public static forIdentity(
    identity: MvtsIdentity,
    config: MvtsSecurityConfig = loadSecurityConfig()
  ): GrpcSecurity {
    if (config.mode === 'secure') {
      return new GrpcSecurity('secure', identity, readIdentityMaterials(config, identity));
    }
    return new GrpcSecurity('demo', identity, null);
  }

  /** Para pruebas: construye la seguridad a partir de materiales ya cargados. */
  public static fromMaterials(identity: MvtsIdentity, materials: IdentityMaterials): GrpcSecurity {
    return new GrpcSecurity('secure', identity, materials);
  }

  public get isSecure(): boolean {
    return this.mode === 'secure';
  }

  public serverCredentials(): grpc.ServerCredentials {
    if (!this.materials) return grpc.ServerCredentials.createInsecure();
    return grpc.ServerCredentials.createSsl(
      this.materials.ca,
      [{ cert_chain: this.materials.cert, private_key: this.materials.key }],
      true // checkClientCertificate: sin certificado válido de la CA no hay handshake
    );
  }

  public channelCredentials(): grpc.ChannelCredentials {
    if (!this.materials) return grpc.credentials.createInsecure();
    return grpc.credentials.createSsl(this.materials.ca, this.materials.key, this.materials.cert);
  }

  /**
   * Opciones de canal para un cliente: en modo seguro fija el nombre que debe
   * aparecer en el certificado del servidor (SAN DNS:<identidad>), de modo que un
   * camión o semáforo con certificado válido no pueda hacerse pasar por un servicio.
   */
  public clientChannelOptions(expectedServer: ServiceIdentity): grpc.ChannelOptions {
    return this.materials ? { 'grpc.ssl_target_name_override': expectedServer } : {};
  }

  /**
   * Autoriza una llamada entrante según la política central (mayCallGrpc).
   * La identidad SIEMPRE sale del certificado verificado por TLS, nunca del payload.
   */
  public authorize(
    call: GrpcAuthenticatedCall,
    operation: GrpcOperation,
    vehicleId?: string
  ): GrpcAuthorizationResult {
    if (!this.isSecure) return { allowed: true, identity: null };

    const peer = verifiedGrpcPeerIdentity(call);
    if (!peer) {
      return {
        allowed: false,
        error: { code: grpc.status.UNAUTHENTICATED, details: 'Certificado de cliente ausente o no reconocido' }
      };
    }
    if (!mayCallGrpc(peer, operation, vehicleId)) {
      return {
        allowed: false,
        error: {
          code: grpc.status.PERMISSION_DENIED,
          details: `La identidad ${peer} no está autorizada para ${operation}` +
            (vehicleId !== undefined ? ` sobre el vehículo ${vehicleId}` : '')
        }
      };
    }
    return { allowed: true, identity: peer };
  }
}

/**
 * grpc-js solo expone sslPeerCertificate cuando el handshake TLS terminó y el
 * certificado fue validado contra la CA (checkClientCertificate = true).
 */
export function verifiedGrpcPeerIdentity(call: GrpcAuthenticatedCall): MvtsIdentity | null {
  const ctx = call.getAuthContext();
  if (ctx.transportSecurityType !== 'ssl') return null;
  const cn = ctx.sslPeerCertificate?.subject?.CN;
  if (typeof cn !== 'string') return null;
  return isServiceIdentity(cn) || isVehicleIdentity(cn) || isControllerIdentity(cn) ? cn : null;
}

/** Validación de entradas de texto comunes a los RPC. Lanza Error con mensaje claro. */
export function requireText(value: unknown, field: string, maxLength = 64, optional = false): string {
  if (value === undefined || value === null || value === '') {
    if (optional) return '';
    throw new Error(`El campo ${field} es obligatorio`);
  }
  if (typeof value !== 'string') throw new Error(`El campo ${field} debe ser texto`);
  const trimmed = value.trim();
  if (!optional && trimmed.length === 0) throw new Error(`El campo ${field} es obligatorio`);
  if (trimmed.length > maxLength) throw new Error(`El campo ${field} excede ${maxLength} caracteres`);
  // Sin caracteres de control (evita inyección en logs/CSV/trazas)
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new Error(`El campo ${field} contiene caracteres no permitidos`);
  return trimmed;
}
