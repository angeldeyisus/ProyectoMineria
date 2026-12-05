import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { loadServiceConfig } from '../../shared/config/ServiceConfig';
import { ConsoleLogger } from '../../shared/infrastructure/logging/ConsoleLogger';

export interface RunningWebServer {
  stop(): Promise<void>;
}

/**
 * Nodo de despliegue: Centro de Control (PC Operador) - Navegador Web / Dashboard en vivo.
 */
export async function startControlCenterWebServer(port?: number): Promise<RunningWebServer> {
  const config = loadServiceConfig();
  const listenPort = port ?? config.webApps.controlCenterPort;
  const logger = new ConsoleLogger('Web-Centro-Control');
  const staticDir = path.resolve(__dirname, '../../../web/control-center');

  const app = express();

  app.get('/config.js', (_req, res) => {
    const clientConfig = {
      vehicleApiBase: `http://localhost:${config.vehicleManager.httpPort}`,
      trafficLightApiBase: `http://localhost:${config.trafficLightManager.httpPort}`,
      congestionApiBase: `http://localhost:${config.congestionEngine.httpWsPort}`,
      congestionWsUrl: `ws://localhost:${config.congestionEngine.httpWsPort}/ws`,
      reportApiBase: `http://localhost:${config.reportGenerator.httpPort}`,
      managerialViewerUrl: `http://localhost:${config.webApps.managerialViewerPort}`
    };
    res.type('application/javascript').send(`window.MVTS_CONFIG = ${JSON.stringify(clientConfig)};`);
  });

  app.use(express.static(staticDir));

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '0.0.0.0', () => {
      logger.info(`Centro de Control (PC Operador) disponible en http://localhost:${listenPort}`);
      resolve();
    });
  });

  return {
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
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
      console.error('Error iniciando Centro de Control Web:', err);
      process.exit(1);
    });
}
