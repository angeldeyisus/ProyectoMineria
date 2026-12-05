/**
 * Jerarquía estandarizada de tópicos MQTT (Publicación/Suscripción).
 * Respetando las convenciones de diseño de tópicos MQTT:
 *  - Jerarquía semántica por dominio/entidad/acción
 *  - Uso de wildcards '+' en suscripciones desacopladas
 *  - QoS 0 para telemetría GPS de alta frecuencia y QoS 1 para eventos de dominio críticos
 */
export const MQTT_TOPICS = {
  vehicleTelemetry: (vehicleId: string): string => `mvts/vehicles/${vehicleId}/telemetry`,
  vehicleTelemetryWildcard: 'mvts/vehicles/+/telemetry',
  vehicleStatus: (vehicleId: string): string => `mvts/vehicles/${vehicleId}/status`,
  vehicleStatusWildcard: 'mvts/vehicles/+/status',

  // Eventos de dominio internos publicados hacia múltiples consumidores desacoplados
  eventVehicleUpdated: 'mvts/events/vehicles/updated',
  eventTrafficLightUpdated: 'mvts/events/traffic-lights/updated',
  eventCongestionDetected: 'mvts/events/congestions/detected',
  eventCongestionResolved: 'mvts/events/congestions/resolved',
  eventDeliveryRecorded: 'mvts/events/deliveries/recorded',
  eventProtocolTrace: 'mvts/events/protocol/trace'
} as const;

export type ProtocolName = 'MQTT' | 'TCP' | 'gRPC' | 'WebSocket' | 'REST';

export interface ProtocolTraceEvent {
  readonly id: string;
  readonly protocol: ProtocolName;
  readonly source: string;
  readonly target: string;
  readonly summary: string;
  readonly timestamp: string;
}
