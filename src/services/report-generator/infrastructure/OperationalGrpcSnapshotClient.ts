import * as grpc from '@grpc/grpc-js';
import { loadMvtsGrpcPackage } from '../../../shared/protocols/GrpcLoader';
import { GrpcSecurity, grpcDeadline } from '../../../shared/security/GrpcSecurity';

export interface LiveOperationalSnapshot {
  readonly fleet: {
    readonly totalVehicles: number;
    readonly activeVehicles: number;
    readonly stoppedVehicles: number;
    readonly reachable: boolean;
  };
  readonly trafficLights: {
    readonly totalLights: number;
    readonly redLights: number;
    readonly manualLights: number;
    readonly reachable: boolean;
  };
}

/**
 * Cliente gRPC interno utilizado por el Generador de Reportes para enriquecer
 * el resumen ejecutivo con estado operacional vivo desde Gestor de Vehículos y Gestor de Semáforos.
 */
export class OperationalGrpcSnapshotClient {
  private readonly vehicleClient: grpc.Client & {
    GetFleetSnapshot: (
      req: Record<string, unknown>,
      opts: grpc.CallOptions,
      cb: (err: grpc.ServiceError | null, res: Record<string, unknown>) => void
    ) => void;
  };
  private readonly lightClient: grpc.Client & {
    GetTrafficLightsSnapshot: (
      req: Record<string, unknown>,
      opts: grpc.CallOptions,
      cb: (err: grpc.ServiceError | null, res: Record<string, unknown>) => void
    ) => void;
  };

  constructor(
    vehicleGrpcAddress: string,
    lightGrpcAddress: string,
    security: GrpcSecurity = GrpcSecurity.forIdentity('report-generator')
  ) {
    const pkg = loadMvtsGrpcPackage();
    // mTLS: se presenta como "report-generator" y verifica la identidad de cada servidor
    this.vehicleClient = new pkg.VehicleDeliveryService(
      vehicleGrpcAddress,
      security.channelCredentials(),
      security.clientChannelOptions('vehicle-manager')
    ) as unknown as typeof this.vehicleClient;

    this.lightClient = new pkg.TrafficLightControlService(
      lightGrpcAddress,
      security.channelCredentials(),
      security.clientChannelOptions('traffic-light-manager')
    ) as unknown as typeof this.lightClient;
  }

  public async fetchSnapshot(): Promise<LiveOperationalSnapshot> {
    const [fleet, trafficLights] = await Promise.all([this.fetchFleet(), this.fetchLights()]);
    return { fleet, trafficLights };
  }

  public close(): void {
    this.vehicleClient.close();
    this.lightClient.close();
  }

  private fetchFleet(): Promise<LiveOperationalSnapshot['fleet']> {
    return new Promise((resolve) => {
      this.vehicleClient.GetFleetSnapshot({}, { deadline: grpcDeadline(2000) }, (err, res) => {
        if (err || !res) {
          resolve({ totalVehicles: 0, activeVehicles: 0, stoppedVehicles: 0, reachable: false });
          return;
        }
        resolve({
          totalVehicles: Number(res.total_vehicles ?? 0),
          activeVehicles: Number(res.active_vehicles ?? 0),
          stoppedVehicles: Number(res.stopped_vehicles ?? 0),
          reachable: true
        });
      });
    });
  }

  private fetchLights(): Promise<LiveOperationalSnapshot['trafficLights']> {
    return new Promise((resolve) => {
      this.lightClient.GetTrafficLightsSnapshot({}, { deadline: grpcDeadline(2000) }, (err, res) => {
        if (err || !res) {
          resolve({ totalLights: 0, redLights: 0, manualLights: 0, reachable: false });
          return;
        }
        const lights = (res.traffic_lights as Array<{ color: string; control_mode: string }>) ?? [];
        resolve({
          totalLights: lights.length,
          redLights: lights.filter((l) => l.color === 'RED').length,
          manualLights: lights.filter((l) => l.control_mode === 'MANUAL').length,
          reachable: true
        });
      });
    });
  }
}
