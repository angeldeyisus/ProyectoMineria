import express from 'express';
import { loadServiceConfig, MvtsServiceConfig } from '../../shared/config/ServiceConfig';
import { WebSecurity } from '../../shared/security/WebSecurity';
import { ConsoleLogger } from '../../shared/infrastructure/logging/ConsoleLogger';
import { MqttAdapter } from '../../shared/infrastructure/messaging/MqttAdapter';
import { openMvtsDatabase } from '../../shared/infrastructure/persistence/SqliteConnection';
import { SqliteCongestionRepository } from '../../shared/infrastructure/persistence/SqliteCongestionRepository';
import { SqliteMaterialDeliveryRepository } from '../../shared/infrastructure/persistence/SqliteMaterialDeliveryRepository';
import { GrpcSecurity } from '../../shared/security/GrpcSecurity';
import { ReportGenerationService } from './application/ReportGenerationService';
import {
  DailyPeriodStrategy,
  MonthlyPeriodStrategy,
  WeeklyPeriodStrategy
} from './application/strategies/PeriodStrategies';
import { CsvReportExporter, JsonReportExporter } from './application/strategies/ReportExporters';
import { OperationalGrpcSnapshotClient } from './infrastructure/OperationalGrpcSnapshotClient';
import { createReportHttpRouter } from './infrastructure/ReportHttpRouter';

export interface RunningReportGenerator {
  stop(): Promise<void>;
}

/**
 * Composition Root del microservicio "Generador de Reportes" (DIP + OCP).
 */
export async function startReportGeneratorService(
  customConfig?: Partial<MvtsServiceConfig>
): Promise<RunningReportGenerator> {
  const base = loadServiceConfig();
  const config: MvtsServiceConfig = {
    ...base,
    ...customConfig,
    mqtt: { ...base.mqtt, ...customConfig?.mqtt },
    vehicleManager: { ...base.vehicleManager, ...customConfig?.vehicleManager },
    trafficLightManager: { ...base.trafficLightManager, ...customConfig?.trafficLightManager },
    reportGenerator: { ...base.reportGenerator, ...customConfig?.reportGenerator }
  };

  const logger = new ConsoleLogger('Generador-Reportes');
  const db = openMvtsDatabase(config.dbPath);

  const deliveryRepo = new SqliteMaterialDeliveryRepository(db);
  const congestionRepo = new SqliteCongestionRepository(db);

  const reportService = new ReportGenerationService(
    deliveryRepo,
    congestionRepo,
    [new DailyPeriodStrategy(), new WeeklyPeriodStrategy(), new MonthlyPeriodStrategy()],
    [new JsonReportExporter(), new CsvReportExporter()]
  );

  const grpcSnapshotClient = new OperationalGrpcSnapshotClient(
    `${config.vehicleManager.grpcHost}:${config.vehicleManager.grpcPort}`,
    `${config.trafficLightManager.grpcHost}:${config.trafficLightManager.grpcPort}`,
    GrpcSecurity.forIdentity('report-generator', config.security)
  );

  // Conexión opcional a MQTT para emitir trazas de observabilidad de peticiones REST
  let mqttAdapter: MqttAdapter | undefined;
  try {
    const adapter = new MqttAdapter(
      config.mqtt.url,
      `mvts-report-generator-${process.pid}`,
      logger,
      undefined,
      { identity: 'report-generator', security: config.security }
    );
    await adapter.connect();
    mqttAdapter = adapter;
  } catch (err) {
    logger.warn('Broker MQTT no disponible o rechazó conexión; el Generador de Reportes continuará operando vía REST y gRPC', {
      error: err instanceof Error ? err.message : String(err)
    });
  }

  const app = express();
  const web = new WebSecurity(config);
  app.use(web.corsMiddleware());
  app.use(express.json({ limit: '16kb' }));
  app.use('/api', web.requireFeature('view-reports'));
  app.use(createReportHttpRouter(reportService, grpcSnapshotClient, mqttAdapter));

  const httpServer = web.createServer(app, 'report-generator');
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.reportGenerator.httpPort, '0.0.0.0', () => {
      logger.info(`API REST Generador de Reportes escuchando en ${web.scheme}://0.0.0.0:${config.reportGenerator.httpPort}`);
      resolve();
    });
  });

  return {
    stop: async () => {
      grpcSnapshotClient.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      if (mqttAdapter) await mqttAdapter.disconnect();
      db.close();
    }
  };
}

if (require.main === module) {
  startReportGeneratorService()
    .then((service) => {
      const shutdown = async (): Promise<void> => {
        await service.stop();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Error iniciando Generador de Reportes:', err);
      process.exit(1);
    });
}
