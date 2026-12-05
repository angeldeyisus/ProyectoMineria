import {
  CongestionSeverity,
  determineMiningShift,
  getSpanishDayOfWeek
} from '../../../../shared/domain/entities/CongestionEvent';
import { TrafficLight } from '../../../../shared/domain/entities/TrafficLight';
import { Vehicle } from '../../../../shared/domain/entities/Vehicle';
import { euclideanDistance } from '../../../../shared/domain/value-objects/Coordinates';
import { MINE_ROADS } from '../../../../shared/domain/value-objects/MineTopology';
import {
  CongestionCandidate,
  ICongestionDetectionStrategy
} from '../../domain/ICongestionDetectionStrategy';

/**
 * Estrategia 2 (OCP + SRP): Detecta agrupamientos de baja velocidad entre vehículos
 * en la misma zona minera independientemente de si el semáforo está en rojo
 * (p. ej. cuellos de botella en rampas con pendiente pronunciada o exceso de densidad).
 */
export class ZoneSpeedClusterStrategy implements ICongestionDetectionStrategy {
  public readonly name = 'ZoneSpeedClusterStrategy';

  constructor(
    private readonly clusterRadiusPx = 95,
    private readonly minClusterSize = 2,
    private readonly lowSpeedThresholdKmh = 10
  ) {}

  public detect(
    vehicles: readonly Vehicle[],
    trafficLights: readonly TrafficLight[],
    now: Date
  ): CongestionCandidate[] {
    const candidates: CongestionCandidate[] = [];
    const slowVehicles = vehicles.filter(
      (v) =>
        v.status !== 'OFFLINE' &&
        v.status !== 'LOADING' &&
        v.status !== 'UNLOADING' &&
        v.speedKmh <= this.lowSpeedThresholdKmh
    );

    const byZone = new Map<string, Vehicle[]>();
    for (const v of slowVehicles) {
      const list = byZone.get(v.currentZone) ?? [];
      list.push(v);
      byZone.set(v.currentZone, list);
    }

    for (const [zone, zoneVehicles] of byZone.entries()) {
      if (zoneVehicles.length < this.minClusterSize) continue;

      const clustered = zoneVehicles.filter((v) =>
        zoneVehicles.some(
          (other) => other.id !== v.id && euclideanDistance(v.coordinates, other.coordinates) <= this.clusterRadiusPx
        )
      );

      if (clustered.length < this.minClusterSize) continue;

      const nearestLight = trafficLights.find((l) => l.zone === zone) ?? null;
      const avgSpeed =
        Math.round((clustered.reduce((sum, v) => sum + v.speedKmh, 0) / clustered.length) * 10) / 10;
      const severity: CongestionSeverity =
        clustered.length >= 4 ? 'CRITICAL' : clustered.length === 3 ? 'HIGH' : avgSpeed < 3 ? 'MEDIUM' : 'LOW';
      const road = MINE_ROADS.find((r) => r.name.toLowerCase().includes(zone.toLowerCase().split(' ')[0]));
      const slope = road?.slopePercent ?? 7.0;

      candidates.push({
        zone,
        trafficLightId: nearestLight?.id ?? null,
        severity,
        vehicleIds: clustered.map((v) => v.id).sort(),
        averageSpeedKmh: avgSpeed,
        estimatedDelaySec: clustered.length * 35,
        strategyName: this.name,
        conditions: {
          trafficLightColor: nearestLight?.color ?? 'NONE',
          trafficLightMode: nearestLight?.controlMode ?? 'NONE',
          roadSlopePercent: slope,
          shift: determineMiningShift(now),
          hourOfDay: now.getHours(),
          dayOfWeek: getSpanishDayOfWeek(now),
          primaryCause: `Alta densidad y baja velocidad promedio (${avgSpeed} km/h) de ${clustered.length} camiones en ${zone}`,
          preventiveRecommendation: `Espaciar despacho de camiones hacia ${zone} y evaluar prioridad semafórica en ruta`
        }
      });
    }

    return candidates;
  }
}
