import express from 'express';
import { loadServiceConfig, MvtsServiceConfig } from '../../shared/config/ServiceConfig';
import { VehicleStatus, VehicleTelemetryPayload } from '../../shared/domain/entities/Vehicle';
import { WebSecurity } from '../../shared/security/WebSecurity';
import { ConsoleLogger } from '../../shared/infrastructure/logging/ConsoleLogger';
import { MqttAdapter } from '../../shared/infrastructure/messaging/MqttAdapter';
import { openMvtsDatabase } from '../../shared/infrastructure/persistence/SqliteConnection';
import { SqliteMaterialDeliveryRepository } from '../../shared/infrastructure/persistence/SqliteMaterialDeliveryRepository';
import { SqliteVehicleRepository } from '../../shared/infrastructure/persistence/SqliteVehicleRepository';
import { MQTT_TOPICS } from '../../shared/protocols/MqttTopics';
import { GrpcSecurity } from '../../shared/security/GrpcSecurity';
import { MaterialDeliveryService } from './application/MaterialDeliveryService';
import { VehicleTrackingService } from './application/VehicleTrackingService';
import { VehicleGrpcServer } from './infrastructure/VehicleGrpcServer';
import { createVehicleHttpRouter } from './infrastructure/VehicleHttpRouter';

export interface RunningVehicleManager {
  stop(): Promise<void>;
}

/**
 * Composition Root del microservicio "Gestor de Vehículos" (DIP).
 * Inyecta todas las dependencias concretas hacia los servicios de aplicación.
 */
export async function startVehicleManagerService(
  customConfig?: Partial<MvtsServiceConfig>
): Promise<RunningVehicleManager> {
  const base = loadServiceConfig();
  const config: MvtsServiceConfig = {
    ...base,
    ...customConfig,
    mqtt: { ...base.mqtt, ...customConfig?.mqtt },
    vehicleManager: { ...base.vehicleManager, ...customConfig?.vehicleManager }
  };

  const logger = new ConsoleLogger('Gestor-Vehiculos');
  const db = openMvtsDatabase(config.dbPath);

  const vehicleRepo = new SqliteVehicleRepository(db);
  const deliveryRepo = new SqliteMaterialDeliveryRepository(db);
  const mqttAdapter = new MqttAdapter(
    config.mqtt.url,
    `mvts-vehicle-manager-${process.pid}`,
    logger
  );

  const trackingService = new VehicleTrackingService(vehicleRepo, vehicleRepo, mqttAdapter, logger);
  const deliveryService = new MaterialDeliveryService(deliveryRepo, deliveryRepo, mqttAdapter, logger);

  try {
    await mqttAdapter.connect();

    await mqttAdapter.subscribe(
      MQTT_TOPICS.vehicleTelemetryWildcard,
      async (_topic, payload) => {
        const data = JSON.parse(payload.toString('utf8')) as VehicleTelemetryPayload;
        await trackingService.handleTelemetry(data);
      },
      0
    );

    await mqttAdapter.subscribe(
      MQTT_TOPICS.vehicleStatusWildcard,
      async (topic, payload) => {
        const parts = topic.split('/');
        const vehicleId = parts[2];
        const statusText = payload.toString('utf8').trim() as VehicleStatus;
        if (vehicleId && statusText === 'OFFLINE') {
          await trackingService.handleVehicleStatus(vehicleId, 'OFFLINE');
        }
      },
      1
    );

    const grpcServer = new VehicleGrpcServer(
      deliveryService,
      trackingService,
      logger,
      GrpcSecurity.forIdentity('vehicle-manager', config.security)
    );
    await grpcServer.start(config.vehicleManager.grpcHost, config.vehicleManager.grpcPort);

    const app = express();
    const web = new WebSecurity(config);
    app.use(web.corsMiddleware());
    app.use(express.json({ limit: '16kb' }));
    app.use('/api', web.requireFeature('view-map'));
    app.use(createVehicleHttpRouter(trackingService, deliveryService, mqttAdapter));

    const httpServer = web.createServer(app, 'vehicle-manager');
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(config.vehicleManager.httpPort, '0.0.0.0', () => {
        logger.info(`API REST Gestor de Vehículos escuchando en http://0.0.0.0:${config.vehicleManager.httpPort}`);
        resolve();
      });
    });

    return {
      stop: async () => {
        await grpcServer.stop();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        await mqttAdapter.disconnect();
        db.close();
      }
    };
  } catch (err) {
    await mqttAdapter.disconnect().catch(() => undefined);
    db.close();
    throw err;
  }
}

if (require.main === module) {
  startVehicleManagerService()
    .then((service) => {
      const shutdown = async (): Promise<void> => {
        await service.stop();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Error iniciando Gestor de Vehículos:', err);
      process.exit(1);
    });
}
