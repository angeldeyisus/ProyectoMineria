import express from 'express';
import { loadServiceConfig, MvtsServiceConfig } from '../../shared/config/ServiceConfig';
import { WebSecurity } from '../../shared/security/WebSecurity';
import { ConsoleLogger } from '../../shared/infrastructure/logging/ConsoleLogger';
import { MqttAdapter } from '../../shared/infrastructure/messaging/MqttAdapter';
import { openMvtsDatabase } from '../../shared/infrastructure/persistence/SqliteConnection';
import { SqliteTrafficLightRepository } from '../../shared/infrastructure/persistence/SqliteTrafficLightRepository';
import { GrpcSecurity } from '../../shared/security/GrpcSecurity';
import { TrafficLightControlService } from './application/TrafficLightControlService';
import { TcpTrafficLightServer } from './infrastructure/TcpTrafficLightServer';
import { TrafficLightGrpcServer } from './infrastructure/TrafficLightGrpcServer';
import { createTrafficLightHttpRouter } from './infrastructure/TrafficLightHttpRouter';

export interface RunningTrafficLightManager {
  stop(): Promise<void>;
}

/**
 * Composition Root del microservicio "Gestor de Semáforos" (DIP).
 */
export async function startTrafficLightManagerService(
  customConfig?: Partial<MvtsServiceConfig>
): Promise<RunningTrafficLightManager> {
  const base = loadServiceConfig();
  const config: MvtsServiceConfig = {
    ...base,
    ...customConfig,
    mqtt: { ...base.mqtt, ...customConfig?.mqtt },
    trafficLightManager: { ...base.trafficLightManager, ...customConfig?.trafficLightManager }
  };

  const logger = new ConsoleLogger('Gestor-Semaforos');
  const db = openMvtsDatabase(config.dbPath);

  const lightRepo = new SqliteTrafficLightRepository(db);
  const mqttAdapter = new MqttAdapter(
    config.mqtt.url,
    `mvts-traffic-light-manager-${process.pid}`,
    logger,
    undefined,
    { identity: 'traffic-light-manager', security: config.security }
  );
  await mqttAdapter.connect();

  const tcpServer = new TcpTrafficLightServer(logger, config.security);
  const controlService = new TrafficLightControlService(
    lightRepo,
    lightRepo,
    tcpServer,
    mqttAdapter,
    logger
  );

  await tcpServer.start(config.trafficLightManager.tcpPort, {
    onHello: async (controllerId, payload) => {
      await controlService.handleControllerHello(controllerId, payload);
    },
    onStateReport: async (controllerId, payload) => {
      await controlService.handleControllerStateReport(controllerId, payload);
    },
    onDisconnect: async (controllerId) => {
      await controlService.handleControllerDisconnect(controllerId);
    }
  });

  const grpcServer = new TrafficLightGrpcServer(
    controlService,
    logger,
    GrpcSecurity.forIdentity('traffic-light-manager', config.security)
  );
  await grpcServer.start(config.trafficLightManager.grpcHost, config.trafficLightManager.grpcPort);

  const app = express();
  const web = new WebSecurity(config);
  app.use(web.corsMiddleware());
  app.use(express.json({ limit: '16kb' }));
  app.use('/api', web.requireFeature((req) => (req.method === 'GET' ? 'view-map' : 'control-lights')));
  app.use(createTrafficLightHttpRouter(controlService));

  const httpServer = web.createServer(app, 'traffic-light-manager');
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.trafficLightManager.httpPort, '0.0.0.0', () => {
      logger.info(`API REST Gestor de Semáforos escuchando en ${web.scheme}://0.0.0.0:${config.trafficLightManager.httpPort}`);
      resolve();
    });
  });

  return {
    stop: async () => {
      await grpcServer.stop();
      await tcpServer.stop();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await mqttAdapter.disconnect();
      db.close();
    }
  };
}

if (require.main === module) {
  startTrafficLightManagerService()
    .then((service) => {
      const shutdown = async (): Promise<void> => {
        await service.stop();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Error iniciando Gestor de Semáforos:', err);
      process.exit(1);
    });
}
