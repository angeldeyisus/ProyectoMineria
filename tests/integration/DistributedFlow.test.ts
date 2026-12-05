import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as grpc from '@grpc/grpc-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { RunningMqttBroker, startMqttBroker } from '../../src/infrastructure-nodes/mqtt-broker/main';
import {
  RunningCongestionEngine,
  startCongestionEngineService
} from '../../src/services/congestion-engine/main';
import {
  RunningReportGenerator,
  startReportGeneratorService
} from '../../src/services/report-generator/main';
import {
  RunningTrafficLightManager,
  startTrafficLightManagerService
} from '../../src/services/traffic-light-manager/main';
import {
  RunningVehicleManager,
  startVehicleManagerService
} from '../../src/services/vehicle-manager/main';
import { MvtsServiceConfig } from '../../src/shared/config/ServiceConfig';
import { mapXYToCoordinates } from '../../src/shared/domain/value-objects/Coordinates';
import { getMineNodeById } from '../../src/shared/domain/value-objects/MineTopology';
import { ConsoleLogger } from '../../src/shared/infrastructure/logging/ConsoleLogger';
import { MqttAdapter } from '../../src/shared/infrastructure/messaging/MqttAdapter';
import { loadMvtsGrpcPackage } from '../../src/shared/protocols/GrpcLoader';
import { MQTT_TOPICS } from '../../src/shared/protocols/MqttTopics';
import { ServerToClientWsMessage } from '../../src/shared/protocols/WsProtocol';
import { TrafficLightFirmware } from '../../src/simulators/traffic-light-controller/TrafficLightFirmware';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('Integración Distribuida End-to-End (MQTT + TCP + gRPC + WebSocket + REST)', () => {
  const tempDb = path.join(os.tmpdir(), `mvts-e2e-${Date.now()}.sqlite`);
  const testConfig: MvtsServiceConfig = {
    dbPath: tempDb,
    mqtt: { host: '127.0.0.1', port: 11883, url: 'mqtt://127.0.0.1:11883' },
    vehicleManager: { httpPort: 13001, grpcHost: '127.0.0.1', grpcPort: 51051 },
    trafficLightManager: { httpPort: 13002, tcpPort: 14000, grpcHost: '127.0.0.1', grpcPort: 51052 },
    congestionEngine: { httpWsPort: 13003 },
    reportGenerator: { httpPort: 13004 },
    webApps: { controlCenterPort: 14100, managerialViewerPort: 14200 }
  };

  let broker: RunningMqttBroker;
  let vehicleMgr: RunningVehicleManager;
  let lightMgr: RunningTrafficLightManager;
  let congestionEng: RunningCongestionEngine;
  let reportGen: RunningReportGenerator;
  let sem02Firmware: TrafficLightFirmware;

  beforeAll(async () => {
    broker = await startMqttBroker(testConfig.mqtt.port);
    vehicleMgr = await startVehicleManagerService(testConfig);
    lightMgr = await startTrafficLightManagerService(testConfig);
    congestionEng = await startCongestionEngineService(testConfig);
    reportGen = await startReportGeneratorService(testConfig);

    sem02Firmware = new TrafficLightFirmware(
      'SEM-02',
      getMineNodeById('N_INT_CENTRAL'),
      '127.0.0.1',
      testConfig.trafficLightManager.tcpPort,
      { greenDurationMs: 60_000, yellowDurationMs: 10_000, redDurationMs: 60_000, initialColor: 'GREEN' },
      new ConsoleLogger('Test-SEM-02')
    );
    sem02Firmware.start();
    await sleep(400);
  });

  afterAll(async () => {
    sem02Firmware?.stop();
    await reportGen?.stop();
    await congestionEng?.stop();
    await lightMgr?.stop();
    await vehicleMgr?.stop();
    await broker?.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        if (fs.existsSync(tempDb + suffix)) fs.unlinkSync(tempDb + suffix);
      } catch {
        // Ignorar bloqueo temporal en Windows
      }
    }
  });

  it('ejercita las 5 estrategias de comunicación en un flujo completo de mina', async () => {
    // 1. Conectar cliente WebSocket simulando "Centro de Control (PC Operador)"
    const receivedWs: ServerToClientWsMessage[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${testConfig.congestionEngine.httpWsPort}/ws`);
    ws.on('message', (data) => {
      receivedWs.push(JSON.parse(data.toString('utf8')) as ServerToClientWsMessage);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await sleep(250);
    expect(receivedWs.some((m) => m.type === 'SNAPSHOT')).toBe(true);

    // 2. REST -> Gestor de Semáforos -> Socket TCP -> Firmware SEM-02 (cambiar a RED MANUAL)
    const restPut = await fetch(`http://127.0.0.1:${testConfig.trafficLightManager.httpPort}/api/traffic-lights/SEM-02/state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        color: 'RED',
        controlMode: 'MANUAL',
        requestedBy: 'OPERADOR_TEST',
        reason: 'Prueba integración bloqueo controlado'
      })
    });
    expect(restPut.status).toBe(200);
    const putBody = (await restPut.json()) as { deliveredOverTcp: boolean; trafficLight: { color: string } };
    expect(putBody.deliveredOverTcp).toBe(true);
    expect(putBody.trafficLight.color).toBe('RED');

    // 3. MQTT Pub/Sub: Dos camiones reportan telemetría detenidos frente a SEM-02 en ROJO
    const truckMqtt = new MqttAdapter(testConfig.mqtt.url, 'test-truck-pub', new ConsoleLogger('Test-MQTT'));
    await truckMqtt.connect();

    const pos1 = mapXYToCoordinates(475, 325);
    const pos2 = mapXYToCoordinates(460, 330);
    await truckMqtt.publish(
      MQTT_TOPICS.vehicleTelemetry('CAM-01'),
      {
        vehicleId: 'CAM-01',
        name: 'Haul CAT 797F #01',
        model: 'CAT 797F',
        ...pos1,
        speedKmh: 0,
        headingDeg: 0,
        status: 'WAITING_LIGHT',
        currentZone: 'Intersección Central',
        currentRouteId: 'ROUTE_COBRE_NORTE',
        nextTrafficLightId: 'SEM-02',
        materialType: 'COBRE',
        currentLoadTons: 215,
        tripDirection: 'LOADED_TO_DESTINATION',
        timestamp: new Date().toISOString()
      },
      { qos: 0 }
    );
    await truckMqtt.publish(
      MQTT_TOPICS.vehicleTelemetry('CAM-02'),
      {
        vehicleId: 'CAM-02',
        name: 'Haul Komatsu #02',
        model: 'Komatsu 930E',
        ...pos2,
        speedKmh: 1,
        headingDeg: 0,
        status: 'WAITING_LIGHT',
        currentZone: 'Intersección Central',
        currentRouteId: 'ROUTE_ORO_OESTE',
        nextTrafficLightId: 'SEM-02',
        materialType: 'ORO',
        currentLoadTons: 175,
        tripDirection: 'LOADED_TO_DESTINATION',
        timestamp: new Date().toISOString()
      },
      { qos: 0 }
    );

    // Esperar a que Motor de Congestiones evalúe (ciclo cada 2s) y dispare notificación WebSocket
    await sleep(2500);
    const congestionAlert = receivedWs.find((m) => m.type === 'CONGESTION_ALERT');
    expect(congestionAlert).toBeDefined();

    // Verificar REST GET /api/vehicles ("Solicita ubicación de camiones")
    const vehRes = await fetch(`http://127.0.0.1:${testConfig.vehicleManager.httpPort}/api/vehicles`);
    const vehJson = (await vehRes.json()) as { count: number };
    expect(vehJson.count).toBeGreaterThanOrEqual(2);

    // 4. WebSocket -> gRPC -> Gestor de Semáforos -> Socket TCP (operador despeja cambiando SEM-02 a GREEN)
    ws.send(
      JSON.stringify({
        type: 'OVERRIDE_TRAFFIC_LIGHT',
        payload: {
          trafficLightId: 'SEM-02',
          targetColor: 'GREEN',
          controlMode: 'MANUAL',
          requestedBy: 'OPERADOR_WS',
          reason: 'Despeje de congestión desde mapa en vivo'
        }
      })
    );
    await sleep(500);
    const cmdResult = receivedWs.find((m) => m.type === 'COMMAND_RESULT');
    expect(cmdResult).toBeDefined();
    if (cmdResult?.type === 'COMMAND_RESULT') {
      expect(cmdResult.payload.success).toBe(true);
    }

    // 5. gRPC: Dispositivo a Bordo reporta entrega de material al llegar al punto final
    const pkg = loadMvtsGrpcPackage();
    const deliveryClient = new pkg.VehicleDeliveryService(
      `${testConfig.vehicleManager.grpcHost}:${testConfig.vehicleManager.grpcPort}`,
      grpc.credentials.createInsecure()
    ) as unknown as grpc.Client & {
      ReportMaterialDelivery: (
        req: Record<string, unknown>,
        cb: (err: grpc.ServiceError | null, res: Record<string, unknown>) => void
      ) => void;
    };

    const grpcReceipt = await new Promise<Record<string, unknown>>((resolve, reject) => {
      deliveryClient.ReportMaterialDelivery(
        {
          delivery_id: 'E2E-DEL-001',
          vehicle_id: 'CAM-01',
          vehicle_name: 'Haul CAT 797F #01',
          material_type: 'COBRE',
          quantity_tons: 235.5,
          origin_zone: 'Tajo Norte',
          destination_zone: 'Planta Chancadora',
          delivered_at: new Date().toISOString()
        },
        (err, res) => (err ? reject(err) : resolve(res))
      );
    });
    expect(grpcReceipt.accepted).toBe(true);
    deliveryClient.close();

    // 6. REST: Dispositivo Gerencial consulta reportes (día/semana/mes) y descarga CSV/JSON
    const [matRes, congRes, summaryRes, csvRes] = await Promise.all([
      fetch(`http://127.0.0.1:${testConfig.reportGenerator.httpPort}/api/reports/materials?period=day`),
      fetch(`http://127.0.0.1:${testConfig.reportGenerator.httpPort}/api/reports/congestions?period=day`),
      fetch(`http://127.0.0.1:${testConfig.reportGenerator.httpPort}/api/reports/summary`),
      fetch(`http://127.0.0.1:${testConfig.reportGenerator.httpPort}/api/reports/materials/export?period=day&format=csv`)
    ]);

    const matReport = (await matRes.json()) as { deliveries: Array<{ id: string }>; totalTons: number };
    const congReport = (await congRes.json()) as { totalEvents: number; preventiveInsights: string[] };
    const summary = (await summaryRes.json()) as { liveOperations: { fleet: { reachable: boolean } } };
    const csvText = await csvRes.text();

    expect(matReport.deliveries.some((d) => d.id === 'E2E-DEL-001')).toBe(true);
    expect(congReport.totalEvents).toBeGreaterThanOrEqual(1);
    expect(congReport.preventiveInsights.length).toBeGreaterThan(0);
    expect(summary.liveOperations.fleet.reachable).toBe(true);
    expect(csvText).toContain('E2E-DEL-001');

    ws.close();
    await truckMqtt.disconnect();
  });
});
