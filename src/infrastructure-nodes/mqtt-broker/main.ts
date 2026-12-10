import net from 'node:net';
import tls from 'node:tls';
import Aedes, { AedesOptions, AuthenticateError, Client } from 'aedes';
import { loadServiceConfig } from '../../shared/config/ServiceConfig';
import { ConsoleLogger } from '../../shared/infrastructure/logging/ConsoleLogger';
import {
  loadSecurityConfig,
  MvtsSecurityConfig,
  readIdentityMaterials
} from '../../shared/security/SecurityConfig';
import {
  isServiceIdentity,
  isVehicleIdentity,
  mayPublishMqtt,
  maySubscribeMqtt,
  MvtsIdentity
} from '../../shared/security/SecurityPolicy';
import { getVerifiedPeerIdentity } from '../../shared/security/TlsPeerIdentity';

const MAX_MQTT_PAYLOAD_BYTES = 64 * 1024;

export interface MqttBrokerOptions {
  readonly port?: number;
  readonly host?: string;
  readonly security?: MvtsSecurityConfig;
}

export interface RunningMqttBroker {
  readonly port: number;
  close(): Promise<void>;
}

function createAuthError(message: string): AuthenticateError {
  return Object.assign(new Error(message), { returnCode: 5 }) as AuthenticateError;
}

function isAllowedMqttClientIdentity(identity: MvtsIdentity): boolean {
  return isVehicleIdentity(identity) || (isServiceIdentity(identity) && identity !== 'mqtt-broker');
}

/**
 * Nodo de infraestructura: Broker MQTT (Publicación/Suscripción).
 * Desacopla en tiempo y espacio a los dispositivos a bordo de los vehículos
 * y a los servicios internos del Servidor Central MVTS.
 *
 * En modo 'secure', exige TLS mutuo (mTLS) con certificados emitidos por la CA local,
 * vincula la identidad al CN del certificado verificado y aplica ACLs por tópico.
 */
export async function startMqttBroker(
  portOrOptions?: number | MqttBrokerOptions
): Promise<RunningMqttBroker> {
  const options: MqttBrokerOptions =
    typeof portOrOptions === 'number' ? { port: portOrOptions } : (portOrOptions ?? {});
  const config = loadServiceConfig();
  const security = options.security ?? config.security ?? loadSecurityConfig();
  const listenPort = options.port ?? config.mqtt.port;
  const listenHost = options.host ?? '0.0.0.0';
  const isSecure = security.mode === 'secure';
  const logger = new ConsoleLogger('MQTT-Broker');

  const authenticatedIdentities = new WeakMap<Client, MvtsIdentity>();

  const aedesOptions: AedesOptions = {
    authorizePublish: (client, packet, callback) => {
      if (packet.payload.length > MAX_MQTT_PAYLOAD_BYTES) {
        logger.warn('Publicación MQTT rechazada por tamaño excesivo', {
          clientId: client?.id,
          topic: packet.topic,
          bytes: packet.payload.length
        });
        callback(new Error('El payload MQTT excede el tamaño máximo permitido'));
        return;
      }

      if (!isSecure) {
        callback(null);
        return;
      }

      if (!client) {
        callback(new Error('Cliente MQTT no autenticado'));
        return;
      }

      const identity = authenticatedIdentities.get(client);
      if (!identity || packet.topic.startsWith('$SYS/') || !mayPublishMqtt(identity, packet.topic)) {
        logger.warn('Publicación MQTT rechazada por política de autorización', {
          clientId: client.id,
          identity: identity ?? 'desconocida',
          topic: packet.topic
        });
        callback(new Error('No autorizado para publicar en este tópico MQTT'));
        return;
      }

      callback(null);
    }
  };

  if (isSecure) {
    aedesOptions.authenticate = (client, _username, _password, done) => {
      if (!(client.conn instanceof tls.TLSSocket)) {
        logger.warn('Conexión MQTT rechazada: socket sin TLS', { clientId: client.id });
        done(createAuthError('Se requiere conexión mTLS'), false);
        return;
      }

      const identity = getVerifiedPeerIdentity(client.conn);
      if (!identity || !isAllowedMqttClientIdentity(identity)) {
        logger.warn('Cliente MQTT rechazado: certificado o identidad no autorizada', {
          clientId: client.id,
          identity: identity ?? 'no-verificada'
        });
        done(createAuthError('Identidad de cliente MQTT no autorizada'), false);
        return;
      }

      const will = (client as Client & { _will?: { topic?: unknown } })._will;
      if (will && (typeof will.topic !== 'string' || !mayPublishMqtt(identity, will.topic))) {
        logger.warn('Cliente MQTT rechazado: tópico LWT no autorizado', {
          clientId: client.id,
          identity,
          willTopic: typeof will.topic === 'string' ? will.topic : null
        });
        done(createAuthError('Tópico LWT no autorizado para esta identidad'), false);
        return;
      }

      authenticatedIdentities.set(client, identity);
      done(null, true);
    };

    aedesOptions.authorizeSubscribe = (client, subscription, callback) => {
      const identity = authenticatedIdentities.get(client);
      if (
        !identity ||
        subscription.topic.startsWith('$SYS/') ||
        !maySubscribeMqtt(identity, subscription.topic)
      ) {
        logger.warn('Suscripción MQTT rechazada por política de autorización', {
          clientId: client.id,
          identity: identity ?? 'desconocida',
          filter: subscription.topic
        });
        callback(null, null);
        return;
      }

      callback(null, subscription);
    };

    aedesOptions.authorizeForward = (client, packet) => {
      const identity = authenticatedIdentities.get(client);
      if (!identity || packet.topic.startsWith('$SYS/')) {
        return null;
      }
      return packet;
    };
  }

  const aedes = new Aedes(aedesOptions);

  aedes.on('clientReady', (client) => {
    const identity = authenticatedIdentities.get(client);
    logger.info('Cliente MQTT conectado', {
      clientId: client.id,
      ...(identity ? { identity } : {})
    });
  });

  aedes.on('clientDisconnect', (client) => {
    const identity = authenticatedIdentities.get(client);
    logger.info('Cliente MQTT desconectado', {
      clientId: client.id,
      ...(identity ? { identity } : {})
    });
  });

  aedes.on('clientError', (client, err) => {
    logger.warn('Error de cliente MQTT', {
      clientId: client.id,
      error: err.message
    });
  });

  aedes.on('connectionError', (client, err) => {
    logger.warn('Error de conexión MQTT', {
      clientId: client.id,
      error: err.message
    });
  });

  let server: net.Server | tls.Server;
  if (isSecure) {
    const materials = readIdentityMaterials(security, 'mqtt-broker');
    const tlsServer = tls.createServer(
      {
        ca: materials.ca,
        cert: materials.cert,
        key: materials.key,
        requestCert: true,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2'
      },
      (socket) => {
        aedes.handle(socket);
      }
    );
    tlsServer.on('tlsClientError', (err) => {
      logger.warn('Handshake mTLS rechazado por el Broker MQTT', { error: err.message });
    });
    server = tlsServer;
  } else {
    server = net.createServer(aedes.handle);
  }

  const actualPort = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, listenHost, () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : listenPort;
      const scheme = isSecure ? 'mqtts' : 'tcp';
      logger.info(`Broker MQTT${isSecure ? ' seguro (mTLS)' : ''} escuchando en ${scheme}://${listenHost}:${boundPort}`);
      resolve(boundPort);
    });
  });

  return {
    port: actualPort,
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
