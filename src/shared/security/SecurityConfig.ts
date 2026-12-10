import fs from 'node:fs';
import path from 'node:path';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import {
  CONTROLLER_IDENTITIES,
  MvtsIdentity,
  SERVICE_IDENTITIES,
  VEHICLE_IDENTITIES,
  WEB_SERVER_IDENTITIES,
  WebServerIdentity
} from './SecurityPolicy';

export interface MvtsSecurityConfig {
  readonly mode: 'demo' | 'secure';
  readonly materialsDir: string;
  readonly caCertPath: string;
  readonly webSessionKeyPath: string;
}

export interface IdentityMaterials {
  readonly ca: Buffer;
  readonly cert: Buffer;
  readonly key: Buffer;
}

export function loadSecurityConfig(env: NodeJS.ProcessEnv = process.env): MvtsSecurityConfig {
  const mode = env.MVTS_SECURITY_MODE ?? 'demo';
  if (mode !== 'demo' && mode !== 'secure') {
    throw new Error('MVTS_SECURITY_MODE debe ser "demo" o "secure"');
  }
  const materialsDir = path.resolve(
    env.MVTS_SECURITY_DIR ?? path.resolve(__dirname, '../../../certs')
  );
  return {
    mode,
    materialsDir,
    caCertPath: path.join(materialsDir, 'ca.crt'),
    webSessionKeyPath: path.join(materialsDir, 'web-session.key')
  };
}

export function identityPaths(config: MvtsSecurityConfig, identity: MvtsIdentity | WebServerIdentity): {
  readonly certPath: string;
  readonly keyPath: string;
} {
  return {
    certPath: path.join(config.materialsDir, `${identity}.crt`),
    keyPath: path.join(config.materialsDir, `${identity}.key`)
  };
}

export function readIdentityMaterials(config: MvtsSecurityConfig, identity: MvtsIdentity | WebServerIdentity): IdentityMaterials {
  const { certPath, keyPath } = identityPaths(config, identity);
  const ca = fs.readFileSync(config.caCertPath);
  const cert = fs.readFileSync(certPath);
  const key = fs.readFileSync(keyPath);
  const certificate = new X509Certificate(cert);
  const authority = new X509Certificate(ca);
  if (!certificate.checkIssued(authority) || !certificate.verify(authority.publicKey)) {
    throw new Error(`Certificado no emitido por la CA local: ${identity}`);
  }
  if (!certificate.subject.split('\n').includes(`CN=${identity}`)) {
    throw new Error(`La identidad del certificado no coincide: ${identity}`);
  }
  if (!certificate.checkPrivateKey(createPrivateKey(key))) {
    throw new Error(`La llave privada no corresponde al certificado: ${identity}`);
  }
  if (
    Date.now() < Date.parse(certificate.validFrom) || Date.now() > Date.parse(certificate.validTo) ||
    Date.now() < Date.parse(authority.validFrom) || Date.now() > Date.parse(authority.validTo)
  ) {
    throw new Error(`Certificado caducado o aún no válido: ${identity}`);
  }
  return { ca, cert, key };
}

export function assertSecurityPreflight(config: MvtsSecurityConfig): void {
  if (config.mode !== 'secure') return;
  const missing = [
    config.caCertPath,
    config.webSessionKeyPath,
    ...[...SERVICE_IDENTITIES, ...VEHICLE_IDENTITIES, ...CONTROLLER_IDENTITIES, ...WEB_SERVER_IDENTITIES]
      .flatMap((identity) => {
        const { certPath, keyPath } = identityPaths(config, identity);
        return [certPath, keyPath];
      })
  ].filter((file) => !fs.existsSync(file));
  if (missing.length) {
    throw new Error(
      `Faltan ${missing.length} archivos de seguridad en ${config.materialsDir}. ` +
      'Ejecuta "npm run security:setup" antes de iniciar.'
    );
  }
  if (fs.readFileSync(config.webSessionKeyPath).length < 32) {
    throw new Error('La llave de sesiones web debe tener al menos 32 bytes');
  }
  for (const identity of [...SERVICE_IDENTITIES, ...VEHICLE_IDENTITIES, ...CONTROLLER_IDENTITIES, ...WEB_SERVER_IDENTITIES]) {
    readIdentityMaterials(config, identity);
  }
}
