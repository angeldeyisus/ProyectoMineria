import * as grpc from '@grpc/grpc-js';
import { TrafficLightColor, TrafficLightControlMode } from '../../../shared/domain/entities/TrafficLight';
import { loadMvtsGrpcPackage } from '../../../shared/protocols/GrpcLoader';
import { GrpcSecurity, grpcDeadline } from '../../../shared/security/GrpcSecurity';

export interface RemoteChangeLightResponse {
  readonly success: boolean;
  readonly trafficLightId: string;
  readonly previousColor: string;
  readonly currentColor: string;
  readonly controlMode: string;
  readonly message: string;
}

/**
 * Cliente gRPC usado por el Motor de Congestiones / Gateway WebSocket para enviar
 * órdenes de cambio de semáforo tipadas y de baja latencia al Gestor de Semáforos.
 */
export class TrafficLightGrpcClient {
  private readonly client: grpc.Client & {
    ChangeLightState: (
      req: Record<string, unknown>,
      options: grpc.CallOptions,
      cb: (err: grpc.ServiceError | null, res: Record<string, unknown>) => void
    ) => void;
  };

  constructor(
    host: string,
    port: number,
    security: GrpcSecurity = GrpcSecurity.forIdentity('congestion-engine')
  ) {
    const pkg = loadMvtsGrpcPackage();
    // mTLS: se presenta como "congestion-engine" y exige que el servidor sea "traffic-light-manager"
    this.client = new pkg.TrafficLightControlService(
      `${host}:${port}`,
      security.channelCredentials(),
      security.clientChannelOptions('traffic-light-manager')
    ) as unknown as typeof this.client;
  }

  public changeLightState(params: {
    trafficLightId: string;
    targetColor: TrafficLightColor;
    controlMode: TrafficLightControlMode;
    requestedBy: string;
    reason: string;
  }): Promise<RemoteChangeLightResponse> {
    return new Promise((resolve, reject) => {
      const deadline = grpcDeadline();
      this.client.ChangeLightState(
        {
          traffic_light_id: params.trafficLightId,
          target_color: params.targetColor,
          control_mode: params.controlMode,
          requested_by: params.requestedBy,
          reason: params.reason
        },
        { deadline },
        (err, res) => {
          if (err) {
            reject(err);
            return;
          }
          resolve({
            success: Boolean(res.success),
            trafficLightId: String(res.traffic_light_id),
            previousColor: String(res.previous_color),
            currentColor: String(res.current_color),
            controlMode: String(res.control_mode),
            message: String(res.message)
          });
        }
      );
    });
  }

  public close(): void {
    this.client.close();
  }
}
