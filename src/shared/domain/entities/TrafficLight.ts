import { Coordinates } from '../value-objects/Coordinates';

export type TrafficLightColor = 'GREEN' | 'YELLOW' | 'RED';
export type TrafficLightControlMode = 'AUTO' | 'MANUAL';

export interface TrafficLight {
  readonly id: string;
  readonly name: string;
  readonly zone: string;
  readonly nodeId: string;
  readonly coordinates: Coordinates;
  readonly color: TrafficLightColor;
  readonly controlMode: TrafficLightControlMode;
  readonly connected: boolean;
  readonly queuedVehiclesSensor: number;
  readonly lastChangedBy: string;
  readonly lastChangeReason: string;
  readonly updatedAt: string;
}

export interface TrafficLightStateChange {
  readonly id: string;
  readonly trafficLightId: string;
  readonly previousColor: TrafficLightColor;
  readonly newColor: TrafficLightColor;
  readonly controlMode: TrafficLightControlMode;
  readonly changedBy: string;
  readonly reason: string;
  readonly changedAt: string;
}

export function isValidTrafficLightColor(value: string): value is TrafficLightColor {
  return value === 'GREEN' || value === 'YELLOW' || value === 'RED';
}

export function isValidControlMode(value: string): value is TrafficLightControlMode {
  return value === 'AUTO' || value === 'MANUAL';
}
