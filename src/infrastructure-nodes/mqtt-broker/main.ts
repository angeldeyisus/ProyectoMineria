import net from 'node:net';
import Aedes from 'aedes';
import { loadServiceConfig } from '../../shared/config/ServiceConfig';
import { ConsoleLogger } from '../../shared/infrastructure/logging/ConsoleLogger';

export interface RunningMqttBroker {
  close(): Promise<void>;
}

/**
 * Nodo de infraestructura: Broker MQTT (Publicación/Suscripción).
 * Desacopla en tiempo y espacio a los dispositivos a bordo de los vehículos
 * y a los servicios internos del Servidor Central MVTS.
 */
export async function startMqttBroker(port?: number): Promise<RunningMqttBroker> {
  const config = loadServiceConfig();
  const listenPort = port ?? config.mqtt.port;
  const logger = new ConsoleLogger('MQTT-Broker');
  const aedes = new Aedes();

  aedes.on('clientReady', (client) => {
    logger.info('Cliente MQTT conectado', { clientId: client.id });
  });

  aedes.on('clientDisconnect', (client) => {
    logger.info('Cliente MQTT desconectado', { clientId: client.id });
  });

  const server = net.createServer(aedes.handle);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '0.0.0.0', () => {
      logger.info(`Broker MQTT escuchando en tcp://0.0.0.0:${listenPort}`);
      resolve();
    });
  });

  return {
    close: async () => {
      await new Promise<void>((resolve) => {
        aedes.close(() => {
          server.close(() => resolve());
        });
      });
    }
  };
}

if (require.main === module) {
  startMqttBroker()
    .then((broker) => {
      const shutdown = async (): Promise<void> => {
        await broker.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Error iniciando MQTT Broker:', err);
      process.exit(1);
    });
}
