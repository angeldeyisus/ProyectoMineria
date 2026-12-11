import * as grpc from '@grpc/grpc-js';
import { ILogger } from '../../../shared/domain/ports/ILogger';
import { loadMvtsGrpcPackage } from '../../../shared/protocols/GrpcLoader';
import { GrpcSecurity, requireText } from '../../../shared/security/GrpcSecurity';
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

/** Tope físico razonable para un camión minero de acarreo (toneladas por viaje). */
const MAX_TONS_PER_DELIVERY = 500;

/**
 * Adaptador de entrada gRPC para el Gestor de Vehículos.
 * Expone VehicleDeliveryService sobre HTTP/2 + Protocol Buffers.
 *
 * Seguridad (modo "secure"): TLS mutuo con la CA local y autorización por método:
 *  - ReportMaterialDelivery: solo el camión cuyo certificado (CN) coincide con vehicle_id.
 *  - GetFleetSnapshot: solo el servicio report-generator.
 */
export class VehicleGrpcServer {
  private readonly server = new grpc.Server();

  constructor(
    private readonly deliveryService: MaterialDeliveryService,
    private readonly trackingService: VehicleTrackingService,
    private readonly logger: ILogger,
    private readonly security: GrpcSecurity = GrpcSecurity.forIdentity('vehicle-manager')
  ) {}

  public async start(host: string, port: number): Promise<number> {
    const pkg = loadMvtsGrpcPackage();

    this.server.addService(pkg.VehicleDeliveryService.service, {
      ReportMaterialDelivery: async (
        call: grpc.ServerUnaryCall<GrpcMaterialDeliveryRequest, Record<string, unknown>>,
        callback: grpc.sendUnaryData<Record<string, unknown>>
      ) => {
        const req = call.request;
        const auth = this.security.authorize(call, 'ReportMaterialDelivery', req.vehicle_id);
        if (!auth.allowed) {
          this.logger.warn('gRPC ReportMaterialDelivery rechazado', {
            vehicleId: req.vehicle_id,
            reason: auth.error.details
          });
          callback(auth.error);
          return;
        }

        let input;
        try {
          if (!Number.isFinite(req.quantity_tons) || req.quantity_tons > MAX_TONS_PER_DELIVERY) {
            throw new Error(`La cantidad debe ser un número entre 0 y ${MAX_TONS_PER_DELIVERY} toneladas`);
          }
          const deliveredAt = requireText(req.delivered_at, 'delivered_at', 40, true);
          if (deliveredAt && Number.isNaN(Date.parse(deliveredAt))) {
            throw new Error('delivered_at debe ser una fecha ISO-8601 válida');
          }
          input = {
            deliveryId: requireText(req.delivery_id, 'delivery_id', 64, true),
            vehicleId: requireText(req.vehicle_id, 'vehicle_id', 32),
            vehicleName: requireText(req.vehicle_name, 'vehicle_name', 64, true),
            materialType: requireText(req.material_type, 'material_type', 32),
            quantityTons: req.quantity_tons,
            originZone: requireText(req.origin_zone, 'origin_zone', 64, true),
            destinationZone: requireText(req.destination_zone, 'destination_zone', 64, true),
            deliveredAt
          };
        } catch (err) {
          callback({ code: grpc.status.INVALID_ARGUMENT, details: (err as Error).message });
          return;
        }

        try {
          const recorded = await this.deliveryService.recordDelivery(input);
          callback(null, {
            accepted: true,
            delivery_id: recorded.id,
            message: `Entrega de ${recorded.quantityTons}t de ${recorded.materialType} registrada correctamente`,
            recorded_at: new Date().toISOString()
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Error registrando entrega';
          // Errores de validación del dominio -> INVALID_ARGUMENT; duplicados -> ALREADY_EXISTS
          const code = /UNIQUE|duplicad/i.test(message) ? grpc.status.ALREADY_EXISTS : grpc.status.INVALID_ARGUMENT;
          callback({ code, details: message });
        }
      },

      GetFleetSnapshot: (
        call: grpc.ServerUnaryCall<Record<string, unknown>, Record<string, unknown>>,
        callback: grpc.sendUnaryData<Record<string, unknown>>
      ) => {
        const auth = this.security.authorize(call, 'GetFleetSnapshot');
        if (!auth.allowed) {
          this.logger.warn('gRPC GetFleetSnapshot rechazado', { reason: auth.error.details });
          callback(auth.error);
          return;
        }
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
          callback({ code: grpc.status.INTERNAL, details: message });
        }
      }
    });

    return new Promise<number>((resolve, reject) => {
      this.server.bindAsync(`${host}:${port}`, this.security.serverCredentials(), (err, boundPort) => {
        if (err) {
          reject(err);
          return;
        }
        this.logger.info(
          `Servidor gRPC VehicleDeliveryService escuchando en ${host}:${boundPort} ` +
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
