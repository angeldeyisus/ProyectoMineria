import * as grpc from '@grpc/grpc-js';
import { ILogger } from '../../../shared/domain/ports/ILogger';
import { loadMvtsGrpcPackage } from '../../../shared/protocols/GrpcLoader';
import { MaterialDeliveryService } from '../application/MaterialDeliveryService';
import { VehicleTrackingService } from '../application/VehicleTrackingService';

interface GrpcMaterialDeliveryRequest {
  delivery_id: string;
  vehicle_id: string;
  vehicle_name: string;
  material_type: string;
  quantity_tons: number;
  origin_zone: string;
  destination_zone: string;
  delivered_at: string;
}

/**
 * Adaptador de entrada gRPC para el Gestor de Vehículos.
 * Expone VehicleDeliveryService sobre HTTP/2 + Protocol Buffers.
 */
export class VehicleGrpcServer {
  private readonly server = new grpc.Server();

  constructor(
    private readonly deliveryService: MaterialDeliveryService,
    private readonly trackingService: VehicleTrackingService,
    private readonly logger: ILogger
  ) {}

  public async start(host: string, port: number): Promise<void> {
    const pkg = loadMvtsGrpcPackage();

    this.server.addService(pkg.VehicleDeliveryService.service, {
      ReportMaterialDelivery: async (
        call: grpc.ServerUnaryCall<GrpcMaterialDeliveryRequest, Record<string, unknown>>,
        callback: grpc.sendUnaryData<Record<string, unknown>>
      ) => {
        try {
          const req = call.request;
          const recorded = await this.deliveryService.recordDelivery({
            deliveryId: req.delivery_id,
            vehicleId: req.vehicle_id,
            vehicleName: req.vehicle_name,
            materialType: req.material_type,
            quantityTons: req.quantity_tons,
            originZone: req.origin_zone,
            destinationZone: req.destination_zone,
            deliveredAt: req.delivered_at
          });

          callback(null, {
            accepted: true,
            delivery_id: recorded.id,
            message: `Entrega de ${recorded.quantityTons}t de ${recorded.materialType} registrada correctamente`,
            recorded_at: new Date().toISOString()
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Error registrando entrega';
          callback({ code: grpc.status.INVALID_ARGUMENT, message });
        }
      },

      GetFleetSnapshot: (
        _call: grpc.ServerUnaryCall<Record<string, unknown>, Record<string, unknown>>,
        callback: grpc.sendUnaryData<Record<string, unknown>>
      ) => {
        try {
          const vehicles = this.trackingService.getAllVehicles();
          const active = vehicles.filter((v) => v.status !== 'OFFLINE').length;
          const stopped = vehicles.filter(
            (v) => v.status === 'WAITING_LIGHT' || v.status === 'CONGESTED' || v.speedKmh < 2
          ).length;

          callback(null, {
            total_vehicles: vehicles.length,
            active_vehicles: active,
            stopped_vehicles: stopped,
            vehicles: vehicles.map((v) => ({
              vehicle_id: v.id,
              name: v.name,
              status: v.status,
              speed_kmh: v.speedKmh,
              current_zone: v.currentZone,
              current_material: v.materialType,
              current_load_tons: v.currentLoadTons
            })),
            generated_at: new Date().toISOString()
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Error generando snapshot de flota';
          callback({ code: grpc.status.INTERNAL, message });
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      this.server.bindAsync(`${host}:${port}`, grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
        if (err) {
          reject(err);
          return;
        }
        this.logger.info(`Servidor gRPC VehicleDeliveryService escuchando en ${host}:${boundPort}`);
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
