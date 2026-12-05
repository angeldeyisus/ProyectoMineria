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
 * Estrategia 1 (OCP + SRP): Detecta acumulación de vehículos detenidos o muy lentos
 * esperando frente a un semáforo en ROJO o en una intersección bloqueada.
 */
export class RedLightQueueStrategy implements ICongestionDetectionStrategy {
  public readonly name = 'RedLightQueueStrategy';

  constructor(
    private readonly proximityRadiusPx = 115,
    private readonly minQueuedVehicles = 2,
    private readonly maxQueueSpeedKmh = 6
  ) {}

  public detect(
    vehicles: readonly Vehicle[],
    trafficLights: readonly TrafficLight[],
    now: Date
  ): CongestionCandidate[] {
    const candidates: CongestionCandidate[] = [];
    const activeVehicles = vehicles.filter((v) => v.status !== 'OFFLINE');

    for (const light of trafficLights) {
      if (light.color !== 'RED') {
        continue;
      }

      const queued = activeVehicles.filter((v) => {
        const dist = euclideanDistance(v.coordinates, light.coordinates);
        const headingTowardsLight = v.nextTrafficLightId === light.id || dist <= this.proximityRadiusPx;
        const slowOrWaiting =
          v.status === 'WAITING_LIGHT' || v.status === 'CONGESTED' || v.speedKmh <= this.maxQueueSpeedKmh;
        return headingTowardsLight && dist <= this.proximityRadiusPx && slowOrWaiting;
      });

      if (queued.length >= this.minQueuedVehicles) {
        const avgSpeed =
          Math.round((queued.reduce((sum, v) => sum + v.speedKmh, 0) / queued.length) * 10) / 10;
        const severity: CongestionSeverity =
          queued.length >= 4 ? 'CRITICAL' : queued.length === 3 ? 'HIGH' : 'MEDIUM';

        const adjacentRoad = MINE_ROADS.find((r) => r.to === light.nodeId || r.from === light.nodeId);
        const slope = adjacentRoad?.slopePercent ?? 6.0;

        candidates.push({
          zone: light.zone,
          trafficLightId: light.id,
          severity,
          vehicleIds: queued.map((v) => v.id).sort(),
          averageSpeedKmh: avgSpeed,
          estimatedDelaySec: queued.length * 45,
          strategyName: this.name,
          conditions: {
            trafficLightColor: light.color,
            trafficLightMode: light.controlMode,
            roadSlopePercent: slope,
            shift: determineMiningShift(now),
            hourOfDay: now.getHours(),
            dayOfWeek: getSpanishDayOfWeek(now),
            primaryCause: `Cola de ${queued.length} camiones detenidos en ${light.id} (${light.zone}) con semáforo en ROJO (${light.controlMode})`,
            preventiveRecommendation:
              light.controlMode === 'MANUAL'
                ? `Liberar bloqueo manual en ${light.id} o regresar a ciclo AUTO tras despejar el cruce`
                : `Cambiar ${light.id} a VERDE desde Estación Central y ampliar ventana verde en turno ${determineMiningShift(now)}`
          }
        });
      }
    }

    return candidates;
  }
}
