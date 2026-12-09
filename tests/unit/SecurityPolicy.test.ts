import { describe, expect, it } from 'vitest';
import {
  mayCallGrpc,
  mayConnectController,
  mayPublishMqtt,
  maySubscribeMqtt,
  mayUseWebFeature
} from '../../src/shared/security/SecurityPolicy';

describe('Política común de mínimo privilegio', () => {
  it('limita MQTT a los tópicos de cada camión y a eventos de cada servicio', () => {
    expect(mayPublishMqtt('CAM-01', 'mvts/vehicles/CAM-01/telemetry')).toBe(true);
    expect(mayPublishMqtt('CAM-01', 'mvts/vehicles/CAM-01/status')).toBe(true);
    expect(mayPublishMqtt('CAM-01', 'mvts/vehicles/CAM-02/telemetry')).toBe(false);
    expect(mayPublishMqtt('CAM-01', 'mvts/events/traffic-lights/updated')).toBe(false);
    expect(mayPublishMqtt('traffic-light-manager', 'mvts/events/traffic-lights/updated')).toBe(true);
    expect(mayPublishMqtt('congestion-engine', 'mvts/events/congestions/detected')).toBe(true);
    expect(mayPublishMqtt('intruso', 'mvts/events/vehicles/updated')).toBe(false);
  });

  it('rechaza comodines MQTT excesivos y suscripciones ajenas', () => {
    expect(maySubscribeMqtt('vehicle-manager', 'mvts/vehicles/+/telemetry')).toBe(true);
    expect(maySubscribeMqtt('congestion-engine', 'mvts/events/vehicles/updated')).toBe(true);
    expect(maySubscribeMqtt('CAM-02', 'mvts/events/traffic-lights/updated')).toBe(true);
    expect(maySubscribeMqtt('CAM-02', '#')).toBe(false);
    expect(maySubscribeMqtt('vehicle-manager', 'mvts/vehicles/#')).toBe(false);
    expect(maySubscribeMqtt('report-generator', 'mvts/vehicles/+/telemetry')).toBe(false);
  });

  it('vincula la identidad del controlador con su identificador de trama', () => {
    expect(mayConnectController('SEM-02', 'SEM-02')).toBe(true);
    expect(mayConnectController('SEM-02', 'SEM-03')).toBe(false);
    expect(mayConnectController('CAM-02', 'SEM-02')).toBe(false);
  });

  it('separa las operaciones gRPC por cliente e identidad del vehículo', () => {
    expect(mayCallGrpc('CAM-01', 'ReportMaterialDelivery', 'CAM-01')).toBe(true);
    expect(mayCallGrpc('CAM-01', 'ReportMaterialDelivery', 'CAM-02')).toBe(false);
    expect(mayCallGrpc('report-generator', 'GetFleetSnapshot')).toBe(true);
    expect(mayCallGrpc('report-generator', 'GetTrafficLightsSnapshot')).toBe(true);
    expect(mayCallGrpc('congestion-engine', 'ChangeLightState')).toBe(true);
    expect(mayCallGrpc('report-generator', 'ChangeLightState')).toBe(false);
  });

  it('separa el control de semáforos y los reportes gerenciales', () => {
    expect(mayUseWebFeature('operator', 'control-lights')).toBe(true);
    expect(mayUseWebFeature('operator', 'view-reports')).toBe(false);
    expect(mayUseWebFeature('manager', 'view-reports')).toBe(true);
    expect(mayUseWebFeature('manager', 'control-lights')).toBe(false);
    expect(mayUseWebFeature('anonymous', 'view-map')).toBe(false);
  });
});
