import * as grpc from '@grpc/grpc-js';
import { ILogger } from '../../../shared/domain/ports/ILogger';
import { loadMvtsGrpcPackage } from '../../../shared/protocols/GrpcLoader';
import { GrpcSecurity, requireText } from '../../../shared/security/GrpcSecurity';
import { isControllerIdentity } from '../../../shared/security/SecurityPolicy';
import { TrafficLightControlService } from '../application/TrafficLightControlService';

interface GrpcChangeLightStateRequest {
  traffic_light_id: string;
  target_color: string;
  control_mode: string;
  requested_by: string;
  reason: string;
}

const VALID_COLORS = ['GREEN', 'YELLOW', 'RED'];
const VALID_MODES = ['AUTO', 'MANUAL', 'CONTROL_MODE_UNSPECIFIED', ''];

/**
 * Adaptador de entrada gRPC para el Gestor de Semáforos.
 * Permite que otros servicios (Motor de Congestiones / WS Gateway y Reportes)
 * invoquen comandos tipados de baja latencia sobre HTTP/2 + Protobuf.
 *
 * Seguridad (modo "secure"): TLS mutuo con la CA local y autorización por método:
 *  - ChangeLightState: solo congestion-engine (único servicio que ordena cambios).
 *  - GetTrafficLightsSnapshot: solo report-generator.
 */
export class TrafficLightGrpcServer {
  private readonly server = new grpc.Server();

  constructor(
    private readonly controlService: TrafficLightControlService,
    private readonly logger: ILogger,
    private readonly security: GrpcSecurity = GrpcSecurity.forIdentity('traffic-light-manager')
  ) {}

  public async start(host: string, port: number): Promise<number> {
    const pkg = loadMvtsGrpcPackage();

    this.server.addService(pkg.TrafficLightControlService.service, {
      ChangeLightState: async (
        call: grpc.ServerUnaryCall<GrpcChangeLightStateRequest, Record<string, unknown>>,
        callback: grpc.sendUnaryData<Record<string, unknown>>
      ) => {
        const req = call.request;
        const auth = this.security.authorize(call, 'ChangeLightState');
        if (!auth.allowed) {
          this.logger.warn('gRPC ChangeLightState rechazado', {
            trafficLightId: req.traffic_light_id,
            reason: auth.error.details
          });
          callback(auth.error);
          return;
        }

        let input;
        try {
          const trafficLightId = requireText(req.traffic_light_id, 'traffic_light_id', 16);
          if (!isControllerIdentity(trafficLightId)) {
            throw new Error(`Semáforo desconocido: ${trafficLightId}`);
          }
          if (!VALID_COLORS.includes(req.target_color)) {
            throw new Error(`Color de semáforo inválido: ${req.target_color}. Use GREEN, YELLOW o RED.`);
          }
          if (!VALID_MODES.includes(req.control_mode ?? '')) {
            throw new Error(`Modo de control inválido: ${req.control_mode}`);
          }
          const requestedBy = requireText(req.requested_by, 'requested_by', 64, true) || 'OPERADOR_WS_GRPC';
          input = {
            trafficLightId,
            targetColor: req.target_color,
            controlMode: req.control_mode === 'AUTO' ? 'AUTO' : 'MANUAL',
            // Auditoría: se registra quién lo pidió Y qué servicio autenticado lo ejecutó
            requestedBy: auth.identity ? `${requestedBy} via ${auth.identity}` : requestedBy,
            reason: requireText(req.reason, 'reason', 200, true) || 'Orden remota vía gRPC',
            sourceProtocol: 'gRPC' as const
          };
        } catch (err) {
          const message = (err as Error).message;
          const code = message.startsWith('Semáforo desconocido') ? grpc.status.NOT_FOUND : grpc.status.INVALID_ARGUMENT;
          callback({ code, details: message });
          return;
        }

        try {
          const result = await this.controlService.changeLightState(input);
          callback(null, {
            success: true,
            traffic_light_id: result.trafficLight.id,
            previous_color: result.previousColor,
            current_color: result.trafficLight.color,
            control_mode: result.trafficLight.controlMode,
            message: result.message,
            updated_at: result.trafficLight.updatedAt
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Error cambiando estado del semáforo';
          const code = message.includes('no encontrado') ? grpc.status.NOT_FOUND : grpc.status.INVALID_ARGUMENT;
          callback({ code, details: message });
        }
      },

      GetTrafficLightsSnapshot: (
        call: grpc.ServerUnaryCall<Record<string, unknown>, Record<string, unknown>>,
        callback: grpc.sendUnaryData<Record<string, unknown>>
      ) => {
        const auth = this.security.authorize(call, 'GetTrafficLightsSnapshot');
        if (!auth.allowed) {
          this.logger.warn('gRPC GetTrafficLightsSnapshot rechazado', { reason: auth.error.details });
          callback(auth.error);
          return;
        }
        const lights = this.controlService.getAllTrafficLights();
        callback(null, {
          traffic_lights: lights.map((l) => ({
            id: l.id,
            name: l.name,
            zone: l.zone,
            color: l.color,
            control_mode: l.controlMode,
            connected: l.connected,
            queued_vehicles: l.queuedVehiclesSensor,
            updated_at: l.updatedAt
          })),
          generated_at: new Date().toISOString()
        });
      }
    });

    return new Promise<number>((resolve, reject) => {
      this.server.bindAsync(`${host}:${port}`, this.security.serverCredentials(), (err, boundPort) => {
        if (err) {
          reject(err);
          return;
        }
        this.logger.info(
          `Servidor gRPC TrafficLightControlService escuchando en ${host}:${boundPort} ` +
            (this.security.isSecure ? '(mTLS + autorización por método)' : '(MODO DEMO SIN CIFRAR)')
        );
        resolve(boundPort);
      });
    });
  }

  public async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.tryShutdown(() => resolve());
    });
  }
}
