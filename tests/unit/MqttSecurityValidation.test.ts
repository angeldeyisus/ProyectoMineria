import { describe, expect, it } from 'vitest';
import {
  mqttTopicMatches,
  resolveMqttConnectionTarget
} from '../../src/shared/infrastructure/messaging/MqttAdapter';
import {
  parseMaterialDeliveryEventPayload,
  parseProtocolTraceEventPayload,
  parseTrafficLightEventPayload,
  parseVehicleEventPayload,
  parseVehicleStatusTopic,
  parseVehicleTelemetryPayload
} from '../../src/shared/infrastructure/messaging/MqttPayloadValidator';
import { loadSecurityConfig } from '../../src/shared/security/SecurityConfig';

describe('Validación de entradas y conexión MQTT', () => {
  it('mantiene mqtt:// sin TLS en modo demo', () => {
    const demoSecurity = loadSecurityConfig({ MVTS_SECURITY_MODE: 'demo' });
    const target = resolveMqttConnectionTarget('mqtt://127.0.0.1:1883', {}, {
      identity: 'CAM-01',
      security: demoSecurity
    });
    expect(target.url).toBe('mqtt://127.0.0.1:1883');
    expect(target.options.cert).toBeUndefined();
    expect(target.options.key).toBeUndefined();
  });

  it('valida telemetría vehicular y rechaza suplantación entre tópico y payload', () => {
    const validPayload = Buffer.from(
      JSON.stringify({
        vehicleId: 'CAM-01',
        name: 'Haul CAT 797F #01',
        model: 'CAT 797F',
        x: 120,
        y: 220,
        latitude: -23.5,
        longitude: -69.2,
        speedKmh: 28.5,
        headingDeg: 90,
        status: 'MOVING',
        currentZone: 'Tajo Norte',
        currentRouteId: 'ROUTE_COBRE_NORTE',
        nextTrafficLightId: 'SEM-02',
        materialType: 'COBRE',
        currentLoadTons: 250,
        tripDirection: 'LOADED_TO_DESTINATION',
        timestamp: new Date().toISOString()
      }),
      'utf8'
    );

    expect(parseVehicleTelemetryPayload('mvts/vehicles/CAM-01/telemetry', validPayload)?.vehicleId).toBe('CAM-01');
    expect(parseVehicleTelemetryPayload('mvts/vehicles/CAM-02/telemetry', validPayload)).toBeNull();
    expect(parseVehicleTelemetryPayload('mvts/vehicles/CAM-01/telemetry', Buffer.from('{bad-json'))).toBeNull();

    const negativeSpeed = Buffer.from(
      JSON.stringify({ ...JSON.parse(validPayload.toString('utf8')), speedKmh: -5 }),
      'utf8'
    );
    expect(parseVehicleTelemetryPayload('mvts/vehicles/CAM-01/telemetry', negativeSpeed)).toBeNull();
  });

  it('valida eventos de estado LWT y eventos de dominio JSON', () => {
    expect(parseVehicleStatusTopic('mvts/vehicles/CAM-01/status', Buffer.from('OFFLINE'))).toEqual({
      vehicleId: 'CAM-01',
      status: 'OFFLINE'
    });
    expect(parseVehicleStatusTopic('mvts/vehicles/CAM-01/status', Buffer.from('ONLINE'))).toBeNull();

    expect(
      parseTrafficLightEventPayload(Buffer.from(JSON.stringify({ id: 'SEM-01', color: 'GREEN' })))
    ).not.toBeNull();
    expect(
      parseTrafficLightEventPayload(Buffer.from(JSON.stringify({ id: 'SEM-01', color: 'BLUE' })))
    ).toBeNull();

    expect(
      parseVehicleEventPayload(
        Buffer.from(
          JSON.stringify({
            id: 'CAM-01',
            coordinates: { x: 1, y: 2, latitude: 3, longitude: 4 },
            status: 'MOVING',
            materialType: 'COBRE'
          })
        )
      )
    ).not.toBeNull();
    expect(parseVehicleEventPayload(Buffer.from('[]'))).toBeNull();

    expect(
      parseMaterialDeliveryEventPayload(
        Buffer.from(
          JSON.stringify({
            id: 'DEL-1',
            vehicleId: 'CAM-01',
            materialType: 'ORO',
            quantityTons: 120
          })
        )
      )
    ).not.toBeNull();
    expect(
      parseMaterialDeliveryEventPayload(
        Buffer.from(
          JSON.stringify({
            id: 'DEL-1',
            vehicleId: 'CAM-01',
            materialType: 'URANIO',
            quantityTons: 120
          })
        )
      )
    ).toBeNull();

    expect(
      parseProtocolTraceEventPayload(
        Buffer.from(
          JSON.stringify({
            id: 'TRC-1',
            protocol: 'MQTT',
            source: 'CAM-01',
            target: 'vehicle-manager',
            summary: 'Ping',
            timestamp: new Date().toISOString()
          })
        )
      )
    ).not.toBeNull();
  });

  it('evalúa correctamente coincidencia de tópicos MQTT con + y #', () => {
    expect(mqttTopicMatches('mvts/vehicles/+/telemetry', 'mvts/vehicles/CAM-01/telemetry')).toBe(true);
    expect(mqttTopicMatches('mvts/vehicles/+/telemetry', 'mvts/vehicles/CAM-01/status')).toBe(false);
    expect(mqttTopicMatches('mvts/#', 'mvts/events/traffic-lights/updated')).toBe(true);
  });
});
