import { describe, expect, it } from 'vitest';
import { checkLogin, loadWebCredentials, WebAuthenticator } from '../../src/shared/security/WebAuth';

const key = Buffer.alloc(32, 7);

describe('WebAuthenticator', () => {
  it('emite y valida tokens con rol y sujeto', () => {
    const auth = new WebAuthenticator(key);
    const { token } = auth.issueToken('operator', 'operador');
    expect(auth.verifyToken(token)).toMatchObject({ role: 'operator', subject: 'operador' });
  });

  it('rechaza tokens alterados, de otra llave, mal formados o caducados', () => {
    let now = 1_000_000;
    const auth = new WebAuthenticator(key, 60, () => now);
    const { token } = auth.issueToken('manager', 'gerencia');
    const [body, signature] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ r: 'operator', s: 'gerencia', e: 9_999_999_999 })).toString('base64url');
    expect(auth.verifyToken(`${forged}.${signature}`)).toBeNull(); // elevación de rol
    expect(auth.verifyToken(`${body}.${signature}x`)).toBeNull();
    expect(auth.verifyToken('basura')).toBeNull();
    expect(auth.verifyToken(undefined)).toBeNull();
    expect(new WebAuthenticator(Buffer.alloc(32, 9)).verifyToken(token)).toBeNull();
    now += 61_000;
    expect(auth.verifyToken(token)).toBeNull();
  });

  it('exige una llave de al menos 32 bytes', () => {
    expect(() => new WebAuthenticator(Buffer.alloc(8))).toThrow();
  });
});

describe('credenciales web', () => {
  const env = { MVTS_OPERATOR_PASSWORD: 'operador-clave-1', MVTS_MANAGER_PASSWORD: 'gerencia-clave-2' };

  it('fallan cerradas si faltan, son cortas o iguales', () => {
    expect(() => loadWebCredentials({})).toThrow(/MVTS_OPERATOR_PASSWORD/);
    expect(() => loadWebCredentials({ ...env, MVTS_MANAGER_PASSWORD: 'corta' })).toThrow(/MVTS_MANAGER_PASSWORD/);
    expect(() => loadWebCredentials({ ...env, MVTS_MANAGER_PASSWORD: env.MVTS_OPERATOR_PASSWORD })).toThrow();
  });

  it('verifican usuario y contraseña por rol', () => {
    const credentials = loadWebCredentials(env);
    expect(checkLogin(credentials, 'operator', 'operador', env.MVTS_OPERATOR_PASSWORD)).toBe(true);
    expect(checkLogin(credentials, 'operator', 'operador', env.MVTS_MANAGER_PASSWORD)).toBe(false);
    expect(checkLogin(credentials, 'manager', 'operador', env.MVTS_MANAGER_PASSWORD)).toBe(false);
    expect(checkLogin(credentials, 'manager', 'gerencia', 42)).toBe(false);
  });
});
