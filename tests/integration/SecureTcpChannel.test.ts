import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TcpTrafficLightServer } from '../../src/services/traffic-light-manager/infrastructure/TcpTrafficLightServer';
import { getMineNodeById } from '../../src/shared/domain/value-objects/MineTopology';
import { ConsoleLogger } from '../../src/shared/infrastructure/logging/ConsoleLogger';
import { serializeTcpFrame } from '../../src/shared/protocols/TcpProtocol';
import { loadSecurityConfig, readIdentityMaterials } from '../../src/shared/security/SecurityConfig';
import { TrafficLightFirmware } from '../../src/simulators/traffic-light-controller/TrafficLightFirmware';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mvts-secure-tcp-'));
const security = loadSecurityConfig({ MVTS_SECURITY_MODE: 'secure', MVTS_SECURITY_DIR: path.join(root, 'certs') });
const port = 44599;
const logger = new ConsoleLogger('Test-TCP-TLS');
const hello = (id: string) => serializeTcpFrame({
  type: 'HELLO' as const, controllerId: id, seq: 1, timestamp: new Date().toISOString(),
  payload: { name: 'Semáforo', zone: 'Intersección Central', nodeId: 'N_INT_CENTRAL',
    firmwareVersion: 'test', color: 'GREEN', controlMode: 'AUTO' }
});

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timeout esperando controlador');
}

describe('TCP protegido para controladores de campo', () => {
  let server: TcpTrafficLightServer;
  let firmware: TrafficLightFirmware;
  const registered: string[] = [];
  const reports: string[] = [];

  beforeAll(async () => {
    const result = spawnSync(process.execPath, [
      path.resolve(__dirname, '../../scripts/setup-security.cjs'), `--dir=${security.materialsDir}`
    ], { encoding: 'utf8', timeout: 60_000 });
    if (result.status !== 0) throw new Error(result.stderr || result.stdout);
    server = new TcpTrafficLightServer(logger, security);
    await server.start(port, {
      onHello: async (id) => { registered.push(id); },
      onStateReport: async (id) => { reports.push(id); },
      onDisconnect: async () => {}
    });
  }, 65_000);

  afterAll(async () => {
    firmware?.stop();
    await server?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('exige mTLS y rechaza certificado sin identidad de semáforo', async () => {
    const withoutCertificate = await new Promise<boolean>((resolve) => {
      const socket = tls.connect({ host: '127.0.0.1', port,
        ca: fs.readFileSync(security.caCertPath), rejectUnauthorized: true });
      socket.once('error', () => resolve(true));
      socket.once('secureConnect', () => { socket.end(); });
      socket.once('close', () => resolve(true));
    });
    expect(withoutCertificate).toBe(true);
    const truck = readIdentityMaterials(security, 'CAM-01');
    const deniedTruck = await new Promise<boolean>((resolve) => {
      const socket = tls.connect({ host: '127.0.0.1', port, ca: truck.ca, key: truck.key, cert: truck.cert });
      socket.once('error', () => resolve(true));
      socket.once('close', () => resolve(true));
    });
    expect(deniedTruck).toBe(true);
    expect(registered).toHaveLength(0);
    const plain = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write(hello('SEM-01')));
      socket.once('error', () => resolve(true));
      socket.once('close', () => resolve(true));
    });
    expect(plain).toBe(true);
    expect(registered).toHaveLength(0);
  });

  it('vincula la identidad certificada con el HELLO e impide suplantar otro controlador', async () => {
    const materials = readIdentityMaterials(security, 'SEM-01');
    await new Promise<void>((resolve, reject) => {
      const socket = tls.connect({ host: '127.0.0.1', port,
        ca: materials.ca, key: materials.key, cert: materials.cert });
      socket.once('secureConnect', () => socket.write(hello('SEM-02')));
      socket.once('close', resolve);
      socket.once('error', reject);
    });
    expect(registered).toHaveLength(0);
  });

  it('entrega órdenes al firmware autenticado y solo acepta su ACK', async () => {
    firmware = new TrafficLightFirmware(
      'SEM-02', getMineNodeById('N_INT_CENTRAL'), '127.0.0.1', port,
      { greenDurationMs: 60_000, yellowDurationMs: 10_000, redDurationMs: 60_000, initialColor: 'GREEN' },
      logger, security
    );
    firmware.start();
    await waitFor(() => server.isControllerConnected('SEM-02'));
    expect(registered).toContain('SEM-02');
    const changed = await server.sendSetStateCommand('SEM-02', 'RED', 'MANUAL', 'operador', 'Congestión');
    expect(changed.acknowledged).toBe(true);
    expect(changed.currentColor).toBe('RED');
    const mode = await server.sendSetModeCommand('SEM-02', 'AUTO', 'operador', 'Restablecer');
    expect(mode.acknowledged).toBe(true);
    expect(mode.controlMode).toBe('AUTO');
    expect(reports).toHaveLength(0);
  });
});
