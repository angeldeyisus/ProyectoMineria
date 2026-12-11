import express from 'express';
import { loadServiceConfig, MvtsServiceConfig } from '../../shared/config/ServiceConfig';
import { WebSecurity } from '../../shared/security/WebSecurity';
import { ConsoleLogger } from '../../shared/infrastructure/logging/ConsoleLogger';
import { MqttAdapter } from '../../shared/infrastructure/messaging/MqttAdapter';
import {
  parseMaterialDeliveryEventPayload,
  parseProtocolTraceEventPayload,
  parseTrafficLightEventPayload,
  parseVehicleEventPayload
} from '../../shared/infrastructure/messaging/MqttPayloadValidator';
import { openMvtsDatabase } from '../../shared/infrastructure/persistence/SqliteConnection';
import { SqliteCongestionRepository } from '../../shared/infrastructure/persistence/SqliteCongestionRepository';
import { SqliteMaterialDeliveryRepository } from '../../shared/infrastructure/persistence/SqliteMaterialDeliveryRepository';
import { SqliteTrafficLightRepository } from '../../shared/infrastructure/persistence/SqliteTrafficLightRepository';
import { SqliteVehicleRepository } from '../../shared/infrastructure/persistence/SqliteVehicleRepository';
import { MQTT_TOPICS } from '../../shared/protocols/MqttTopics';
import { GrpcSecurity } from '../../shared/security/GrpcSecurity';
import { CongestionAnalysisService } from './application/CongestionAnalysisService';
import { RedLightQueueStrategy } from './application/strategies/RedLightQueueStrategy';
import { ZoneSpeedClusterStrategy } from './application/strategies/ZoneSpeedClusterStrategy';
import { createCongestionHttpRouter } from './infrastructure/CongestionHttpRouter';
import { TrafficLightGrpcClient } from './infrastructure/TrafficLightGrpcClient';
import { WebSocketGateway } from './infrastructure/WebSocketGateway';

export interface RunningCongestionEngine {
  stop(): Promise<void>;
}

/**
 * Composition Root del microservicio "Motor de Congestiones y Alertas" (DIP + OCP).
 */
export async function startCongestionEngineService(
  customConfig?: Partial<MvtsServiceConfig>
): Promise<RunningCongestionEngine> {
  const base = loadServiceConfig();
  const config: MvtsServiceConfig = {
    ...base,
    ...customConfig,
    mqtt: { ...base.mqtt, ...customConfig?.mqtt },
    trafficLightManager: { ...base.trafficLightManager, ...customConfig?.trafficLightManager },
    congestionEngine: { ...base.congestionEngine, ...customConfig?.congestionEngine }
  };

  const logger = new ConsoleLogger('Motor-Congestiones');
  const db = openMvtsDatabase(config.dbPath);

  const congestionRepo = new SqliteCongestionRepository(db);
  const vehicleRepo = new SqliteVehicleRepository(db);
  const lightRepo = new SqliteTrafficLightRepository(db);
  const deliveryRepo = new SqliteMaterialDeliveryRepository(db);

  const mqttAdapter = new MqttAdapter(
    config.mqtt.url,
    `mvts-congestion-engine-${process.pid}`,
    logger,
    undefined,
    { identity: 'congestion-engine', security: config.security }
  );
  await mqttAdapter.connect();

  const wsGateway = new WebSocketGateway(logger);
  const strategies = [new RedLightQueueStrategy(), new ZoneSpeedClusterStrategy()];
  const analysisService = new CongestionAnalysisService(
    strategies,
    congestionRepo,
    congestionRepo,
    wsGateway,
    mqttAdapter,
    logger
  );

  analysisService.hydrateInitialState(
    vehicleRepo.findAll(),
    lightRepo.findAll(),
    congestionRepo.findActive()
  );

  const lightGrpcClient = new TrafficLightGrpcClient(
    config.trafficLightManager.grpcHost,
    config.trafficLightManager.grpcPort,
    GrpcSecurity.forIdentity('congestion-engine', config.security)
  );

  await mqttAdapter.subscribe(
    MQTT_TOPICS.eventVehicleUpdated,
    (_topic, payload) => {
      const vehicle = parseVehicleEventPayload(payload);
      if (!vehicle) {
        logger.warn('Evento vehicleUpdated MQTT inválido ignorado');
        return;
      }
      analysisService.onVehicleUpdated(vehicle);
    },
    0
  );

  await mqttAdapter.subscribe(
    MQTT_TOPICS.eventTrafficLightUpdated,
    (_topic, payload) => {
      const light = parseTrafficLightEventPayload(payload);
      if (!light) {
        logger.warn('Evento trafficLightUpdated MQTT inválido ignorado');
        return;
      }
      analysisService.onTrafficLightUpdated(light);
    },
    1
  );

  await mqttAdapter.subscribe(
    MQTT_TOPICS.eventDeliveryRecorded,
    (_topic, payload) => {
      const delivery = parseMaterialDeliveryEventPayload(payload);
      if (!delivery) {
        logger.warn('Evento deliveryRecorded MQTT inválido ignorado');
        return;
      }
      wsGateway.broadcastDeliveryRecorded(delivery);
    },
    1
  );

  await mqttAdapter.subscribe(
    MQTT_TOPICS.eventProtocolTrace,
    (_topic, payload) => {
      const trace = parseProtocolTraceEventPayload(payload);
      if (!trace) {
        logger.warn('Evento protocolTrace MQTT inválido ignorado');
        return;
      }
      wsGateway.broadcastProtocolTrace(trace);
    },
    0
  );

  const app = express();
  const web = new WebSecurity(config);
  app.use(web.corsMiddleware());
  app.use(express.json({ limit: '16kb' }));
  app.use('/api', web.requireFeature((req) => (req.method === 'GET' ? 'view-map' : 'control-lights')));
  app.use(createCongestionHttpRouter(analysisService));

  const httpServer = web.createServer(app, 'congestion-engine');
  wsGateway.attach(httpServer, {
    getSnapshotData: () => ({
      vehicles: analysisService.getCurrentVehicles(),
      trafficLights: analysisService.getCurrentTrafficLights(),
      activeCongestions: analysisService.getActiveCongestions(),
      recentDeliveries: deliveryRepo.findRecent(20)
    }),
    onOverrideTrafficLight: async (cmd) => {
      const res = await lightGrpcClient.changeLightState(cmd);
      return { success: res.success, message: res.message };
    },
    onResolveCongestion: async (congestionId) => {
      await analysisService.resolveCongestion(congestionId);
    }
  }, web);

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.congestionEngine.httpWsPort, '0.0.0.0', () => {
      logger.info(
        `Motor de Congestiones (REST + WebSocket /ws) escuchando en ${web.scheme}://0.0.0.0:${config.congestionEngine.httpWsPort}`
      );
      resolve();
    });
  });

  const evaluationInterval = setInterval(() => {
    void analysisService.evaluateTraffic().catch((err: unknown) => {
      logger.error('Error evaluando congestiones', {
        error: err instanceof Error ? err.message : String(err)
      });
    });
  }, 2000);

  return {
    stop: async () => {
      clearInterval(evaluationInterval);
      lightGrpcClient.close();
      await wsGateway.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await mqttAdapter.disconnect();
      db.close();
    }
  };
}

if (require.main === module) {
  startCongestionEngineService()
    .then((service) => {
      const shutdown = async (): Promise<void> => {
        await service.stop();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Error iniciando Motor de Congestiones:', err);
      process.exit(1);
    });
}
