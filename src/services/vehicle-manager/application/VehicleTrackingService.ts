import crypto from 'node:crypto';
import { Vehicle, VehicleStatus, VehicleTelemetryPayload } from '../../../shared/domain/entities/Vehicle';
import { ILogger } from '../../../shared/domain/ports/ILogger';
import { IMessagePublisher } from '../../../shared/domain/ports/IMessagingPort';
import { IVehicleReader, IVehicleWriter } from '../../../shared/domain/ports/IVehicleRepository';
import { MQTT_TOPICS, ProtocolTraceEvent } from '../../../shared/protocols/MqttTopics';

/**
 * SRP + DIP: Gestiona exclusivamente el estado en tiempo real y rastreo de vehículos.
 * Depende solo de interfaces (puertos), nunca de SQLite ni de librerías MQTT concretas.
 */
export class VehicleTrackingService {
  private readonly historyCounters = new Map<string, number>();

  constructor(
    private readonly vehicleReader: IVehicleReader,
    private readonly vehicleWriter: IVehicleWriter,
    private readonly publisher: IMessagePublisher,
    private readonly logger: ILogger
  ) {}

  public async handleTelemetry(payload: VehicleTelemetryPayload): Promise<Vehicle> {
    const vehicle: Vehicle = {
      id: payload.vehicleId,
      name: payload.name,
      model: payload.model,
      coordinates: {
        x: payload.x,
        y: payload.y,
        latitude: payload.latitude,
        longitude: payload.longitude
      },
      speedKmh: Math.max(0, Math.round(payload.speedKmh * 10) / 10),
      headingDeg: payload.headingDeg,
      status: payload.status,
      currentZone: payload.currentZone,
      currentRouteId: payload.currentRouteId,
      nextTrafficLightId: payload.nextTrafficLightId,
      materialType: payload.materialType,
      currentLoadTons: payload.currentLoadTons,
      tripDirection: payload.tripDirection,
      updatedAt: payload.timestamp || new Date().toISOString()
    };

    this.vehicleWriter.upsert(vehicle);

    // Muestrear historial de posiciones cada 5 pings para evitar crecimiento excesivo
    const count = (this.historyCounters.get(vehicle.id) ?? 0) + 1;
    this.historyCounters.set(vehicle.id, count);
    if (count % 5 === 1) {
      this.vehicleWriter.recordPositionHistory(vehicle);
    }

    await this.publisher.publish(MQTT_TOPICS.eventVehicleUpdated, vehicle, { qos: 0 });

    if (count % 4 === 1) {
      const trace: ProtocolTraceEvent = {
        id: crypto.randomUUID(),
        protocol: 'MQTT',
        source: `Vehículo ${vehicle.id}`,
        target: 'Gestor de Vehículos',
        summary: `Telemetría GPS (${vehicle.currentZone}) · ${vehicle.speedKmh} km/h · ${vehicle.status}`,
        timestamp: new Date().toISOString()
      };
      await this.publisher.publish(MQTT_TOPICS.eventProtocolTrace, trace, { qos: 0 });
    }

    return vehicle;
  }

  public async handleVehicleStatus(vehicleId: string, status: VehicleStatus): Promise<void> {
    const now = new Date().toISOString();
    this.vehicleWriter.updateStatus(vehicleId, status, now);
    const updated = this.vehicleReader.findById(vehicleId);
    if (updated) {
      await this.publisher.publish(MQTT_TOPICS.eventVehicleUpdated, updated, { qos: 1 });
      this.logger.warn('Cambio de conectividad de vehículo (MQTT LWT)', { vehicleId, status });
    }
  }

  public getAllVehicles(): Vehicle[] {
    return this.vehicleReader.findAll();
  }

  public getVehicleById(vehicleId: string): Vehicle | undefined {
    return this.vehicleReader.findById(vehicleId);
  }
}
