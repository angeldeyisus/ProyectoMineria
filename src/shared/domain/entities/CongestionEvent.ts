import { TrafficLightColor } from './TrafficLight';

export type CongestionSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type CongestionStatus = 'ACTIVE' | 'RESOLVED';
export type MiningShift = 'MANANA' | 'TARDE' | 'NOCHE';

/**
 * Condiciones contextuales capturadas al momento de la congestión
 * para permitir análisis preventivo gerencial.
 */
export interface CongestionConditions {
  readonly trafficLightColor: TrafficLightColor | 'NONE';
  readonly trafficLightMode: 'AUTO' | 'MANUAL' | 'NONE';
  readonly roadSlopePercent: number;
  readonly shift: MiningShift;
  readonly hourOfDay: number;
  readonly dayOfWeek: string;
  readonly primaryCause: string;
  readonly preventiveRecommendation: string;
}

export interface CongestionEvent {
  readonly id: string;
  readonly zone: string;
  readonly trafficLightId: string | null;
  readonly severity: CongestionSeverity;
  readonly status: CongestionStatus;
  readonly vehicleCount: number;
  readonly vehicleIds: readonly string[];
  readonly averageSpeedKmh: number;
  readonly estimatedDelaySec: number;
  readonly detectionStrategy: string;
  readonly conditions: CongestionConditions;
  readonly detectedAt: string;
  readonly resolvedAt: string | null;
}

export function determineMiningShift(date: Date): MiningShift {
  const hour = date.getHours();
  if (hour >= 6 && hour < 14) return 'MANANA';
  if (hour >= 14 && hour < 22) return 'TARDE';
  return 'NOCHE';
}

const SPANISH_WEEKDAYS = [
  'Domingo',
  'Lunes',
  'Martes',
  'Miércoles',
  'Jueves',
  'Viernes',
  'Sábado'
] as const;

export function getSpanishDayOfWeek(date: Date): string {
  return SPANISH_WEEKDAYS[date.getDay()];
}
