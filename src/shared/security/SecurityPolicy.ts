import { MQTT_TOPICS } from '../protocols/MqttTopics';

export const SERVICE_IDENTITIES = [
  'mqtt-broker',
  'vehicle-manager',
  'traffic-light-manager',
  'congestion-engine',
  'report-generator'
] as const;

export const VEHICLE_IDENTITIES = [
  'CAM-01', 'CAM-02', 'CAM-03', 'CAM-04', 'CAM-05', 'CAM-06'
] as const;

export const CONTROLLER_IDENTITIES = [
  'SEM-01', 'SEM-02', 'SEM-03', 'SEM-04', 'SEM-05'
] as const;

export const WEB_SERVER_IDENTITIES = ['web-operator', 'web-manager'] as const;
export type WebServerIdentity = typeof WEB_SERVER_IDENTITIES[number];

export type ServiceIdentity = typeof SERVICE_IDENTITIES[number];
export type VehicleIdentity = typeof VEHICLE_IDENTITIES[number];
export type ControllerIdentity = typeof CONTROLLER_IDENTITIES[number];
export type MvtsIdentity = ServiceIdentity | VehicleIdentity | ControllerIdentity;
export type WebRole = 'operator' | 'manager';

export function isVehicleIdentity(value: string): value is VehicleIdentity {
  return (VEHICLE_IDENTITIES as readonly string[]).includes(value);
}

export function isControllerIdentity(value: string): value is ControllerIdentity {
  return (CONTROLLER_IDENTITIES as readonly string[]).includes(value);
}

export function isServiceIdentity(value: string): value is ServiceIdentity {
  return (SERVICE_IDENTITIES as readonly string[]).includes(value);
}

// Política central de menor privilegio. Un clientId MQTT nunca sustituye a la
// identidad del certificado: el broker debe tomar el CN de un certificado verificado.
const MQTT_PUBLISH: Partial<Record<ServiceIdentity, readonly string[]>> = {
  'vehicle-manager': [
    MQTT_TOPICS.eventVehicleUpdated,
    MQTT_TOPICS.eventDeliveryRecorded,
    MQTT_TOPICS.eventProtocolTrace
  ],
  'traffic-light-manager': [
    MQTT_TOPICS.eventTrafficLightUpdated,
    MQTT_TOPICS.eventProtocolTrace
  ],
  'congestion-engine': [
    MQTT_TOPICS.eventCongestionDetected,
    MQTT_TOPICS.eventCongestionResolved
  ],
  'report-generator': [MQTT_TOPICS.eventProtocolTrace]
};

const MQTT_SUBSCRIBE: Partial<Record<ServiceIdentity, readonly string[]>> = {
  'vehicle-manager': [
    MQTT_TOPICS.vehicleTelemetryWildcard,
    MQTT_TOPICS.vehicleStatusWildcard
  ],
  'congestion-engine': [
    MQTT_TOPICS.eventVehicleUpdated,
    MQTT_TOPICS.eventTrafficLightUpdated,
    MQTT_TOPICS.eventDeliveryRecorded,
    MQTT_TOPICS.eventProtocolTrace
  ]
};

export function mayPublishMqtt(identity: string, topic: string): boolean {
  if (isVehicleIdentity(identity)) {
    return topic === MQTT_TOPICS.vehicleTelemetry(identity) ||
      topic === MQTT_TOPICS.vehicleStatus(identity);
  }
  return isServiceIdentity(identity) && (MQTT_PUBLISH[identity] ?? []).includes(topic);
}

// Rechazar '#' y '+' salvo las dos suscripciones literales del gestor;
// no permitir ampliar alcance con patrones superpuestos.
export function maySubscribeMqtt(identity: string, filter: string): boolean {
  if (isVehicleIdentity(identity)) {
    return filter === MQTT_TOPICS.eventTrafficLightUpdated;
  }
  return isServiceIdentity(identity) && (MQTT_SUBSCRIBE[identity] ?? []).includes(filter);
}

export function mayConnectController(identity: string, controllerId: string): boolean {
  return isControllerIdentity(identity) && identity === controllerId;
}

export type GrpcOperation =
  | 'ReportMaterialDelivery'
  | 'GetFleetSnapshot'
  | 'ChangeLightState'
  | 'GetTrafficLightsSnapshot';

export function mayCallGrpc(identity: string, operation: GrpcOperation, vehicleId?: string): boolean {
  switch (operation) {
    case 'ReportMaterialDelivery':
      return isVehicleIdentity(identity) && identity === vehicleId;
    case 'GetFleetSnapshot':
      return identity === 'report-generator';
    case 'ChangeLightState':
      return identity === 'congestion-engine';
    case 'GetTrafficLightsSnapshot':
      return identity === 'report-generator';
  }
}

export function mayUseWebFeature(role: string, feature: 'view-map' | 'control-lights' | 'view-reports'): boolean {
  return role === 'operator'
    ? feature === 'view-map' || feature === 'control-lights'
    : role === 'manager' && feature === 'view-reports';
}
