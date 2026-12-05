import crypto from 'node:crypto';
import { CongestionEvent } from '../../../shared/domain/entities/CongestionEvent';
import { TrafficLight } from '../../../shared/domain/entities/TrafficLight';
import { Vehicle } from '../../../shared/domain/entities/Vehicle';
import {
  CongestionFilter,
  ICongestionReader,
  ICongestionWriter
} from '../../../shared/domain/ports/ICongestionRepository';
import { ILogger } from '../../../shared/domain/ports/ILogger';
import { IMessagePublisher } from '../../../shared/domain/ports/IMessagingPort';
import { MQTT_TOPICS, ProtocolTraceEvent } from '../../../shared/protocols/MqttTopics';
import {
  CongestionCandidate,
  ICongestionDetectionStrategy
} from '../domain/ICongestionDetectionStrategy';
import { IRealtimeNotificationGateway } from '../domain/IRealtimeNotificationGateway';

/**
 * SRP + OCP + DIP: Analiza el estado del tránsito en tiempo real aplicando
 * estrategias intercambiables de detección, persiste el historial de congestiones
 * con sus condiciones y dispara notificaciones push en tiempo real a los operadores.
 */
export class CongestionAnalysisService {
  private readonly vehicles = new Map<string, Vehicle>();
  private readonly trafficLights = new Map<string, TrafficLight>();
  private readonly activeByZone = new Map<string, CongestionEvent>();
  private readonly clearStreakByZone = new Map<string, number>();

  constructor(
    private readonly strategies: readonly ICongestionDetectionStrategy[],
    private readonly congestionWriter: ICongestionWriter,
    private readonly congestionReader: ICongestionReader,
    private readonly notificationGateway: IRealtimeNotificationGateway,
    private readonly publisher: IMessagePublisher,
    private readonly logger: ILogger
  ) {}

  public hydrateInitialState(
    vehicles: readonly Vehicle[],
    lights: readonly TrafficLight[],
    activeCongestions: readonly CongestionEvent[]
  ): void {
    for (const v of vehicles) this.vehicles.set(v.id, v);
    for (const l of lights) this.trafficLights.set(l.id, l);
    for (const c of activeCongestions) this.activeByZone.set(c.zone, c);
  }

  public onVehicleUpdated(vehicle: Vehicle): void {
    this.vehicles.set(vehicle.id, vehicle);
    this.notificationGateway.broadcastVehicleUpdate(vehicle);
  }

  public onTrafficLightUpdated(light: TrafficLight): void {
    this.trafficLights.set(light.id, light);
    this.notificationGateway.broadcastTrafficLightUpdate(light);
  }

  public getCurrentVehicles(): Vehicle[] {
    return Array.from(this.vehicles.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  public getCurrentTrafficLights(): TrafficLight[] {
    return Array.from(this.trafficLights.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  public getActiveCongestions(): CongestionEvent[] {
    return this.congestionReader.findActive();
  }

  public getCongestionHistory(filter?: CongestionFilter): CongestionEvent[] {
    return this.congestionReader.findByFilter(filter);
  }

  /**
   * Ejecuta todas las estrategias de detección registradas (OCP) sobre el snapshot actual.
   */
  public async evaluateTraffic(now: Date = new Date()): Promise<CongestionEvent[]> {
    const vehicleList = this.getCurrentVehicles();
    const lightList = this.getCurrentTrafficLights();

    // Prioriza el primer candidato detectado por zona (ej. RedLightQueue antes que ZoneSpeedCluster)
    const detectedByZone = new Map<string, CongestionCandidate>();
    for (const strategy of this.strategies) {
      const candidates = strategy.detect(vehicleList, lightList, now);
      for (const candidate of candidates) {
        if (!detectedByZone.has(candidate.zone)) {
          detectedByZone.set(candidate.zone, candidate);
        }
      }
    }

    const newlyTriggered: CongestionEvent[] = [];

    for (const [zone, candidate] of detectedByZone.entries()) {
      this.clearStreakByZone.set(zone, 0);
      const existing = this.activeByZone.get(zone);

      if (!existing) {
        const event: CongestionEvent = {
          id: `CONG-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
          zone: candidate.zone,
          trafficLightId: candidate.trafficLightId,
          severity: candidate.severity,
          status: 'ACTIVE',
          vehicleCount: candidate.vehicleIds.length,
          vehicleIds: candidate.vehicleIds,
          averageSpeedKmh: candidate.averageSpeedKmh,
          estimatedDelaySec: candidate.estimatedDelaySec,
          detectionStrategy: candidate.strategyName,
          conditions: candidate.conditions,
          detectedAt: now.toISOString(),
          resolvedAt: null
        };

        this.activeByZone.set(zone, event);
        this.congestionWriter.save(event);
        this.notificationGateway.broadcastCongestionAlert(event);
        await this.publisher.publish(MQTT_TOPICS.eventCongestionDetected, event, { qos: 1 });

        const trace: ProtocolTraceEvent = {
          id: crypto.randomUUID(),
          protocol: 'WebSocket',
          source: 'Motor de Congestiones',
          target: 'Centro de Control (UI)',
          summary: `ALERTA [${event.severity}] en ${event.zone} (${event.vehicleCount} camiones · ${event.detectionStrategy})`,
          timestamp: now.toISOString()
        };
        this.notificationGateway.broadcastProtocolTrace(trace);
        this.logger.warn('Congestión detectada y notificada', {
          id: event.id,
          zone: event.zone,
          severity: event.severity,
          vehicles: event.vehicleIds
        });

        newlyTriggered.push(event);
      } else if (
        existing.vehicleCount !== candidate.vehicleIds.length ||
        existing.severity !== candidate.severity
      ) {
        const escalated: CongestionEvent = {
          ...existing,
          severity: candidate.severity,
          vehicleCount: candidate.vehicleIds.length,
          vehicleIds: candidate.vehicleIds,
          averageSpeedKmh: candidate.averageSpeedKmh,
          estimatedDelaySec: candidate.estimatedDelaySec,
          conditions: candidate.conditions
        };
        this.activeByZone.set(zone, escalated);
        this.congestionWriter.save(escalated);
        this.notificationGateway.broadcastCongestionAlert(escalated);
      }
    }

    // Resolución automática cuando una zona permanece despejada durante 2 evaluaciones consecutivas
    for (const [zone, activeEvent] of Array.from(this.activeByZone.entries())) {
      if (!detectedByZone.has(zone)) {
        const streak = (this.clearStreakByZone.get(zone) ?? 0) + 1;
        this.clearStreakByZone.set(zone, streak);
        if (streak >= 2) {
          await this.resolveCongestion(activeEvent.id, now);
        }
      }
    }

    return newlyTriggered;
  }

  public async resolveCongestion(congestionId: string, now: Date = new Date()): Promise<CongestionEvent | undefined> {
    const resolved = this.congestionReader.findById(congestionId);
    if (!resolved) {
      return undefined;
    }

    const updated = this.congestionWriter.markResolved(congestionId, now.toISOString());
    if (!updated) {
      return undefined;
    }

    const activeInZone = this.activeByZone.get(updated.zone);
    if (activeInZone?.id === congestionId) {
      this.activeByZone.delete(updated.zone);
      this.clearStreakByZone.delete(updated.zone);
    }

    this.notificationGateway.broadcastCongestionResolved(updated);
    await this.publisher.publish(MQTT_TOPICS.eventCongestionResolved, updated, { qos: 1 });
    this.logger.info('Congestión resuelta', { id: updated.id, zone: updated.zone });
    return updated;
  }
}
