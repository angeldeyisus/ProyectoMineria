import { isValidMaterialType, MaterialDelivery } from '../../domain/entities/MaterialDelivery';
import { isValidTrafficLightColor, TrafficLight } from '../../domain/entities/TrafficLight';
import { Vehicle, VehicleStatus, VehicleTelemetryPayload } from '../../domain/entities/Vehicle';
import { ProtocolName, ProtocolTraceEvent } from '../../protocols/MqttTopics';

const VALID_VEHICLE_STATUSES: readonly VehicleStatus[] = [
  'MOVING',
  'WAITING_LIGHT',
  'CONGESTED',
  'LOADING',
  'UNLOADING',
  'OFFLINE'
];

const VALID_PROTOCOLS: readonly ProtocolName[] = ['MQTT', 'TCP', 'gRPC', 'WebSocket', 'REST'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function parseMqttJsonObject(payload: Buffer): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(payload.toString('utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Valida la estructura de telemetría GPS y verifica que el vehicleId del cuerpo
 * coincida con el segmento del tópico autorizado por el broker.
 */
export function parseVehicleTelemetryPayload(
  topic: string,
  payload: Buffer
): VehicleTelemetryPayload | null {
  const parts = topic.split('/');
  if (parts.length !== 4 || parts[0] !== 'mvts' || parts[1] !== 'vehicles' || parts[3] !== 'telemetry') {
    return null;
  }
  const topicVehicleId = parts[2];
  if (!isNonEmptyString(topicVehicleId)) {
    return null;
  }

  const data = parseMqttJsonObject(payload);
  if (!data) {
    return null;
  }

  if (
    data.vehicleId !== topicVehicleId ||
    !isNonEmptyString(data.name) ||
    !isNonEmptyString(data.model) ||
    !isNonEmptyString(data.currentZone) ||
    !isNonEmptyString(data.currentRouteId) ||
    !isNonEmptyString(data.timestamp)
  ) {
    return null;
  }

  if (data.nextTrafficLightId !== null && typeof data.nextTrafficLightId !== 'string') {
    return null;
  }

  if (
    !isFiniteNumber(data.x) ||
    !isFiniteNumber(data.y) ||
    !isFiniteNumber(data.latitude) ||
    !isFiniteNumber(data.longitude) ||
    !isFiniteNumber(data.speedKmh) ||
    data.speedKmh < 0 ||
    !isFiniteNumber(data.headingDeg) ||
    !isFiniteNumber(data.currentLoadTons) ||
    data.currentLoadTons < 0
  ) {
    return null;
  }

  if (
    typeof data.status !== 'string' ||
    !(VALID_VEHICLE_STATUSES as readonly string[]).includes(data.status) ||
    typeof data.materialType !== 'string' ||
    !isValidMaterialType(data.materialType) ||
    (data.tripDirection !== 'LOADED_TO_DESTINATION' && data.tripDirection !== 'EMPTY_RETURNING')
  ) {
    return null;
  }

  return data as unknown as VehicleTelemetryPayload;
}

export function parseVehicleStatusTopic(
  topic: string,
  payload: Buffer
): { vehicleId: string; status: 'OFFLINE' } | null {
  const parts = topic.split('/');
  if (parts.length !== 4 || parts[0] !== 'mvts' || parts[1] !== 'vehicles' || parts[3] !== 'status') {
    return null;
  }
  const vehicleId = parts[2];
  if (!isNonEmptyString(vehicleId)) {
    return null;
  }
  const statusText = payload.toString('utf8').trim();
  if (statusText !== 'OFFLINE') {
    return null;
  }
  return { vehicleId, status: 'OFFLINE' };
}

export function parseVehicleEventPayload(payload: Buffer): Vehicle | null {
  const data = parseMqttJsonObject(payload);
  if (!data || !isNonEmptyString(data.id) || !isRecord(data.coordinates)) {
    return null;
  }
  if (
    !isFiniteNumber(data.coordinates.x) ||
    !isFiniteNumber(data.coordinates.y) ||
    !isFiniteNumber(data.coordinates.latitude) ||
    !isFiniteNumber(data.coordinates.longitude) ||
    typeof data.status !== 'string' ||
    !(VALID_VEHICLE_STATUSES as readonly string[]).includes(data.status) ||
    typeof data.materialType !== 'string' ||
    !isValidMaterialType(data.materialType)
  ) {
    return null;
  }
  return data as unknown as Vehicle;
}

export function parseTrafficLightEventPayload(payload: Buffer): TrafficLight | null {
  const data = parseMqttJsonObject(payload);
  if (
    !data ||
    !isNonEmptyString(data.id) ||
    typeof data.color !== 'string' ||
    !isValidTrafficLightColor(data.color)
  ) {
    return null;
  }
  return data as unknown as TrafficLight;
}

export function parseMaterialDeliveryEventPayload(payload: Buffer): MaterialDelivery | null {
  const data = parseMqttJsonObject(payload);
  if (
    !data ||
    !isNonEmptyString(data.id) ||
    !isNonEmptyString(data.vehicleId) ||
    typeof data.materialType !== 'string' ||
    !isValidMaterialType(data.materialType) ||
    !isFiniteNumber(data.quantityTons) ||
    data.quantityTons < 0
  ) {
    return null;
  }
  return data as unknown as MaterialDelivery;
}

export function parseProtocolTraceEventPayload(payload: Buffer): ProtocolTraceEvent | null {
  const data = parseMqttJsonObject(payload);
  if (
    !data ||
    !isNonEmptyString(data.id) ||
    typeof data.protocol !== 'string' ||
    !(VALID_PROTOCOLS as readonly string[]).includes(data.protocol) ||
    !isNonEmptyString(data.source) ||
    !isNonEmptyString(data.target) ||
    !isNonEmptyString(data.summary) ||
    !isNonEmptyString(data.timestamp)
  ) {
    return null;
  }
  return data as unknown as ProtocolTraceEvent;
}
