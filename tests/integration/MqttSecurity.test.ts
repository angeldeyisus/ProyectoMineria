import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mqtt from 'mqtt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RunningMqttBroker, startMqttBroker } from '../../src/infrastructure-nodes/mqtt-broker/main';
import { ConsoleLogger } from '../../src/shared/infrastructure/logging/ConsoleLogger';
import { MqttAdapter } from '../../src/shared/infrastructure/messaging/MqttAdapter';
import { parseVehicleTelemetryPayload } from '../../src/shared/infrastructure/messaging/MqttPayloadValidator';
import { MQTT_TOPICS, ProtocolTraceEvent } from '../../src/shared/protocols/MqttTopics';
import {
  loadSecurityConfig,
  MvtsSecurityConfig,
  readIdentityMaterials
} from '../../src/shared/security/SecurityConfig';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createSelfSignedCert(dir: string, commonName: string): { cert: Buffer; key: Buffer } {
  const openssl =
    process.env.OPENSSL_BIN ||
    (process.platform === 'win32' && fs.existsSync('C:\\Program Files\\Git\\usr\\bin\\openssl.exe')
      ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'
      : 'openssl');
  const keyPath = path.join(dir, `${commonName}-rogue.key`);
  const certPath = path.join(dir, `${commonName}-rogue.crt`);
  const res = spawnSync(
    openssl,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-sha256',
      '-days',
      '1',
      '-subj',
      `/CN=${commonName}`,
      '-keyout',
      keyPath,
      '-out',
      certPath
    ],
    { encoding: 'utf8', timeout: 30_000, windowsHide: true }
  );
  if (res.status !== 0) {
    throw new Error(res.stderr || 'No se pudo generar certificado autofirmado de prueba');
  }
  return {
    cert: fs.readFileSync(certPath),
    key: fs.readFileSync(keyPath)
  };
}

describe('Seguridad MQTT (mTLS, autenticación por certificado y ACL por tópico)', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mvts-mqtt-sec-'));
  const certsDir = path.join(tempRoot, 'certs');
  const logger = new ConsoleLogger('Test-MQTT-Sec');

  let security: MvtsSecurityConfig;
  let broker: RunningMqttBroker;
  let mqttUrl: string;

  beforeAll(async () => {
    const setup = spawnSync(
      process.execPath,
      [path.resolve(__dirname, '../../scripts/setup-security.cjs'), `--dir=${certsDir}`],
      { encoding: 'utf8', timeout: 60_000 }
    );
    if (setup.status !== 0) {
      throw new Error(setup.stderr || setup.stdout || 'Falló setup-security.cjs');
    }
    security = loadSecurityConfig({
      MVTS_SECURITY_MODE: 'secure',
      MVTS_SECURITY_DIR: certsDir
    });
    broker = await startMqttBroker({ port: 0, host: '127.0.0.1', security });
    mqttUrl = `mqtt://127.0.0.1:${broker.port}`;
  }, 65_000);

  afterAll(async () => {
    await broker?.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('rechaza conexiones sin mTLS, sin certificado de cliente o con certificado de otra CA', async () => {
    // 1. Conexión en claro (tcp/mqtt sin TLS)
    const plainAdapter = new MqttAdapter(mqttUrl, 'plain-intruder', logger, {
      reconnectPeriod: 0,
      connectTimeout: 2000
    });
    await expect(plainAdapter.connect()).rejects.toThrow();

    // 2. Conexión TLS sin certificado de cliente
    const ca = fs.readFileSync(security.caCertPath);
    const noClientCertAdapter = new MqttAdapter(`mqtts://127.0.0.1:${broker.port}`, 'no-cert', logger, {
      ca,
      rejectUnauthorized: true,
      reconnectPeriod: 0,
      connectTimeout: 2000
    });
    await expect(noClientCertAdapter.connect()).rejects.toThrow();

    // 3. Certificado autofirmado no emitido por la CA local (aunque declare CN=CAM-01)
    const rogue = createSelfSignedCert(tempRoot, 'CAM-01');
    const rogueAdapter = new MqttAdapter(`mqtts://127.0.0.1:${broker.port}`, 'rogue-cam01', logger, {
      ca,
      cert: rogue.cert,
      key: rogue.key,
      rejectUnauthorized: true,
      reconnectPeriod: 0,
      connectTimeout: 2000
    });
    await expect(rogueAdapter.connect()).rejects.toThrow();
  });

  it('rechaza identidades no permitidas en MQTT y LWT hacia tópicos ajenos', async () => {
    // Controlador de semáforo SEM-01 no debe autenticarse contra el broker MQTT
    const semMaterials = readIdentityMaterials(security, 'SEM-01');
    const semClient = new MqttAdapter(`mqtts://127.0.0.1:${broker.port}`, 'SEM-01', logger, {
      ca: semMaterials.ca,
      cert: semMaterials.cert,
      key: semMaterials.key,
      rejectUnauthorized: true,
      reconnectPeriod: 0
    });
    await expect(semClient.connect()).rejects.toThrow();

    // CAM-01 intentando registrar un Last Will (LWT) en el tópico de CAM-02
    const cam01BadWill = new MqttAdapter(
      mqttUrl,
      'cam01-bad-will',
      logger,
      {
        reconnectPeriod: 0,
        will: {
          topic: MQTT_TOPICS.vehicleStatus('CAM-02'),
          payload: Buffer.from('OFFLINE'),
          qos: 1,
          retain: false
        }
      },
      { identity: 'CAM-01', security }
    );
    await expect(cam01BadWill.connect()).rejects.toThrow();
  });

  it('permite telemetría QoS 0, eventos QoS 1, retain, LWT y trazas por mTLS sin confiar en clientId', async () => {
    const vehicleManager = new MqttAdapter(
      mqttUrl,
      'vm-test',
      logger,
      undefined,
      { identity: 'vehicle-manager', security }
    );
    const lightManager = new MqttAdapter(
      mqttUrl,
      'tlm-test',
      logger,
      undefined,
      { identity: 'traffic-light-manager', security }
    );
    const congestionEngine = new MqttAdapter(
      mqttUrl,
      'ce-test',
      logger,
      undefined,
      { identity: 'congestion-engine', security }
    );
    const reportGenerator = new MqttAdapter(
      mqttUrl,
      'rg-test',
      logger,
      undefined,
      { identity: 'report-generator', security }
    );

    const receivedTelemetry: string[] = [];
    const receivedLwt: Array<{ topic: string; body: string }> = [];
    const receivedTraces: ProtocolTraceEvent[] = [];
    const receivedLightInEngine: string[] = [];
    const receivedLightInTruck: string[] = [];

    try {
      await Promise.all([
        vehicleManager.connect(),
        lightManager.connect(),
        congestionEngine.connect(),
        reportGenerator.connect()
      ]);

      await vehicleManager.subscribe(
        MQTT_TOPICS.vehicleTelemetryWildcard,
        (topic, payload) => {
          const parsed = parseVehicleTelemetryPayload(topic, payload);
          if (parsed) {
            receivedTelemetry.push(parsed.vehicleId);
          }
        },
        0
      );
      await vehicleManager.subscribe(
        MQTT_TOPICS.vehicleStatusWildcard,
        (topic, payload) => {
          receivedLwt.push({ topic, body: payload.toString('utf8') });
        },
        1
      );
      await congestionEngine.subscribe(
        MQTT_TOPICS.eventTrafficLightUpdated,
        (_topic, payload) => {
          receivedLightInEngine.push(payload.toString('utf8'));
        },
        1
      );
      await congestionEngine.subscribe(
        MQTT_TOPICS.eventProtocolTrace,
        (_topic, payload) => {
          receivedTraces.push(JSON.parse(payload.toString('utf8')) as ProtocolTraceEvent);
        },
        0
      );

      // Publicación retenida (QoS 1 + retain) antes de que CAM-01 se conecte
      await lightManager.publish(
        MQTT_TOPICS.eventTrafficLightUpdated,
        { id: 'SEM-02', color: 'RED', updatedAt: new Date().toISOString() },
        { qos: 1, retain: true }
      );

      // CAM-01 usa un clientId que intenta suplantar a otro componente, pero el broker usa el CN del certificado
      const cam01Materials = readIdentityMaterials(security, 'CAM-01');
      const cam01Raw = mqtt.connect(`mqtts://127.0.0.1:${broker.port}`, {
        clientId: 'mvts-vehicle-manager-spoof',
        clean: true,
        reconnectPeriod: 0,
        ca: cam01Materials.ca,
        cert: cam01Materials.cert,
        key: cam01Materials.key,
        rejectUnauthorized: true,
        will: {
          topic: MQTT_TOPICS.vehicleStatus('CAM-01'),
          payload: Buffer.from('OFFLINE'),
          qos: 1,
          retain: false
        }
      });
      await new Promise<void>((resolve, reject) => {
        cam01Raw.once('connect', () => resolve());
        cam01Raw.once('error', reject);
      });

      cam01Raw.on('message', (_topic, payload) => {
        receivedLightInTruck.push(payload.toString('utf8'));
      });
      await cam01Raw.subscribeAsync(MQTT_TOPICS.eventTrafficLightUpdated, { qos: 1 });

      await new Promise<void>((resolve, reject) => {
        cam01Raw.publish(
          MQTT_TOPICS.vehicleTelemetry('CAM-01'),
          JSON.stringify({
            vehicleId: 'CAM-01',
            name: 'Haul CAT 797F #01',
            model: 'CAT 797F',
            x: 400,
            y: 300,
            latitude: -23.5,
            longitude: -69.2,
            speedKmh: 25,
            headingDeg: 45,
            status: 'MOVING',
            currentZone: 'Tajo Norte',
            currentRouteId: 'ROUTE_COBRE_NORTE',
            nextTrafficLightId: 'SEM-02',
            materialType: 'COBRE',
            currentLoadTons: 210,
            tripDirection: 'LOADED_TO_DESTINATION',
            timestamp: new Date().toISOString()
          }),
          { qos: 0 },
          (err) => (err ? reject(err) : resolve())
        );
      });

      const trace: ProtocolTraceEvent = {
        id: 'TRC-SEC-1',
        protocol: 'MQTT',
        source: 'Generador de Reportes',
        target: 'Motor de Congestiones',
        summary: 'Consulta protegida',
        timestamp: new Date().toISOString()
      };
      await reportGenerator.publish(MQTT_TOPICS.eventProtocolTrace, trace, { qos: 0 });

      await sleep(300);
      expect(receivedTelemetry).toContain('CAM-01');
      expect(receivedLightInEngine.length).toBeGreaterThanOrEqual(1);
      expect(receivedLightInTruck.some((m) => m.includes('SEM-02'))).toBe(true);
      expect(receivedTraces.some((t) => t.id === 'TRC-SEC-1')).toBe(true);

      // Simular desconexión abrupta (sin DISCONNECT limpio) para verificar LWT sobre mTLS
      cam01Raw.stream.destroy();
      await sleep(350);
      expect(receivedLwt).toContainEqual({
        topic: MQTT_TOPICS.vehicleStatus('CAM-01'),
        body: 'OFFLINE'
      });
    } finally {
      await Promise.all([
        vehicleManager.disconnect(),
        lightManager.disconnect(),
        congestionEngine.disconnect(),
        reportGenerator.disconnect()
      ]);
    }
  });

  it('rechaza publicaciones y suscripciones a tópicos ajenos o comodines excesivos', async () => {
    const vehicleManager = new MqttAdapter(
      mqttUrl,
      'vm-acl-check',
      logger,
      undefined,
      { identity: 'vehicle-manager', security }
    );
    const congestionEngine = new MqttAdapter(
      mqttUrl,
      'ce-acl-check',
      logger,
      undefined,
      { identity: 'congestion-engine', security }
    );
    const cam01 = new MqttAdapter(
      mqttUrl,
      'cam01-acl-check',
      logger,
      { reconnectPeriod: 0 },
      { identity: 'CAM-01', security }
    );
    const reportGenerator = new MqttAdapter(
      mqttUrl,
      'rg-acl-check',
      logger,
      { reconnectPeriod: 0 },
      { identity: 'report-generator', security }
    );

    const unauthorizedTelemetries: string[] = [];
    const unauthorizedEvents: string[] = [];

    try {
      await Promise.all([
        vehicleManager.connect(),
        congestionEngine.connect(),
        cam01.connect(),
        reportGenerator.connect()
      ]);

      await vehicleManager.subscribe(
        MQTT_TOPICS.vehicleTelemetryWildcard,
        (topic) => {
          unauthorizedTelemetries.push(topic);
        },
        0
      );
      await congestionEngine.subscribe(
        MQTT_TOPICS.eventTrafficLightUpdated,
        (_topic, payload) => {
          unauthorizedEvents.push(payload.toString('utf8'));
        },
        1
      );

      // Suscripciones prohibidas (SUBACK 0x80 / Subscribe error)
      await expect(cam01.subscribe('#', () => undefined, 0)).rejects.toThrow(/0x80|Subscribe error/i);
      await expect(cam01.subscribe(MQTT_TOPICS.vehicleTelemetryWildcard, () => undefined, 0)).rejects.toThrow(
        /0x80|Subscribe error/i
      );
      await expect(vehicleManager.subscribe('mvts/vehicles/#', () => undefined, 0)).rejects.toThrow(
        /0x80|Subscribe error/i
      );
      await expect(reportGenerator.subscribe(MQTT_TOPICS.vehicleTelemetryWildcard, () => undefined, 0)).rejects.toThrow(
        /0x80|Subscribe error/i
      );

      // Publicación prohibida: CAM-01 intentando publicar en tópico de CAM-02 (desconecta al cliente infractor)
      await cam01.publish(MQTT_TOPICS.vehicleTelemetry('CAM-02'), { spoof: true }, { qos: 0 }).catch(() => undefined);

      // Publicación prohibida: report-generator intentando emitir evento de semáforo (QoS 1 rechazado al cerrar sesión)
      await expect(
        reportGenerator.publish(MQTT_TOPICS.eventTrafficLightUpdated, { id: 'FAKE-SEM' }, { qos: 1 })
      ).rejects.toThrow();

      await sleep(300);
      expect(unauthorizedTelemetries).not.toContain('mvts/vehicles/CAM-02/telemetry');
      expect(unauthorizedEvents.some((msg) => msg.includes('FAKE-SEM'))).toBe(false);
    } finally {
      await Promise.all([
        vehicleManager.disconnect(),
        congestionEngine.disconnect(),
        cam01.disconnect(),
        reportGenerator.disconnect()
      ]);
    }
  });

  it('conserva reconexión automática segura por mTLS tras reinicio del broker', async () => {
    const dedicatedBroker = await startMqttBroker({ port: 0, host: '127.0.0.1', security });
    const dedicatedPort = dedicatedBroker.port;
    const dedicatedUrl = `mqtt://127.0.0.1:${dedicatedPort}`;

    const vm = new MqttAdapter(
      dedicatedUrl,
      'vm-reconnect-test',
      logger,
      { reconnectPeriod: 300 },
      { identity: 'vehicle-manager', security }
    );
    const cam01 = new MqttAdapter(
      dedicatedUrl,
      'cam01-reconnect-test',
      logger,
      { reconnectPeriod: 300 },
      { identity: 'CAM-01', security }
    );

    const received: string[] = [];
    let restartedBroker: RunningMqttBroker | null = null;

    try {
      await vm.connect();
      await cam01.connect();
      await vm.subscribe(
        MQTT_TOPICS.vehicleTelemetryWildcard,
        (topic) => {
          received.push(topic);
        },
        0
      );

      // Simular caída y reinicio del broker en el mismo puerto
      await dedicatedBroker.close();
      await sleep(250);
      restartedBroker = await startMqttBroker({ port: dedicatedPort, host: '127.0.0.1', security });
      await sleep(1100);

      await cam01.publish(
        MQTT_TOPICS.vehicleTelemetry('CAM-01'),
        { vehicleId: 'CAM-01', ok: true },
        { qos: 0 }
      );
      await sleep(300);
      expect(received).toContain(MQTT_TOPICS.vehicleTelemetry('CAM-01'));
    } finally {
      await cam01.disconnect();
      await vm.disconnect();
      await restartedBroker?.close();
    }
  });
});
