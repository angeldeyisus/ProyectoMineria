import path from 'node:path';
import express, { Request } from 'express';
import { loadServiceConfig, MvtsServiceConfig } from '../../shared/config/ServiceConfig';
import { ConsoleLogger } from '../../shared/infrastructure/logging/ConsoleLogger';
import { checkLogin, WebCredentials } from '../../shared/security/WebAuth';
import { WebServerIdentity, WebRole } from '../../shared/security/SecurityPolicy';
import { WebSecurity } from '../../shared/security/WebSecurity';

export interface RunningWebServer {
  stop(): Promise<void>;
}

export interface StaticWebAppOptions {
  readonly name: string;
  readonly description: string;
  readonly identity: WebServerIdentity;
  /** Rol que este sitio puede otorgar: el sitio de operador nunca emite tokens de gerencia y viceversa. */
  readonly role: WebRole;
  readonly staticDir: string;
  readonly port: number;
  readonly config: MvtsServiceConfig;
  /** Construye la configuración del navegador a partir del host con el que se accedió a esta página. */
  readonly buildClientConfig: (ctx: ClientConfigContext) => Record<string, unknown>;
}

export interface ClientConfigContext {
  readonly host: string;
  readonly http: (port: number) => string;
  readonly ws: (port: number, pathname: string) => string;
  readonly config: MvtsServiceConfig;
  readonly secure: boolean;
}

const HOST_PATTERN = /^[A-Za-z0-9.-]+$|^\[[0-9A-Fa-f:]+\]$/;
const sharedWebDir = path.resolve(__dirname, '../../../web/shared');

/** Nombre de host con el que el navegador llegó aquí; evita `localhost` fijo en demos remotas. */
export function requestHost(req: Request): string {
  const raw = (req.headers.host ?? '').replace(/:\d+$/, '');
  return HOST_PATTERN.test(raw) ? raw : 'localhost';
}

export function loadWebAppContext(): { config: MvtsServiceConfig; web: WebSecurity } {
  const config = loadServiceConfig();
  return { config, web: new WebSecurity(config) };
}

export async function startStaticWebApp(options: StaticWebAppOptions, web: WebSecurity): Promise<RunningWebServer> {
  const logger = new ConsoleLogger(options.name);
  let credentials: WebCredentials | null = null;
  if (web.secure) credentials = web.loadCredentials(); // fallo cerrado si no hay contraseñas

  const app = express();
  app.disable('x-powered-by');

  const connectScheme = web.secure ? 'https: wss:' : 'http: ws:';
  // Solo la vista cartográfica consume teselas remotas; Leaflet se sirve localmente.
  const tileSource = options.role === 'operator' ? ' https://tile.openstreetmap.org' : '';
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    // OpenStreetMap requiere conocer el origen de las solicitudes de teselas.
    res.setHeader('Referrer-Policy', options.role === 'operator' ? 'strict-origin-when-cross-origin' : 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; ` +
      `img-src 'self' data:${tileSource}; connect-src 'self' ${connectScheme}; frame-ancestors 'none'; base-uri 'none'`
    );
    next();
  });

  app.get('/config.js', (req, res) => {
    const host = requestHost(req);
    const clientConfig = {
      ...options.buildClientConfig({
        host,
        config: options.config,
        secure: web.secure,
        http: (port) => `${web.scheme}://${host}:${port}`,
        ws: (port, pathname) => `${web.wsScheme}://${host}:${port}${pathname}`
      }),
      authRequired: web.secure,
      role: options.role
    };
    res.type('application/javascript').setHeader('Cache-Control', 'no-store');
    res.send(`window.MVTS_CONFIG = ${JSON.stringify(clientConfig)};`);
  });

  // Inicio de sesión: emite únicamente el rol de este sitio.
  const attempts = new Map<string, { count: number; resetAt: number }>();
  app.post('/auth/login', express.json({ limit: '2kb' }), (req, res) => {
    if (!web.secure || !credentials) {
      res.status(404).json({ error: 'Autenticación deshabilitada en modo demostración' });
      return;
    }
    const origin = req.headers.origin;
    if (origin && !web.isOriginAllowed(origin)) {
      res.status(403).json({ error: 'Origen no permitido' });
      return;
    }
    const key = req.socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    const slot = attempts.get(key);
    if (!slot || slot.resetAt <= now) {
      attempts.set(key, { count: 1, resetAt: now + 60_000 });
    } else if (++slot.count > 10) {
      res.setHeader('Retry-After', Math.ceil((slot.resetAt - now) / 1000));
      res.status(429).json({ error: 'Demasiados intentos; espera un minuto' });
      return;
    }
    const body = (req.body ?? {}) as { username?: unknown; password?: unknown };
    if (!checkLogin(credentials, options.role, body.username, body.password)) {
      logger.warn('Inicio de sesión rechazado', { remote: key, role: options.role });
      res.status(401).json({ error: 'Credenciales inválidas' });
      return;
    }
    const subject = credentials[options.role].user;
    const { token, expiresAt } = web.tokens.issueToken(options.role, subject);
    logger.info('Inicio de sesión aceptado', { role: options.role, subject });
    res.json({ token, role: options.role, subject, expiresAt });
  });

  app.use('/shared', express.static(sharedWebDir));
  if (options.role === 'operator') {
    app.use('/vendor/leaflet', express.static(path.resolve(__dirname, '../../../node_modules/leaflet/dist')));
  }
  app.use(express.static(options.staticDir));

  const server = web.createServer(app, options.identity);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '0.0.0.0', () => {
      logger.info(`${options.description} disponible en ${web.scheme}://<este-equipo>:${options.port}`);
      resolve();
    });
  });

  return {
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
