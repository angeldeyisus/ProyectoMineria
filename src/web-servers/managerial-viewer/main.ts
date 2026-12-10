import path from 'node:path';
import { loadWebAppContext, RunningWebServer, startStaticWebApp } from '../shared/StaticWebApp';

export type { RunningWebServer };

/**
 * Nodo de despliegue: Dispositivo Gerencial - Navegador Web / Visor de Reportes
 */
export async function startManagerialViewerWebServer(port?: number): Promise<RunningWebServer> {
  const { config, web } = loadWebAppContext();
  return startStaticWebApp({
    name: 'Web-Visor-Gerencial',
    description: 'Dispositivo Gerencial - Navegador Web / Visor de Reportes',
    identity: 'web-manager',
    role: 'manager',
    staticDir: path.resolve(__dirname, '../../../web/managerial-viewer'),
    port: port ?? config.webApps.managerialViewerPort,
    config,
    buildClientConfig: (ctx) => ({
    reportApiBase: ctx.http(ctx.config.reportGenerator.httpPort),
    controlCenterUrl: ctx.http(ctx.config.webApps.controlCenterPort)
  })
  }, web);
}

if (require.main === module) {
  startManagerialViewerWebServer()
    .then((srv) => {
      const shutdown = async (): Promise<void> => {
        await srv.stop();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Error iniciando Web-Visor-Gerencial:', err);
      process.exit(1);
    });
}