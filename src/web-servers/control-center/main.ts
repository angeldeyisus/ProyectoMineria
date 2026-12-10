import path from 'node:path';
import { loadWebAppContext, RunningWebServer, startStaticWebApp } from '../shared/StaticWebApp';

export type { RunningWebServer };

/**
 * Nodo de despliegue: Centro de Control (PC Operador) - Navegador Web / Dashboard en vivo
 */
export async function startControlCenterWebServer(port?: number): Promise<RunningWebServer> {
  const { config, web } = loadWebAppContext();
  return startStaticWebApp({
    name: 'Web-Centro-Control',
    description: 'Centro de Control (PC Operador) - Navegador Web / Dashboard en vivo',
    identity: 'web-operator',
    role: 'operator',
    staticDir: path.resolve(__dirname, '../../../web/control-center'),
    port: port ?? config.webApps.controlCenterPort,
    config,
    buildClientConfig: (ctx) => ({
    vehicleApiBase: ctx.http(ctx.config.vehicleManager.httpPort),
    trafficLightApiBase: ctx.http(ctx.config.trafficLightManager.httpPort),
    congestionApiBase: ctx.http(ctx.config.congestionEngine.httpWsPort),
    congestionWsUrl: ctx.ws(ctx.config.congestionEngine.httpWsPort, '/ws'),
    managerialViewerUrl: ctx.http(ctx.config.webApps.managerialViewerPort)
  })
  }, web);
}

if (require.main === module) {
  startControlCenterWebServer()
    .then((srv) => {
      const shutdown = async (): Promise<void> => {
        await srv.stop();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Error iniciando Web-Centro-Control:', err);
      process.exit(1);
    });
}