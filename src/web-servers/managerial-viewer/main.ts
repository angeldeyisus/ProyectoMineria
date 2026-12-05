import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { loadServiceConfig } from '../../shared/config/ServiceConfig';
import { ConsoleLogger } from '../../shared/infrastructure/logging/ConsoleLogger';

export interface RunningWebServer {
  stop(): Promise<void>;
}

/**
 * Nodo de despliegue: Dispositivo Gerencial - Navegador Web / Visor de Reportes.
 */
export async function startManagerialViewerWebServer(port?: number): Promise<RunningWebServer> {
  const config = loadServiceConfig();
  const listenPort = port ?? config.webApps.managerialViewerPort;
  const logger = new ConsoleLogger('Web-Visor-Gerencial');
  const staticDir = path.resolve(__dirname, '../../../web/managerial-viewer');

  const app = express();

  app.get('/config.js', (_req, res) => {
    const clientConfig = {
      reportApiBase: `http://localhost:${config.reportGenerator.httpPort}`,
      controlCenterUrl: `http://localhost:${config.webApps.controlCenterPort}`
    };
    res.type('application/javascript').send(`window.MVTS_CONFIG = ${JSON.stringify(clientConfig)};`);
  });

  app.use(express.static(staticDir));

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '0.0.0.0', () => {
      logger.info(`Visor Gerencial de Reportes disponible en http://localhost:${listenPort}`);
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
      console.error('Error iniciando Visor Gerencial Web:', err);
      process.exit(1);
    });
}
