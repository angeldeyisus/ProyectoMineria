import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls, { TLSSocket } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TcpTrafficLightServer } from '../../src/services/traffic-light-manager/infrastructure/TcpTrafficLightServer';
import { ILogger } from '../../src/shared/domain/ports/ILogger';
import { getMineNodeById } from '../../src/shared/domain/value-objects/MineTopology';
import {
  HelloPayload,
  serializeTcpFrame,
  StateReportPayload,
  TcpFrame,
  TcpFrameDecoder
} from '../../src/shared/protocols/TcpProtocol';
import { loadSecurityConfig, readIdentityMaterials } from '../../src/shared/security/SecurityConfig';
import { MvtsIdentity } from '../../src/shared/security/SecurityPolicy';
import { TrafficLightFirmware } from '../../src/simulators/traffic-light-controller/TrafficLightFirmware';

const silentLogger: ILogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {}
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeHelloPayload(controllerId: string): HelloPayload {
  const node = getMineNodeById(
    controllerId === 'SEM-01'
      ? 'N_INT_NORTE'
      : controllerId === 'SEM-02'
        ? 'N_INT_CENTRAL'
        : 'N_INT_SUR'
  );
  return {
    name: node.name,
    zone: node.zone,
    nodeId: node.id,
    firmwareVersion: '2.4.1-MVTS',
    color: 'GREEN',
    controlMode: 'AUTO'
  };
}

interface RawTlsClient {
  readonly socket: TLSSocket;
  readonly frames: TcpFrame[];
  waitForFrame(predicate: (frame: TcpFrame) => boolean, timeoutMs?: number): Promise<TcpFrame>;
  waitForClose(timeoutMs?: number): Promise<void>;
  send(frame: TcpFrame): void;
  close(): void;
}

async function connectRawMtlsClient(
  port: number,
  securityConfig: ReturnType<typeof loadSecurityConfig>,
  identity: MvtsIdentity
): Promise<RawTlsClient> {
  const materials = readIdentityMaterials(securityConfig, identity);
  const decoder = new TcpFrameDecoder();
  const frames: TcpFrame[] = [];
  let closed = false;
  const frameWaiters: Array<() => void> = [];
  const closeWaiters: Array<() => void> = [];

  const socket = tls.connect({
    host: '127.0.0.1',
    port,
    ca: materials.ca,
    cert: materials.cert,
    key: materials.key,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    servername: 'traffic-light-manager'
  });

  socket.on('data', (chunk) => {
    try {
      const parsed = decoder.push(chunk);
      frames.push(...parsed);
      for (const notify of frameWaiters) notify();
    } catch {
      // Ignorar tramas inválidas en cliente de prueba
    }
  });

  socket.on('close', () => {
    closed = true;
    for (const notify of closeWaiters) notify();
  });
  socket.on('error', () => {
    // Evitar unhandled error tras desconexiones forzadas por el servidor
  });

  await new Promise<void>((resolve, reject) => {
    socket.once('secureConnect', () => resolve());
    socket.once('error', reject);
  });

  return {
    socket,
    frames,
    waitForFrame: (predicate, timeoutMs = 2_000) => {
      const existing = frames.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<TcpFrame>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timeout esperando trama TCP')), timeoutMs);
        const check = (): void => {
          const found = frames.find(predicate);
          if (found) {
            clearTimeout(timer);
            resolve(found);
          }
        };
        frameWaiters.push(check);
      });
    },
    waitForClose: (timeoutMs = 2_000) => {
      if (closed || socket.destroyed) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timeout esperando cierre de socket')), timeoutMs);
        closeWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    send: (frame) => {
      socket.write(serializeTcpFrame(frame));
    },
    close: () => {
      socket.destroy();
    }
  };
}

describe('Seguridad del canal TCP de semáforos (mTLS, identidad y comandos/ACK)', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mvts-tcp-security-'));
  const certsDir = path.join(tempRoot, 'certs');
  const opensslBin =
    process.env.OPENSSL_BIN ||
    (process.platform === 'win32' && fs.existsSync('C:\\Program Files\\Git\\usr\\bin\\openssl.exe')
      ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'
      : 'openssl');
  const secureConfig = loadSecurityConfig({
    MVTS_SECURITY_MODE: 'secure',
    MVTS_SECURITY_DIR: certsDir
  });

  let untrustedCertPem = '';
  let untrustedKeyPem = '';

  beforeAll(() => {
    const res = spawnSync(
      process.execPath,
      [path.resolve(__dirname, '../../scripts/setup-security.cjs'), `--dir=${certsDir}`],
      { encoding: 'utf8', timeout: 60_000 }
    );
    if (res.status !== 0) {
      throw new Error(res.stderr || res.stdout || 'Falló setup-security.cjs');
    }

    const rogueDir = path.join(tempRoot, 'rogue');
    fs.mkdirSync(rogueDir, { recursive: true });
    const rogueGen = spawnSync(
      opensslBin,
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-sha256',
        '-days',
        '5',
        '-subj',
        '/CN=SEM-02',
        '-keyout',
        path.join(rogueDir, 'rogue.key'),
        '-out',
        path.join(rogueDir, 'rogue.crt')
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    if (rogueGen.status !== 0) {
      throw new Error(rogueGen.stderr || 'No se pudo generar certificado autofirmado de prueba');
    }
    untrustedCertPem = fs.readFileSync(path.join(rogueDir, 'rogue.crt'), 'utf8');
    untrustedKeyPem = fs.readFileSync(path.join(rogueDir, 'rogue.key'), 'utf8');
  }, 65_000);

  afterAll(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('permite cambio de luz autorizado con ACK, heartbeat y reporte de estado sobre mTLS', async () => {
    const hellos: string[] = [];
    const reports: Array<{ id: string; payload: StateReportPayload }> = [];
    const disconnects: string[] = [];

    const server = new TcpTrafficLightServer(silentLogger, {
      security: secureConfig,
      commandTimeoutMs: 2_000
    });
    await server.start(0, {
      onHello: async (id) => {
        hellos.push(id);
      },
      onStateReport: async (id, payload) => {
        reports.push({ id, payload });
      },
      onDisconnect: async (id) => {
        disconnects.push(id);
      }
    });

    const port = server.getPort()!;
    const firmware = new TrafficLightFirmware(
      'SEM-02',
      getMineNodeById('N_INT_CENTRAL'),
      '127.0.0.1',
      port,
      { greenDurationMs: 120, yellowDurationMs: 120, redDurationMs: 120, initialColor: 'GREEN' },
      silentLogger,
      { security: secureConfig, heartbeatIntervalMs: 120, reconnectDelayMs: 500 }
    );

    try {
      firmware.start();
      await sleep(300);

      expect(server.isControllerConnected('SEM-02')).toBe(true);
      expect(firmware.isConnected()).toBe(true);
      expect(hellos).toEqual(['SEM-02']);

      // Espera al menos un ciclo automático (STATE_REPORT) y heartbeats sin romper sesión
      await sleep(250);
      expect(reports.some((r) => r.id === 'SEM-02')).toBe(true);

      const cmdResult = await server.sendSetStateCommand(
        'SEM-02',
        'RED',
        'MANUAL',
        'OPERADOR_SEGURO',
        'Despeje de intersección'
      );
      expect(cmdResult.delivered).toBe(true);
      expect(cmdResult.acknowledged).toBe(true);
      expect(cmdResult.currentColor).toBe('RED');
      expect(cmdResult.controlMode).toBe('MANUAL');
      expect(firmware.getCurrentState().color).toBe('RED');

      const modeResult = await server.sendSetModeCommand(
        'SEM-02',
        'AUTO',
        'OPERADOR_SEGURO',
        'Reanudar ciclo automático'
      );
      expect(modeResult.delivered).toBe(true);
      expect(modeResult.acknowledged).toBe(true);
      expect(modeResult.controlMode).toBe('AUTO');
    } finally {
      firmware.stop();
      await sleep(100);
      await server.stop();
    }

    expect(disconnects).toContain('SEM-02');
  });

  it('rechaza controlador sin TLS, sin certificado cliente, con CA falsa o con identidad no controladora', async () => {
    const hellos: string[] = [];
    const server = new TcpTrafficLightServer(silentLogger, { security: secureConfig });
    await server.start(0, {
      onHello: async (id) => {
        hellos.push(id);
      },
      onStateReport: async () => {},
      onDisconnect: async () => {}
    });

    const port = server.getPort()!;
    const ca = fs.readFileSync(secureConfig.caCertPath);

    try {
      // 1) TCP en texto claro intentando HELLO en servidor seguro
      await new Promise<void>((resolve) => {
        const rawSocket = net.createConnection({ host: '127.0.0.1', port }, () => {
          rawSocket.write(
            serializeTcpFrame({
              type: 'HELLO',
              controllerId: 'SEM-02',
              seq: 1,
              timestamp: new Date().toISOString(),
              payload: makeHelloPayload('SEM-02')
            })
          );
        });
        rawSocket.resume();
        rawSocket.once('close', () => resolve());
        rawSocket.once('error', () => resolve());
      });

      // 2) Cliente TLS sin certificado cliente
      await expect(
        new Promise<void>((_resolve, reject) => {
          const client = tls.connect(
            {
              host: '127.0.0.1',
              port,
              ca,
              rejectUnauthorized: true,
              servername: 'traffic-light-manager'
            },
            () => {
              client.write(
                serializeTcpFrame({
                  type: 'HELLO',
                  controllerId: 'SEM-02',
                  seq: 1,
                  timestamp: new Date().toISOString(),
                  payload: makeHelloPayload('SEM-02')
                })
              );
            }
          );
          client.resume();
          client.once('close', () => reject(new Error('Cerrado por falta de certificado')));
          client.once('error', reject);
        })
      ).rejects.toThrow();

      // 3) Cliente TLS con certificado autofirmado ajeno a la CA
      await expect(
        new Promise<void>((_resolve, reject) => {
          const client = tls.connect({
            host: '127.0.0.1',
            port,
            ca,
            cert: untrustedCertPem,
            key: untrustedKeyPem,
            rejectUnauthorized: true,
            servername: 'traffic-light-manager'
          });
          client.resume();
          client.once('close', () => reject(new Error('Cerrado por CA no confiable')));
          client.once('error', reject);
        })
      ).rejects.toThrow();

      // 4) Certificado válido emitido por la CA pero de un vehículo (CAM-01), no de semáforo
      const camClient = await connectRawMtlsClient(port, secureConfig, 'CAM-01');
      const errFrame = await camClient.waitForFrame((f) => f.type === 'ERROR');
      expect((errFrame.payload as { code: string }).code).toBe('UNAUTHORIZED_PEER');
      await camClient.waitForClose();

      expect(hellos).toHaveLength(0);
      expect(server.isControllerConnected('SEM-02')).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('rechaza identidad distinta en HELLO o en tramas posteriores de la misma conexión', async () => {
    const hellos: string[] = [];
    const reports: string[] = [];

    const server = new TcpTrafficLightServer(silentLogger, { security: secureConfig });
    await server.start(0, {
      onHello: async (id) => {
        hellos.push(id);
      },
      onStateReport: async (id) => {
        reports.push(id);
      },
      onDisconnect: async () => {}
    });

    const port = server.getPort()!;

    try {
      // 1) Certificado SEM-01 intentando registrarse como SEM-02
      const spoofHelloClient = await connectRawMtlsClient(port, secureConfig, 'SEM-01');
      spoofHelloClient.send({
        type: 'HELLO',
        controllerId: 'SEM-02',
        seq: 1,
        timestamp: new Date().toISOString(),
        payload: makeHelloPayload('SEM-02')
      });
      const mismatchErr = await spoofHelloClient.waitForFrame((f) => f.type === 'ERROR');
      expect((mismatchErr.payload as { code: string }).code).toBe('IDENTITY_MISMATCH');
      await spoofHelloClient.waitForClose();
      expect(server.isControllerConnected('SEM-02')).toBe(false);

      // 2) Certificado SEM-01 completa HELLO como SEM-01 pero luego envía STATE_REPORT como SEM-02
      const hijackerClient = await connectRawMtlsClient(port, secureConfig, 'SEM-01');
      hijackerClient.send({
        type: 'HELLO',
        controllerId: 'SEM-01',
        seq: 1,
        timestamp: new Date().toISOString(),
        payload: makeHelloPayload('SEM-01')
      });
      await hijackerClient.waitForFrame((f) => f.type === 'WELCOME');

      hijackerClient.send({
        type: 'STATE_REPORT',
        controllerId: 'SEM-02',
        seq: 2,
        timestamp: new Date().toISOString(),
        payload: {
          color: 'RED',
          controlMode: 'MANUAL',
          queuedVehiclesSensor: 4,
          reason: 'Suplantación de SEM-02'
        }
      });
      const frameErr = await hijackerClient.waitForFrame((f) => f.type === 'ERROR');
      expect((frameErr.payload as { code: string }).code).toBe('CONTROLLER_ID_MISMATCH');
      await hijackerClient.waitForClose();

      expect(hellos).toEqual(['SEM-01']);
      expect(reports).toHaveLength(0);
    } finally {
      await server.stop();
    }
  });

  it('rechaza COMMAND_ACK de otro controlador/conexión y comandos malformados o fuera de orden', async () => {
    const server = new TcpTrafficLightServer(silentLogger, {
      security: secureConfig,
      commandTimeoutMs: 2_000
    });
    await server.start(0, {
      onHello: async () => {},
      onStateReport: async () => {},
      onDisconnect: async () => {}
    });

    const port = server.getPort()!;

    try {
      // Conectar SEM-01 y SEM-02 reales vía mTLS
      const sem01 = await connectRawMtlsClient(port, secureConfig, 'SEM-01');
      sem01.send({
        type: 'HELLO',
        controllerId: 'SEM-01',
        seq: 1,
        timestamp: new Date().toISOString(),
        payload: makeHelloPayload('SEM-01')
      });
      await sem01.waitForFrame((f) => f.type === 'WELCOME');

      const sem02 = await connectRawMtlsClient(port, secureConfig, 'SEM-02');
      sem02.send({
        type: 'HELLO',
        controllerId: 'SEM-02',
        seq: 1,
        timestamp: new Date().toISOString(),
        payload: makeHelloPayload('SEM-02')
      });
      await sem02.waitForFrame((f) => f.type === 'WELCOME');

      // Sesión duplicada simultánea para SEM-01 debe rechazarse
      const duplicateSem01 = await connectRawMtlsClient(port, secureConfig, 'SEM-01');
      duplicateSem01.send({
        type: 'HELLO',
        controllerId: 'SEM-01',
        seq: 1,
        timestamp: new Date().toISOString(),
        payload: makeHelloPayload('SEM-01')
      });
      const dupErr = await duplicateSem01.waitForFrame((f) => f.type === 'ERROR');
      expect((dupErr.payload as { code: string }).code).toBe('CONTROLLER_ALREADY_CONNECTED');
      await duplicateSem01.waitForClose();

      // Enviar comando SET_STATE a SEM-02
      const pendingPromise = server.sendSetStateCommand(
        'SEM-02',
        'RED',
        'MANUAL',
        'OPERADOR_CENTRAL',
        'Prueba ACK cruzado'
      );

      const setStateFrame = await sem02.waitForFrame((f) => f.type === 'SET_STATE');
      const commandId = String(setStateFrame.payload.commandId);

      // SEM-01 intenta responder COMMAND_ACK con el commandId de SEM-02 -> rechazado y cerrado
      sem01.send({
        type: 'COMMAND_ACK',
        controllerId: 'SEM-01',
        seq: 2,
        timestamp: new Date().toISOString(),
        payload: {
          commandId,
          accepted: true,
          currentColor: 'GREEN',
          controlMode: 'AUTO',
          message: 'ACK falsificado por SEM-01'
        }
      });
      const ackErr = await sem01.waitForFrame((f) => f.type === 'ERROR');
      expect((ackErr.payload as { code: string }).code).toBe('UNAUTHORIZED_COMMAND_ACK');
      await sem01.waitForClose();

      // Ahora SEM-02 legítimo responde su propio COMMAND_ACK -> comando resuelve correctamente
      sem02.send({
        type: 'COMMAND_ACK',
        controllerId: 'SEM-02',
        seq: 2,
        timestamp: new Date().toISOString(),
        payload: {
          commandId,
          accepted: true,
          currentColor: 'RED',
          controlMode: 'MANUAL',
          message: 'ACK auténtico de SEM-02'
        }
      });
      const result = await pendingPromise;
      expect(result.acknowledged).toBe(true);
      expect(result.currentColor).toBe('RED');
      expect(result.message).toBe('ACK auténtico de SEM-02');

      // Verificar rechazo de trama antes de HELLO y repetición de secuencia
      const preAuthClient = await connectRawMtlsClient(port, secureConfig, 'SEM-03');
      preAuthClient.send({
        type: 'STATE_REPORT',
        controllerId: 'SEM-03',
        seq: 1,
        timestamp: new Date().toISOString(),
        payload: {
          color: 'RED',
          controlMode: 'AUTO',
          queuedVehiclesSensor: 1,
          reason: 'Sin HELLO'
        }
      });
      const preAuthErr = await preAuthClient.waitForFrame((f) => f.type === 'ERROR');
      expect((preAuthErr.payload as { code: string }).code).toBe('HANDSHAKE_REQUIRED');
      await preAuthClient.waitForClose();

      const replayClient = await connectRawMtlsClient(port, secureConfig, 'SEM-03');
      replayClient.send({
        type: 'HELLO',
        controllerId: 'SEM-03',
        seq: 5,
        timestamp: new Date().toISOString(),
        payload: makeHelloPayload('SEM-03')
      });
      await replayClient.waitForFrame((f) => f.type === 'WELCOME');
      replayClient.send({
        type: 'HEARTBEAT',
        controllerId: 'SEM-03',
        seq: 5,
        timestamp: new Date().toISOString(),
        payload: {}
      });
      const seqErr = await replayClient.waitForFrame((f) => f.type === 'ERROR');
      expect((seqErr.payload as { code: string }).code).toBe('INVALID_SEQUENCE');
      await replayClient.waitForClose();

      sem02.close();
    } finally {
      await server.stop();
    }
  });

  it('el firmware rechaza servidor TLS con identidad distinta a traffic-light-manager y comandos manipulados', async () => {
    const camMaterials = readIdentityMaterials(secureConfig, 'CAM-01');
    let serverReceivedData = false;

    const rogueServer = tls.createServer(
      {
        ca: camMaterials.ca,
        cert: camMaterials.cert,
        key: camMaterials.key,
        requestCert: true,
        rejectUnauthorized: true
      },
      (socket) => {
        socket.on('data', () => {
          serverReceivedData = true;
        });
      }
    );

    await new Promise<void>((resolve) => rogueServer.listen(0, '127.0.0.1', resolve));
    const rogueAddr = rogueServer.address();
    if (!rogueAddr || typeof rogueAddr === 'string') {
      throw new Error('Puerto TLS no disponible');
    }

    const firmware = new TrafficLightFirmware(
      'SEM-02',
      getMineNodeById('N_INT_CENTRAL'),
      '127.0.0.1',
      rogueAddr.port,
      { greenDurationMs: 10_000, yellowDurationMs: 2_000, redDurationMs: 10_000, initialColor: 'GREEN' },
      silentLogger,
      { security: secureConfig, reconnectDelayMs: 5_000 }
    );

    try {
      firmware.start();
      await sleep(350);
      expect(firmware.isConnected()).toBe(false);
      expect(serverReceivedData).toBe(false);
    } finally {
      firmware.stop();
      await new Promise<void>((resolve) => rogueServer.close(() => resolve()));
    }

    // Probar también que el firmware rechaza comandos inválidos o dirigidos a otro controllerId
    const mgrMaterials = readIdentityMaterials(secureConfig, 'traffic-light-manager');
    const receivedFromFirmware: TcpFrame[] = [];
    const customServer = tls.createServer(
      {
        ca: mgrMaterials.ca,
        cert: mgrMaterials.cert,
        key: mgrMaterials.key,
        requestCert: true,
        rejectUnauthorized: true
      },
      (socket) => {
        const decoder = new TcpFrameDecoder();
        socket.on('data', (chunk) => {
          const frames = decoder.push(chunk);
          receivedFromFirmware.push(...frames);
          if (frames.some((f) => f.type === 'HELLO')) {
            socket.write(
              serializeTcpFrame({
                type: 'WELCOME',
                controllerId: 'SEM-02',
                seq: 1,
                timestamp: new Date().toISOString(),
                payload: { accepted: true, server: 'test' }
              })
            );
            // Enviar SET_STATE con color inválido
            socket.write(
              serializeTcpFrame({
                type: 'SET_STATE',
                controllerId: 'SEM-02',
                seq: 2,
                timestamp: new Date().toISOString(),
                payload: {
                  commandId: 'bad-cmd-1',
                  targetColor: 'BLUE',
                  controlMode: 'MANUAL',
                  requestedBy: 'ATTACKER',
                  reason: 'Inyección de color inválido'
                }
              })
            );
            // Enviar SET_STATE dirigido a otro controllerId
            socket.write(
              serializeTcpFrame({
                type: 'SET_STATE',
                controllerId: 'SEM-03',
                seq: 3,
                timestamp: new Date().toISOString(),
                payload: {
                  commandId: 'wrong-target-1',
                  targetColor: 'RED',
                  controlMode: 'MANUAL',
                  requestedBy: 'ATTACKER',
                  reason: 'Controlador distinto'
                }
              })
            );
          }
        });
      }
    );

    await new Promise<void>((resolve) => customServer.listen(0, '127.0.0.1', resolve));
    const customAddr = customServer.address();
    if (!customAddr || typeof customAddr === 'string') {
      throw new Error('Puerto TLS no disponible');
    }

    const fw2 = new TrafficLightFirmware(
      'SEM-02',
      getMineNodeById('N_INT_CENTRAL'),
      '127.0.0.1',
      customAddr.port,
      { greenDurationMs: 10_000, yellowDurationMs: 2_000, redDurationMs: 10_000, initialColor: 'GREEN' },
      silentLogger,
      { security: secureConfig, reconnectDelayMs: 5_000 }
    );

    try {
      fw2.start();
      await sleep(350);
      expect(fw2.getCurrentState().color).toBe('GREEN');
      const rejectedAck = receivedFromFirmware.find(
        (f) => f.type === 'COMMAND_ACK' && f.payload.commandId === 'bad-cmd-1'
      );
      expect(rejectedAck).toBeDefined();
      expect(rejectedAck?.payload.accepted).toBe(false);
    } finally {
      fw2.stop();
      await new Promise<void>((resolve) => customServer.close(() => resolve()));
    }
  });

  it('falla de forma cerrada si faltan materiales de seguridad en modo secure', async () => {
    const missingConfig = loadSecurityConfig({
      MVTS_SECURITY_MODE: 'secure',
      MVTS_SECURITY_DIR: path.join(tempRoot, 'nonexistent-certs')
    });

    const server = new TcpTrafficLightServer(silentLogger, { security: missingConfig });
    await expect(
      server.start(0, {
        onHello: async () => {},
        onStateReport: async () => {},
        onDisconnect: async () => {}
      })
    ).rejects.toThrow();

    const firmware = new TrafficLightFirmware(
      'SEM-02',
      getMineNodeById('N_INT_CENTRAL'),
      '127.0.0.1',
      4000,
      { greenDurationMs: 10_000, yellowDurationMs: 2_000, redDurationMs: 10_000, initialColor: 'GREEN' },
      silentLogger,
      { security: missingConfig }
    );
    expect(() => firmware.start()).toThrow();
  });
});
