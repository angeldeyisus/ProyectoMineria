import { CongestionConditions, CongestionSeverity } from '../../../shared/domain/entities/CongestionEvent';
import { TrafficLight } from '../../../shared/domain/entities/TrafficLight';
import { Vehicle } from '../../../shared/domain/entities/Vehicle';

export interface CongestionCandidate {
  readonly zone: string;
  readonly trafficLightId: string | null;
  readonly severity: CongestionSeverity;
  readonly vehicleIds: readonly string[];
  readonly averageSpeedKmh: number;
  readonly estimatedDelaySec: number;
  readonly strategyName: string;
  readonly conditions: CongestionConditions;
}

/**
 * OCP (Open/Closed Principle) + Strategy Pattern:
 * Permite incorporar nuevas reglas de detección de congestión minera (por ejemplo,
 * clima adverso, falla mecánica o pendiente crítica) sin modificar CongestionAnalysisService.
 */
export interface ICongestionDetectionStrategy {
  readonly name: string;
  detect(vehicles: readonly Vehicle[], trafficLights: readonly TrafficLight[], now: Date): CongestionCandidate[];
}
