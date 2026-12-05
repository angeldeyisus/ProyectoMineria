import { Coordinates } from '../value-objects/Coordinates';
import { MaterialType } from './MaterialDelivery';

export type VehicleStatus =
  | 'MOVING'
  | 'WAITING_LIGHT'
  | 'CONGESTED'
  | 'LOADING'
  | 'UNLOADING'
  | 'OFFLINE';

export interface Vehicle {
  readonly id: string;
  readonly name: string;
  readonly model: string;
  readonly coordinates: Coordinates;
  readonly speedKmh: number;
  readonly headingDeg: number;
  readonly status: VehicleStatus;
  readonly currentZone: string;
  readonly currentRouteId: string;
  readonly nextTrafficLightId: string | null;
  readonly materialType: MaterialType;
  readonly currentLoadTons: number;
  readonly tripDirection: 'LOADED_TO_DESTINATION' | 'EMPTY_RETURNING';
  readonly updatedAt: string;
}

export interface VehicleTelemetryPayload {
  readonly vehicleId: string;
  readonly name: string;
  readonly model: string;
  readonly x: number;
  readonly y: number;
  readonly latitude: number;
  readonly longitude: number;
  readonly speedKmh: number;
  readonly headingDeg: number;
  readonly status: VehicleStatus;
  readonly currentZone: string;
  readonly currentRouteId: string;
  readonly nextTrafficLightId: string | null;
  readonly materialType: MaterialType;
  readonly currentLoadTons: number;
  readonly tripDirection: 'LOADED_TO_DESTINATION' | 'EMPTY_RETURNING';
  readonly timestamp: string;
}
