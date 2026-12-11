import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import cors from 'cors';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { MvtsServiceConfig } from '../config/ServiceConfig';
import { loadWebCredentials, WebAuthenticator, WebCredentials, WebPrincipal } from './WebAuth';
import { readIdentityMaterials } from './SecurityConfig';
import { mayUseWebFeature, MvtsIdentity, WebServerIdentity } from './SecurityPolicy';

export type WebFeature = 'view-map' | 'control-lights' | 'view-reports';
export const WS_SUBPROTOCOL = 'mvts.v1';
const WS_TOKEN_PREFIX = 'bearer.';

export type UpgradeDecision =
  | { readonly ok: true; readonly principal: WebPrincipal | null }
  | { readonly ok: false; readonly status: 401 | 403; readonly reason: string };

/**
 * Política web del canal REST/WebSocket/HTTP estático.
 *  - demo:   HTTP/WS en claro y sin autenticación (compatibilidad con el arranque simple).
 *  - secure: HTTPS/WSS con certificado de la CA local, token firmado con rol,
 *            allowlist de orígenes y autorización por función (operador/gerencia).
 */
export class WebSecurity {
  public readonly secure: boolean;
  public readonly allowedOrigins: ReadonlySet<string>;
  private readonly authenticator: WebAuthenticator | null;

  constructor(
    private readonly config: MvtsServiceConfig,
    env: NodeJS.ProcessEnv = process.env
  ) {
    this.secure = config.security?.mode === 'secure';
    this.allowedOrigins = WebSecurity.computeAllowedOrigins(config, this.secure, env);
    if (this.secure) {
      const keyPath = config.security!.webSessionKeyPath;
      this.authenticator = new WebAuthenticator(fs.readFileSync(keyPath));
    } else {
      this.authenticator = null;
    }
  }

  /** Carga las credenciales de inicio de sesión (solo los servidores web las necesitan). */
  public loadCredentials(env: NodeJS.ProcessEnv = process.env): WebCredentials {
    return loadWebCredentials(env);
  }

  public get scheme(): 'http' | 'https' {
    return this.secure ? 'https' : 'http';
  }

  public get wsScheme(): 'ws' | 'wss' {
    return this.secure ? 'wss' : 'ws';
  }

  public get tokens(): WebAuthenticator {
    if (!this.authenticator) throw new Error('Autenticación web disponible solo en modo seguro');
    return this.authenticator;
  }

  /** HTTPS con la identidad indicada en modo seguro; HTTP en modo demostración. */
  public createServer(app: http.RequestListener, identity: MvtsIdentity | WebServerIdentity): http.Server {
    if (!this.secure) return http.createServer(app);
    const { cert, key } = readIdentityMaterials(this.config.security!, identity);
    return https.createServer({ cert, key, minVersion: 'TLSv1.2' }, app);
  }

  public isOriginAllowed(origin: string | undefined): boolean {
    if (!this.secure) return true;
    return !!origin && this.allowedOrigins.has(origin);
  }

  /** CORS: permisivo solo en demo; en modo seguro, allowlist y solo los métodos necesarios. */
  public corsMiddleware(): RequestHandler {
    if (!this.secure) return cors();
    return cors({
      origin: (origin, callback) => {
        // Sin cabecera Origin (curl, otros servicios): no es un navegador; la autenticación decide.
        callback(null, !origin || this.allowedOrigins.has(origin));
      },
      methods: ['GET', 'PUT', 'PATCH', 'OPTIONS'],
      allowedHeaders: ['Authorization', 'Content-Type'],
      maxAge: 600
    });
  }

  /** Autoriza cada petición REST según el rol del token. */
  public requireFeature(feature: WebFeature | ((req: Request) => WebFeature)): RequestHandler {
    return (req: Request, res: Response, next: NextFunction): void => {
      if (!this.secure) {
        next();
        return;
      }
      if (req.method === 'OPTIONS') {
        next();
        return;
      }
      const needed = typeof feature === 'function' ? feature(req) : feature;
      const origin = req.headers.origin;
      if (origin && !this.allowedOrigins.has(origin)) {
        res.status(403).json({ error: 'Origen no permitido' });
        return;
      }
      const header = req.headers.authorization ?? '';
      const principal = header.startsWith('Bearer ')
        ? this.tokens.verifyToken(header.slice('Bearer '.length).trim())
        : null;
      if (!principal) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="mvts"');
        res.status(401).json({ error: 'Autenticación requerida' });
        return;
      }
      if (!mayUseWebFeature(principal.role, needed)) {
        res.status(403).json({ error: `El rol ${principal.role} no puede usar ${needed}` });
        return;
      }
      res.locals.principal = principal;
      // La trazabilidad no puede declararla el cliente: se toma del token.
      if (req.body && typeof req.body === 'object' && 'requestedBy' in req.body) {
        (req.body as Record<string, unknown>).requestedBy = principal.subject;
      }
      next();
    };
  }

  /**
   * Valida el upgrade WebSocket: origen permitido y token (subprotocolo
   * `mvts.v1, bearer.<token>`; no se usa query string para no dejarlo en logs).
   */
  public authenticateUpgrade(req: http.IncomingMessage, feature: WebFeature): UpgradeDecision {
    if (!this.secure) return { ok: true, principal: null };
    const origin = req.headers.origin;
    if (origin && !this.allowedOrigins.has(origin)) {
      return { ok: false, status: 403, reason: 'Origen no permitido' };
    }
    const offered = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',').map((item) => item.trim());
    const raw = offered.find((item) => item.startsWith(WS_TOKEN_PREFIX));
    const principal = raw ? this.tokens.verifyToken(raw.slice(WS_TOKEN_PREFIX.length)) : null;
    if (!principal) return { ok: false, status: 401, reason: 'Autenticación requerida' };
    if (!mayUseWebFeature(principal.role, feature)) {
      return { ok: false, status: 403, reason: 'Rol sin permiso' };
    }
    return { ok: true, principal };
  }

  private static computeAllowedOrigins(
    config: MvtsServiceConfig,
    secure: boolean,
    env: NodeJS.ProcessEnv
  ): ReadonlySet<string> {
    const origins = new Set<string>();
    if (!secure) return origins;
    const hosts = new Set<string>(['localhost', '127.0.0.1', os.hostname()]);
    // Equipo(s) desde donde se hará la demostración, p. ej. "192.168.1.20,mvts.local".
    for (const host of (env.MVTS_PUBLIC_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean)) {
      hosts.add(host);
    }
    for (const host of hosts) {
      for (const port of [config.webApps.controlCenterPort, config.webApps.managerialViewerPort]) {
        origins.add(`https://${host}:${port}`);
      }
    }
    for (const origin of (env.MVTS_ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean)) {
      origins.add(origin);
    }
    return origins;
  }
}
