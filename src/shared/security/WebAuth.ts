import crypto from 'node:crypto';
import { WebRole } from './SecurityPolicy';

export interface WebPrincipal {
  readonly role: WebRole;
  readonly subject: string;
  /** Expiración en segundos desde epoch. */
  readonly exp: number;
}

export interface WebCredentials {
  readonly operator: { readonly user: string; readonly password: string };
  readonly manager: { readonly user: string; readonly password: string };
}

export const MIN_WEB_PASSWORD_LENGTH = 12;

const b64 = (data: Buffer | string): string => Buffer.from(data).toString('base64url');

/**
 * Tokens de sesión web firmados con HMAC-SHA256 (llave `web-session.key`).
 * Formato: base64url(JSON{r,s,e}).base64url(HMAC). Sin estado en servidor: cada
 * microservicio con la misma llave puede validar al cliente sin consultar a otro.
 */
export class WebAuthenticator {
  constructor(
    private readonly sessionKey: Buffer,
    private readonly ttlSeconds = 2 * 60 * 60,
    private readonly now: () => number = () => Date.now()
  ) {
    if (sessionKey.length < 32) {
      throw new Error('La llave de sesiones web debe tener al menos 32 bytes');
    }
  }

  public issueToken(role: WebRole, subject: string): { token: string; expiresAt: number } {
    const exp = Math.floor(this.now() / 1000) + this.ttlSeconds;
    const body = b64(JSON.stringify({ r: role, s: subject, e: exp }));
    return { token: `${body}.${this.sign(body)}`, expiresAt: exp };
  }

  public verifyToken(token: string | undefined | null): WebPrincipal | null {
    if (!token || token.length > 1024) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [body, signature] = parts;
    const expected = Buffer.from(this.sign(body));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
    try {
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
        r?: unknown; s?: unknown; e?: unknown;
      };
      if ((claims.r !== 'operator' && claims.r !== 'manager') ||
          typeof claims.s !== 'string' || typeof claims.e !== 'number') return null;
      if (claims.e <= Math.floor(this.now() / 1000)) return null;
      return { role: claims.r, subject: claims.s, exp: claims.e };
    } catch {
      return null;
    }
  }

  private sign(body: string): string {
    return b64(crypto.createHmac('sha256', this.sessionKey).update(body).digest());
  }
}

/** Compara en tiempo constante sin filtrar la longitud (se comparan hashes). */
export function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Credenciales de demostración tomadas del entorno; nunca del repositorio.
 * En modo seguro faltan -> error (fallo cerrado).
 */
export function loadWebCredentials(env: NodeJS.ProcessEnv = process.env): WebCredentials {
  const operatorPassword = env.MVTS_OPERATOR_PASSWORD ?? '';
  const managerPassword = env.MVTS_MANAGER_PASSWORD ?? '';
  for (const [name, value] of [
    ['MVTS_OPERATOR_PASSWORD', operatorPassword],
    ['MVTS_MANAGER_PASSWORD', managerPassword]
  ]) {
    if (value.length < MIN_WEB_PASSWORD_LENGTH) {
      throw new Error(`${name} es obligatoria en modo seguro (mínimo ${MIN_WEB_PASSWORD_LENGTH} caracteres)`);
    }
  }
  if (safeEqual(operatorPassword, managerPassword)) {
    throw new Error('Las contraseñas de operador y gerencia deben ser distintas');
  }
  return {
    operator: { user: env.MVTS_OPERATOR_USER ?? 'operador', password: operatorPassword },
    manager: { user: env.MVTS_MANAGER_USER ?? 'gerencia', password: managerPassword }
  };
}

export function checkLogin(
  credentials: WebCredentials,
  role: WebRole,
  user: unknown,
  password: unknown
): boolean {
  if (typeof user !== 'string' || typeof password !== 'string' || user.length > 64 || password.length > 256) {
    return false;
  }
  const expected = credentials[role];
  // Evaluar ambas comparaciones siempre para no revelar cuál falló.
  const userOk = safeEqual(user, expected.user);
  const passOk = safeEqual(password, expected.password);
  return userOk && passOk;
}
