import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import * as grpc from '@grpc/grpc-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { RunningMqttBroker, startMqttBroker } from '../../src/infrastructure-nodes/mqtt-broker/main';
import { RunningCongestionEngine, startCongestionEngineService } from '../../src/services/congestion-engine/main';
import { RunningReportGenerator, startReportGeneratorService } from '../../src/services/report-generator/main';
import {
  RunningTrafficLightManager,
  startTrafficLightManagerService
} from '../../src/services/traffic-light-manager/main';
import { RunningVehicleManager, startVehicleManagerService } from '../../src/services/vehicle-manager/main';
import { MvtsServiceConfig } from '../../src/shared/config/ServiceConfig';
import { mapXYToCoordinates } from '../../src/shared/domain/value-objects/Coordinates';
import { getMineNodeById } from '../../src/shared/domain/value-objects/MineTopology';
import { ConsoleLogger } from '../../src/shared/infrastructure/logging/ConsoleLogger';
import { MqttAdapter } from '../../src/shared/infrastructure/messaging/MqttAdapter';
import { loadMvtsGrpcPackage } from '../../src/shared/protocols/GrpcLoader';
import { MQTT_TOPICS } from '../../src/shared/protocols/MqttTopics';
import { GrpcSecurity } from '../../src/shared/security/GrpcSecurity';
import { loadSecurityConfig } from '../../src/shared/security/SecurityConfig';
import { TrafficLightFirmware } from '../../src/simulators/traffic-light-controller/TrafficLightFirmware';
import { startControlCenterWebServer } from '../../src/web-servers/control-center/main';
import { startManagerialViewerWebServer } from '../../src/web-servers/managerial-viewer/main';

const OPERATOR_PASSWORD = 'operador-clave-segura-1';
const MANAGER_PASSWORD = 'gerencia-clave-segura-2';
const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'mvts-web-test-'));
const materialsDir = path.join(temporaryDirectory, 'certs');

// El arranque de los servidores web y de los servicios lee el entorno.
Object.assign(process.env, {
  MVTS_SECURITY_MODE: 'secure',
  MVTS_SECURITY_DIR: materialsDir,
  MVTS_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
  MVTS_MANAGER_PASSWORD: MANAGER_PASSWORD,
  MVTS_PUBLIC_HOSTS: '192.168.50.20',
  MVTS_VEHICLE_HTTP_PORT: '23001',
  MVTS_LIGHT_HTTP_PORT: '23002',
  MVTS_CONGESTION_PORT: '23003',
  MVTS_REPORT_PORT: '23004',
  MVTS_CONTROL_WEB_PORT: '25100',
  MVTS_MANAGER_WEB_PORT: '25200'
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json: () => any;
}

describe('Seguridad REST / WebSocket / acceso web (HTTPS + WSS + roles)', () => {
  const security = loadSecurityConfig(process.env);
  const config: MvtsServiceConfig = {
    dbPath: path.join(temporaryDirectory, 'web.sqlite'),
    security,
    mqtt: { host: '127.0.0.1', port: 21883, url: 'mqtt://127.0.0.1:21883' },
    vehicleManager: { httpPort: 23001, grpcHost: '127.0.0.1', grpcPort: 52051 },
    trafficLightManager: { httpPort: 23002, tcpPort: 24000, grpcHost: '127.0.0.1', grpcPort: 52052 },
    congestionEngine: { httpWsPort: 23003 },
    reportGenerator: { httpPort: 23004 },
    webApps: { controlCenterPort: 25100, managerialViewerPort: 25200 }
  };
  const operatorOrigin = 'https://localhost:25100';
  let ca: Buffer;
  let broker: RunningMqttBroker;
  let vehicles: RunningVehicleManager;
  let lights: RunningTrafficLightManager;
  let congestion: RunningCongestionEngine;
  let reports: RunningReportGenerator;
  let operatorWeb: { stop(): Promise<void> };
  let managerWeb: { stop(): Promise<void> };
  let firmware: TrafficLightFirmware;
  let operatorToken = '';
  let managerToken = '';

  function request(
    url: string,
    options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}
  ): Promise<HttpResult> {
    return new Promise((resolve, reject) => {
      const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
      const req = https.request(url, {
        ca,
        servername: 'localhost',
        method: options.method ?? 'GET',
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...options.headers
        }
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json: () => JSON.parse(body) });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  const bearer = (token: string, origin?: string): Record<string, string> => ({
    Authorization: `Bearer ${token}`,
    ...(origin ? { Origin: origin } : {})
  });

  async function login(webPort: number, username: string, password: string): Promise<HttpResult> {
    return request(`https://localhost:${webPort}/auth/login`, { method: 'POST', body: { username, password } });
  }

  /** Abre un WebSocket y devuelve el resultado del handshake: mensajes o código HTTP de rechazo. */
  function openWs(protocols: string[], origin?: string): Promise<{ ws?: WebSocket; status?: number }> {
    return new Promise((resolve) => {
      const ws = new WebSocket('wss://localhost:23003/ws', protocols, {
        ca,
        headers: origin ? { Origin: origin } : {}
      });
      ws.once('open', () => resolve({ ws }));
      ws.once('unexpected-response', (_req, res) => resolve({ status: res.statusCode }));
      ws.once('error', () => resolve({}));
    });
  }

  beforeAll(async () => {
    const setup = spawnSync(
      process.execPath,
      [path.resolve(__dirname, '../../scripts/setup-security.cjs'), `--dir=${materialsDir}`],
      { encoding: 'utf8', timeout: 60_000, env: { ...process.env, MVTS_CERT_IPS: '192.168.50.20' } }
    );
    if (setup.status !== 0) throw new Error(setup.stderr || setup.stdout || 'Falló setup-security');
    ca = fs.readFileSync(security.caCertPath);

    broker = await startMqttBroker(config.mqtt.port);
    vehicles = await startVehicleManagerService(config);
    lights = await startTrafficLightManagerService(config);
    congestion = await startCongestionEngineService(config);
    reports = await startReportGeneratorService(config);
    operatorWeb = await startControlCenterWebServer();
    managerWeb = await startManagerialViewerWebServer();
    firmware = new TrafficLightFirmware(
      'SEM-02',
      getMineNodeById('N_INT_CENTRAL'),
      '127.0.0.1',
      config.trafficLightManager.tcpPort,
      { greenDurationMs: 60_000, yellowDurationMs: 10_000, redDurationMs: 60_000, initialColor: 'GREEN' },
      new ConsoleLogger('Test-SEM-02')
    );
    firmware.start();
    await sleep(500);

    operatorToken = (await login(25100, 'operador', OPERATOR_PASSWORD)).json().token;
    managerToken = (await login(25200, 'gerencia', MANAGER_PASSWORD)).json().token;
  }, 60_000);

  afterAll(async () => {
    firmware?.stop();
    await operatorWeb?.stop();
    await managerWeb?.stop();
    await reports?.stop();
    await congestion?.stop();
    await lights?.stop();
    await vehicles?.stop();
    await broker?.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it('solo atiende por HTTPS: una petición HTTP en claro no obtiene respuesta de la API', async () => {
    const plain = await fetch('http://127.0.0.1:23001/api/vehicles').then(
      (res) => res.status,
      () => 'rechazada'
    );
    expect(plain).toBe('rechazada');
  });

  it('inicio de sesión: credenciales válidas emiten el rol del sitio y las inválidas se rechazan', async () => {
    expect((await login(25100, 'operador', 'incorrecta-123456')).status).toBe(401);
    // La contraseña de gerencia no sirve en el sitio del operador, ni al revés.
    expect((await login(25100, 'gerencia', MANAGER_PASSWORD)).status).toBe(401);
    expect((await login(25200, 'operador', OPERATOR_PASSWORD)).status).toBe(401);
    expect(operatorToken).not.toBe('');
    expect(managerToken).not.toBe('');
  });

  it('clientes sin token o con token alterado reciben 401 en todas las rutas REST', async () => {
    const tampered = `${operatorToken.slice(0, -2)}xx`;
    for (const url of [
      'https://localhost:23001/api/vehicles',
      'https://localhost:23002/api/traffic-lights',
      'https://localhost:23003/api/congestions/active',
      'https://localhost:23004/api/reports/summary'
    ]) {
      expect((await request(url)).status).toBe(401);
      expect((await request(url, { headers: bearer(tampered) })).status).toBe(401);
    }
    const put = await request('https://localhost:23002/api/traffic-lights/SEM-02/state', {
      method: 'PUT', body: { color: 'GREEN' }
    });
    expect(put.status).toBe(401);
  });

  it('el operador controla semáforos y consulta el mapa, pero no ve reportes', async () => {
    const list = await request('https://localhost:23001/api/vehicles', { headers: bearer(operatorToken, operatorOrigin) });
    expect(list.status).toBe(200);
    const put = await request('https://localhost:23002/api/traffic-lights/SEM-02/state', {
      method: 'PUT',
      headers: bearer(operatorToken, operatorOrigin),
      body: { color: 'RED', controlMode: 'MANUAL', requestedBy: 'SUPLANTADO', reason: 'Prueba de operador' }
    });
    expect(put.status).toBe(200);
    expect(put.json().deliveredOverTcp).toBe(true);
    expect(put.json().trafficLight.lastChangedBy).toBe('operador'); // identidad tomada del token
    expect((await request('https://localhost:23004/api/reports/summary', { headers: bearer(operatorToken) })).status)
      .toBe(403);
  });

  it('gerencia consulta reportes pero no controla actuadores ni accede a la operación', async () => {
    const summary = await request('https://localhost:23004/api/reports/summary', {
      headers: bearer(managerToken, 'https://localhost:25200')
    });
    expect(summary.status).toBe(200);
    const csv = await request('https://localhost:23004/api/reports/materials/export?period=day&format=csv', {
      headers: bearer(managerToken)
    });
    expect(csv.status).toBe(200);
    const put = await request('https://localhost:23002/api/traffic-lights/SEM-02/state', {
      method: 'PUT', headers: bearer(managerToken), body: { color: 'GREEN' }
    });
    expect(put.status).toBe(403);
    expect((await request('https://localhost:23002/api/traffic-lights', { headers: bearer(managerToken) })).status)
      .toBe(403);
    expect((await request('https://localhost:23003/api/congestions/active', { headers: bearer(managerToken) })).status)
      .toBe(403);
  });

  it('CORS y origen: solo los orígenes de los sitios MVTS (y el host público configurado)', async () => {
    const evil = await request('https://localhost:23001/api/vehicles', {
      headers: bearer(operatorToken, 'https://evil.example')
    });
    expect(evil.status).toBe(403);

    const preflight = (origin: string): Promise<HttpResult> => request('https://localhost:23002/api/traffic-lights/SEM-02/state', {
      method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'authorization' }
    });
    const good = await preflight('https://192.168.50.20:25100'); // demo desde otra computadora
    expect(good.headers['access-control-allow-origin']).toBe('https://192.168.50.20:25100');
    const bad = await preflight('https://evil.example');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('WebSocket: rechaza sin token, con token de gerencia, token falso y origen ajeno', async () => {
    expect((await openWs(['mvts.v1'], operatorOrigin)).status).toBe(401);
    expect((await openWs(['mvts.v1', 'bearer.falso.falso'], operatorOrigin)).status).toBe(401);
    expect((await openWs(['mvts.v1', `bearer.${managerToken}`], 'https://localhost:25200')).status).toBe(403);
    expect((await openWs(['mvts.v1', `bearer.${operatorToken}`], 'https://evil.example')).status).toBe(403);
  });

  it('WebSocket: el operador recibe el snapshot y sus comandos se validan y se atribuyen al token', async () => {
    const { ws } = await openWs(['mvts.v1', `bearer.${operatorToken}`], operatorOrigin);
    expect(ws).toBeDefined();
    expect(ws!.protocol).toBe('mvts.v1'); // el token nunca se devuelve como subprotocolo
    const messages: any[] = [];
    ws!.on('message', (data) => messages.push(JSON.parse(data.toString('utf8'))));
    await sleep(300);
    expect(messages.some((m) => m.type === 'SNAPSHOT')).toBe(true);

    ws!.send(JSON.stringify({
      type: 'OVERRIDE_TRAFFIC_LIGHT',
      payload: { trafficLightId: 'SEM-02', targetColor: 'PURPURA', controlMode: 'MANUAL', requestedBy: 'x', reason: 'x' }
    }));
    await sleep(300);
    expect(messages.find((m) => m.type === 'COMMAND_RESULT')?.payload.success).toBe(false);

    messages.length = 0;
    ws!.send(JSON.stringify({
      type: 'OVERRIDE_TRAFFIC_LIGHT',
      payload: { trafficLightId: 'SEM-02', targetColor: 'GREEN', controlMode: 'MANUAL', requestedBy: 'SUPLANTADO', reason: 'WS' }
    }));
    await sleep(800);
    expect(messages.find((m) => m.type === 'COMMAND_RESULT')?.payload.success).toBe(true);
    const state = await request('https://localhost:23002/api/traffic-lights/SEM-02', {
      headers: bearer(operatorToken)
    });
    expect(state.json().lastChangedBy).toBe('operador via congestion-engine');
    ws!.close();
  });

  it('sirve el mapa localmente y limita las teselas externas al sitio del operador', async () => {
    const operator = await request('https://localhost:25100/');
    const leaflet = await request('https://localhost:25100/vendor/leaflet/leaflet.js');
    const management = await request('https://localhost:25200/');
    expect(operator.status).toBe(200);
    expect(operator.body).toContain('Proyección ilustrativa · No es GPS real');
    expect(leaflet.status).toBe(200);
    expect(operator.headers['content-security-policy']).toContain('https://tile.openstreetmap.org');
    expect(management.headers['content-security-policy']).not.toContain('tile.openstreetmap.org');
    expect(operator.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(management.headers['referrer-policy']).toBe('no-referrer');
    expect((await request('https://localhost:25200/vendor/leaflet/leaflet.js')).status).toBe(404);
  });

  it('flujo protegido completo: TLS/TCP → MQTT → WSS, entrega gRPC y reportes HTTPS', async () => {
    const opened = await openWs(['mvts.v1', `bearer.${operatorToken}`], operatorOrigin);
    expect(opened.ws).toBeDefined();
    const events: Array<{ type: string }> = [];
    opened.ws!.on('message', (raw) => events.push(JSON.parse(raw.toString('utf8'))));
    const trucks = (['CAM-01', 'CAM-02'] as const).map((id) =>
      new MqttAdapter(config.mqtt.url, `secure-flow-${id}`, new ConsoleLogger('Secure-E2E'), undefined,
        { identity: id, security })
    );
    const grpcSecurity = GrpcSecurity.forIdentity('CAM-01', security);
    const deliveryClient = new (loadMvtsGrpcPackage().VehicleDeliveryService)(
      `${config.vehicleManager.grpcHost}:${config.vehicleManager.grpcPort}`,
      grpcSecurity.channelCredentials(),
      grpcSecurity.clientChannelOptions('vehicle-manager')
    ) as grpc.Client & {
      ReportMaterialDelivery: (
        request: Record<string, unknown>, options: grpc.CallOptions,
        callback: (err: grpc.ServiceError | null, response: Record<string, unknown>) => void
      ) => void;
    };
    try {
      const red = await request('https://localhost:23002/api/traffic-lights/SEM-02/state', {
        method: 'PUT', headers: bearer(operatorToken, operatorOrigin),
        body: { color: 'RED', controlMode: 'MANUAL', reason: 'Congestión de prueba' }
      });
      expect(red.status).toBe(200);
      expect(red.json().deliveredOverTcp).toBe(true);
      await Promise.all(trucks.map((client) => client.connect()));
      for (const [index, id] of (['CAM-01', 'CAM-02'] as const).entries()) {
        const coords = mapXYToCoordinates(index === 0 ? 475 : 460, index === 0 ? 325 : 330);
        await trucks[index].publish(MQTT_TOPICS.vehicleTelemetry(id), {
          vehicleId: id, name: `Camión ${id}`, model: 'Camión minero',
          ...coords, speedKmh: 0, headingDeg: 0, status: 'WAITING_LIGHT',
          currentZone: 'Intersección Central', currentRouteId: 'ROUTE_COBRE_NORTE',
          nextTrafficLightId: 'SEM-02', materialType: 'COBRE', currentLoadTons: 215,
          tripDirection: 'LOADED_TO_DESTINATION', timestamp: new Date().toISOString()
        }, { qos: 0 });
      }
      for (let i = 0; i < 16 && !events.some((e) => e.type === 'CONGESTION_ALERT'); i++) {
        await sleep(250);
      }
      expect(events.some((e) => e.type === 'CONGESTION_ALERT')).toBe(true);

      const deliveryId = 'E2E-SECURE-DEL-001';
      const receipt = await new Promise<Record<string, unknown>>((resolve, reject) =>
        deliveryClient.ReportMaterialDelivery({
          delivery_id: deliveryId, vehicle_id: 'CAM-01', vehicle_name: 'Camión CAM-01',
          material_type: 'COBRE', quantity_tons: 215, origin_zone: 'Tajo Norte',
          destination_zone: 'Planta Chancadora', delivered_at: new Date().toISOString()
        }, { deadline: new Date(Date.now() + 5000) }, (err, response) =>
          err ? reject(err) : resolve(response))
      );
      expect(receipt.accepted).toBe(true);
      for (const period of ['day', 'week', 'month']) {
        const result = await request(`https://localhost:23004/api/reports/materials?period=${period}`, {
          headers: bearer(managerToken)
        });
        expect(result.status).toBe(200);
        expect(result.json().deliveries.some((item: { id: string }) => item.id === deliveryId)).toBe(true);
      }
      const congestionReport = await request('https://localhost:23004/api/reports/congestions?period=day', {
        headers: bearer(managerToken)
      });
      expect(congestionReport.json().totalEvents).toBeGreaterThan(0);
      expect((await request('https://localhost:23004/api/reports/materials?period=day')).status).toBe(401);
    } finally {
      opened.ws?.close();
      deliveryClient.close();
      await Promise.all(trucks.map((client) => client.disconnect()));
    }
  });

  it('los sitios web se sirven por HTTPS con el host con el que se accede (no localhost fijo)', async () => {
    const remote = await request('https://localhost:25100/config.js', { headers: { Host: '192.168.50.20:25100' } });
    expect(remote.status).toBe(200);
    expect(remote.body).toContain('https://192.168.50.20:23001');
    expect(remote.body).toContain('wss://192.168.50.20:23003/ws');
    expect(remote.body).not.toContain('localhost');
    expect(remote.body).not.toMatch(/ws:\/\//);

    const injected = await request('https://localhost:25200/config.js', { headers: { Host: 'x";alert(1);//' } });
    expect(injected.body).not.toContain('alert(1)');

    expect(remote.headers['content-security-policy']).toContain("default-src 'self'");
    expect(remote.headers['x-frame-options']).toBe('DENY');
    const page = await request('https://localhost:25100/');
    expect(page.status).toBe(200);
    expect(page.body).toContain('/shared/auth.js');
  });
});
