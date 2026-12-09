import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertSecurityPreflight,
  identityPaths,
  loadSecurityConfig,
  readIdentityMaterials
} from '../../src/shared/security/SecurityConfig';
import { getVerifiedPeerIdentity } from '../../src/shared/security/TlsPeerIdentity';

const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'mvts-security-test-'));
const materialsDir = path.join(temporaryDirectory, 'certs');
const config = loadSecurityConfig({
  MVTS_SECURITY_MODE: 'secure',
  MVTS_SECURITY_DIR: materialsDir
});

describe('Materiales de seguridad de la prueba de concepto', () => {
  beforeAll(() => {
    const result = spawnSync(
      process.execPath,
      [path.resolve(__dirname, '../../scripts/setup-security.cjs'), `--dir=${materialsDir}`],
      { encoding: 'utf8', timeout: 60_000 }
    );
    if (result.status !== 0) throw new Error(result.stderr || result.stdout || 'Falló setup-security');
  }, 65_000);

  afterAll(() => {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it('comprueba los certificados de todas las identidades y detecta material faltante', () => {
    expect(() => assertSecurityPreflight(config)).not.toThrow();
    const paths = identityPaths(config, 'CAM-01');
    const cert = fs.readFileSync(paths.certPath);
    fs.unlinkSync(paths.certPath);
    expect(() => assertSecurityPreflight(config)).toThrow('Faltan');
    fs.writeFileSync(paths.certPath, cert);
  });

  it('impide usar como propia la identidad del certificado de otro dispositivo', () => {
    const wrongCert = identityPaths(config, 'CAM-02').certPath;
    const cam01 = identityPaths(config, 'CAM-01').certPath;
    const original = fs.readFileSync(cam01);
    try {
      fs.copyFileSync(wrongCert, cam01);
      expect(() => readIdentityMaterials(config, 'CAM-01')).toThrow('no coincide');
    } finally {
      fs.writeFileSync(cam01, original);
    }
  });

  it('rechaza una llave privada que no corresponde a la identidad declarada', () => {
    const cam01 = identityPaths(config, 'CAM-01').keyPath;
    const original = fs.readFileSync(cam01);
    try {
      fs.copyFileSync(identityPaths(config, 'CAM-02').keyPath, cam01);
      expect(() => readIdentityMaterials(config, 'CAM-01')).toThrow('no corresponde');
    } finally {
      fs.writeFileSync(cam01, original);
    }
  });

  it('establece TLS mutuo real con CA local y certificado de cliente', async () => {
    const broker = readIdentityMaterials(config, 'mqtt-broker');
    const vehicle = readIdentityMaterials(config, 'CAM-01');
    const server = tls.createServer({
      ca: broker.ca,
      cert: broker.cert,
      key: broker.key,
      requestCert: true,
      rejectUnauthorized: true
    });
    try {
      const serverIdentity = new Promise<string>((resolve, reject) => {
        server.once('secureConnection', (socket) => {
          const name = getVerifiedPeerIdentity(socket);
          socket.end();
          resolve(name);
        });
        server.once('error', reject);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Puerto TLS no disponible');
      await new Promise<void>((resolve, reject) => {
        const client = tls.connect({
          port: address.port, host: '127.0.0.1', ca: vehicle.ca,
          cert: vehicle.cert, key: vehicle.key, rejectUnauthorized: true
        }, () => {
          expect(client.authorized).toBe(true);
          client.end();
          resolve();
        });
        client.once('error', reject);
      });
      expect(await serverIdentity).toBe('CAM-01');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
