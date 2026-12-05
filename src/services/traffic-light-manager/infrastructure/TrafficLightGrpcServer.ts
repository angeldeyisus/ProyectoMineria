import * as grpc from '@grpc/grpc-js';
import { ILogger } from '../../../shared/domain/ports/ILogger';
import { loadMvtsGrpcPackage } from '../../../shared/protocols/GrpcLoader';
import { TrafficLightControlService } from '../application/TrafficLightControlService';

interface GrpcChangeLightStateRequest {
  traffic_light_id: string;
  target_color: string;
  control_mode: string;
  requested_by: string;
  reason: string;
}

/**
 * Adaptador de entrada gRPC para el Gestor de Semáforos.
 * Permite que otros servicios (Motor de Congestiones / WS Gateway y Reportes)
 * invoquen comandos tipados de baja latencia sobre HTTP/2 + Protobuf.
 */
export class TrafficLightGrpcServer {
  private readonly server = new grpc.Server();

  constructor(
    private readonly controlService: TrafficLightControlService,
    private readonly logger: ILogger
  ) {}

  public async start(host: string, port: number): Promise<void> {
    const pkg = loadMvtsGrpcPackage();

    this.server.addService(pkg.TrafficLightControlService.service, {
      ChangeLightState: async (
        call: grpc.ServerUnaryCall<GrpcChangeLightStateRequest, Record<string, unknown>>,
        callback: grpc.sendUnaryData<Record<string, unknown>>
      ) => {
        try {
          const req = call.request;
          const result = await this.controlService.changeLightState({
            trafficLightId: req.traffic_light_id,
            targetColor: req.target_color,
            controlMode: req.control_mode === 'CONTROL_MODE_UNSPECIFIED' ? 'MANUAL' : req.control_mode,
            requestedBy: req.requested_by || 'OPERADOR_WS_GRPC',
            reason: req.reason || 'Orden remota vía gRPC',
            sourceProtocol: 'gRPC'
          });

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
          callback({ code, message });
        }
      },

      GetTrafficLightsSnapshot: (
        _call: grpc.ServerUnaryCall<Record<string, unknown>, Record<string, unknown>>,
        callback: grpc.sendUnaryData<Record<string, unknown>>
      ) => {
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

    await new Promise<void>((resolve, reject) => {
      this.server.bindAsync(`${host}:${port}`, grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
        if (err) {
          reject(err);
          return;
        }
        this.logger.info(`Servidor gRPC TrafficLightControlService escuchando en ${host}:${boundPort}`);
        resolve();
      });
    });
  }

  public async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.tryShutdown(() => resolve());
    });
  }
}
