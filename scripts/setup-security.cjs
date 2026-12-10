/* Genera una CA y certificados SOLO para pruebas/demostración local. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const directoryArg = process.argv.find((arg) => arg.startsWith('--dir='));
const target = path.resolve(directoryArg ? directoryArg.slice('--dir='.length) : path.join(repoRoot, 'certs'));
const openssl = process.env.OPENSSL_BIN ||
  (process.platform === 'win32' && fs.existsSync('C:\\Program Files\\Git\\usr\\bin\\openssl.exe')
    ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'
    : 'openssl');
const identities = [
  'mqtt-broker', 'vehicle-manager', 'traffic-light-manager', 'congestion-engine',
  'report-generator', 'CAM-01', 'CAM-02', 'CAM-03', 'CAM-04', 'CAM-05',
  'CAM-06', 'SEM-01', 'SEM-02', 'SEM-03', 'SEM-04', 'SEM-05',
  'web-operator', 'web-manager'
];
const dnsNames = (process.env.MVTS_CERT_DNS || '').split(',').map((name) => name.trim()).filter(Boolean);
const ipAddresses = (process.env.MVTS_CERT_IPS || '').split(',').map((ip) => ip.trim()).filter(Boolean);
if (dnsNames.some((name) => !/^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(name)) ||
    ipAddresses.some((ip) => net.isIP(ip) === 0)) {
  console.error('MVTS_CERT_DNS o MVTS_CERT_IPS contienen nombres/direcciones inválidos');
  process.exit(1);
}

if (fs.existsSync(target)) {
  console.error(`No se sobrescribieron certificados existentes: ${target}`);
  process.exit(1);
}

function run(args, cwd) {
  const result = spawnSync(openssl, args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error(`OpenSSL falló (${args[0]}): ${result.error?.message ?? result.stderr}`);
  }
}

fs.mkdirSync(path.dirname(target), { recursive: true });
const staging = fs.mkdtempSync(path.join(path.dirname(target), '.mvts-cert-'));

try {
  run([
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '30',
    '-subj', '/CN=MVTS Development CA', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-keyout', 'ca.key', '-out', 'ca.crt'
  ], staging);

  for (const identity of identities) {
    const extFile = path.join(staging, 'identity.ext');
    fs.writeFileSync(extFile, [
      'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth,clientAuth',
      `subjectAltName=DNS:${identity},DNS:localhost,IP:127.0.0.1` +
        dnsNames.map((name) => `,DNS:${name}`).join('') +
        ipAddresses.map((ip) => `,IP:${ip}`).join('')
    ].join('\n'));
    run([
      'req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256',
      '-subj', `/CN=${identity}`,
      '-keyout', `${identity}.key`, '-out', `${identity}.csr`
    ], staging);
    run([
      'x509', '-req', '-in', `${identity}.csr`,
      '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
      '-days', '30', '-sha256', '-extfile', 'identity.ext',
      '-out', `${identity}.crt`
    ], staging);
    fs.unlinkSync(path.join(staging, `${identity}.csr`));
    fs.unlinkSync(extFile);
    fs.chmodSync(path.join(staging, `${identity}.key`), 0o600);
  }
  fs.writeFileSync(path.join(staging, 'web-session.key'), crypto.randomBytes(32), { mode: 0o600 });
  fs.chmodSync(path.join(staging, 'ca.key'), 0o600);
  fs.renameSync(staging, target);
  console.log(`Certificados de demostración generados en: ${target}`);
  console.log('La CA, sus llaves privadas y las credenciales no deben subirse a Git.');
} catch (error) {
  fs.rmSync(staging, { recursive: true, force: true });
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
