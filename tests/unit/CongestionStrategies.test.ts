import { describe, expect, it } from 'vitest';
import { CongestionAnalysisService } from '../../src/services/congestion-engine/application/CongestionAnalysisService';
import { RedLightQueueStrategy } from '../../src/services/congestion-engine/application/strategies/RedLightQueueStrategy';
import { ZoneSpeedClusterStrategy } from '../../src/services/congestion-engine/application/strategies/ZoneSpeedClusterStrategy';
import { IRealtimeNotificationGateway } from '../../src/services/congestion-engine/domain/IRealtimeNotificationGateway';
import { CongestionEvent } from '../../src/shared/domain/entities/CongestionEvent';
import { TrafficLight } from '../../src/shared/domain/entities/TrafficLight';
import { Vehicle } from '../../src/shared/domain/entities/Vehicle';
import { ICongestionReader, ICongestionWriter } from '../../src/shared/domain/ports/ICongestionRepository';
import { ILogger } from '../../src/shared/domain/ports/ILogger';
import { IMessagePublisher } from '../../src/shared/domain/ports/IMessagingPort';
import { mapXYToCoordinates } from '../../src/shared/domain/value-objects/Coordinates';

// Dobles en memoria que validan LSP y DIP
class InMemoryCongestionRepo implements ICongestionWriter, ICongestionReader {
  private readonly store = new Map<string, CongestionEvent>();
  save(event: CongestionEvent): void { this.store.set(event.id, event); }
  markResolved(id: string, resolvedAt: string): CongestionEvent | undefined {
    const e = this.store.get(id);
    if (!e) return undefined;
    const updated: CongestionEvent = { ...e, status: 'RESOLVED', resolvedAt };
    this.store.set(id, updated);
    return updated;
  }
  findById(id: string): CongestionEvent | undefined { return this.store.get(id); }
  findActive(): CongestionEvent[] { return Array.from(this.store.values()).filter((e) => e.status === 'ACTIVE'); }
  findByFilter(): CongestionEvent[] { return Array.from(this.store.values()); }
}

const noopLogger: ILogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function makeVehicle(id: string, x: number, y: number, speedKmh: number, status: Vehicle['status'], nextLight: string | null): Vehicle {
  return {
    id,
    name: `Camión ${id}`,
    model: 'CAT 797F',
    coordinates: mapXYToCoordinates(x, y),
    speedKmh,
    headingDeg: 0,
    status,
    currentZone: 'Intersección Central',
    currentRouteId: 'ROUTE_COBRE_NORTE',
    nextTrafficLightId: nextLight,
    materialType: 'COBRE',
    currentLoadTons: 210,
    tripDirection: 'LOADED_TO_DESTINATION',
    updatedAt: new Date().toISOString()
  };
}

function makeLight(color: TrafficLight['color']): TrafficLight {
  return {
    id: 'SEM-02',
    name: 'Intersección Central',
    zone: 'Intersección Central',
    nodeId: 'N_INT_CENTRAL',
    coordinates: mapXYToCoordinates(505, 325),
    color,
    controlMode: 'AUTO',
    connected: true,
    queuedVehiclesSensor: 2,
    lastChangedBy: 'SYSTEM',
    lastChangeReason: 'Test',
    updatedAt: new Date().toISOString()
  };
}

describe('Motor de Congestiones (OCP + DIP + LSP)', () => {
  it('detecta cola en semáforo ROJO, registra condiciones y dispara alerta en tiempo real', async () => {
    const repo = new InMemoryCongestionRepo();
    const alerts: CongestionEvent[] = [];
    const resolved: CongestionEvent[] = [];

    const gateway: IRealtimeNotificationGateway = {
      broadcastVehicleUpdate: () => {},
      broadcastTrafficLightUpdate: () => {},
      broadcastCongestionAlert: (e) => alerts.push(e),
      broadcastCongestionResolved: (e) => resolved.push(e),
      broadcastDeliveryRecorded: () => {},
      broadcastProtocolTrace: () => {}
    };

    const publishedTopics: string[] = [];
    const publisher: IMessagePublisher = {
      publish: async (topic) => { publishedTopics.push(topic); }
    };

    const service = new CongestionAnalysisService(
      [new RedLightQueueStrategy(), new ZoneSpeedClusterStrategy()],
      repo,
      repo,
      gateway,
      publisher,
      noopLogger
    );

    service.onTrafficLightUpdated(makeLight('RED'));
    service.onVehicleUpdated(makeVehicle('CAM-01', 460, 325, 0, 'WAITING_LIGHT', 'SEM-02'));
    service.onVehicleUpdated(makeVehicle('CAM-02', 445, 330, 1.5, 'WAITING_LIGHT', 'SEM-02'));

    const triggered = await service.evaluateTraffic(new Date('2026-12-03T10:30:00Z'));

    expect(triggered).toHaveLength(1);
    expect(triggered[0].zone).toBe('Intersección Central');
    expect(triggered[0].trafficLightId).toBe('SEM-02');
    expect(triggered[0].detectionStrategy).toBe('RedLightQueueStrategy');
    expect(triggered[0].conditions.trafficLightColor).toBe('RED');
    expect(alerts).toHaveLength(1);
    expect(repo.findActive()).toHaveLength(1);

    // Al cambiar el semáforo a VERDE y mover los camiones, debe resolverse tras 2 evaluaciones limpias
    service.onTrafficLightUpdated(makeLight('GREEN'));
    service.onVehicleUpdated(makeVehicle('CAM-01', 620, 260, 31, 'MOVING', 'SEM-04'));
    service.onVehicleUpdated(makeVehicle('CAM-02', 590, 280, 29, 'MOVING', 'SEM-04'));

    await service.evaluateTraffic();
    await service.evaluateTraffic();

    expect(resolved).toHaveLength(1);
    expect(repo.findActive()).toHaveLength(0);
  });

  it('detecta agrupamiento de baja velocidad con ZoneSpeedClusterStrategy aunque el semáforo esté en VERDE', () => {
    const strategy = new ZoneSpeedClusterStrategy();
    const light = makeLight('GREEN');
    const v1 = makeVehicle('CAM-01', 490, 320, 4.5, 'MOVING', 'SEM-02');
    const v2 = makeVehicle('CAM-02', 515, 330, 5.5, 'MOVING', 'SEM-02');

    const candidates = strategy.detect([v1, v2], [light], new Date('2026-12-03T16:00:00Z'));
    expect(candidates).toHaveLength(1);
    expect(candidates[0].strategyName).toBe('ZoneSpeedClusterStrategy');
    expect(candidates[0].averageSpeedKmh).toBe(5);
  });
});
