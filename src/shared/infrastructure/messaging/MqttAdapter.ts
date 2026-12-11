import mqtt, { IClientOptions, MqttClient } from 'mqtt';
import { ILogger } from '../../domain/ports/ILogger';
import {
  IMessagePublisher,
  IMessageSubscriber,
  MessageHandler,
  PublishOptions
} from '../../domain/ports/IMessagingPort';
import {
  loadSecurityConfig,
  MvtsSecurityConfig,
  readIdentityMaterials
} from '../../security/SecurityConfig';
import { MvtsIdentity } from '../../security/SecurityPolicy';

export interface MqttSecurityContext {
  readonly identity: MvtsIdentity;
  readonly security?: MvtsSecurityConfig;
}

interface SubscriptionEntry {
  readonly filter: string;
  readonly qos: 0 | 1;
  readonly handler: MessageHandler;
}

export function resolveMqttConnectionTarget(
  brokerUrl: string,
  extraOptions: Partial<IClientOptions> = {},
  securityContext?: MqttSecurityContext
): { readonly url: string; readonly options: Partial<IClientOptions> } {
  if (securityContext) {
    const security = securityContext.security ?? loadSecurityConfig();
    if (security.mode === 'secure') {
      const materials = readIdentityMaterials(security, securityContext.identity);
      return {
        url: brokerUrl.replace(/^mqtt:\/\//i, 'mqtts://'),
        options: {
          ...extraOptions,
          ca: materials.ca,
          cert: materials.cert,
          key: materials.key,
          rejectUnauthorized: true
        }
      };
    }
  }

  if (extraOptions.cert && extraOptions.key) {
    return {
      url: brokerUrl.replace(/^mqtt:\/\//i, 'mqtts://'),
      options: {
        rejectUnauthorized: true,
        ...extraOptions
      }
    };
  }

  return {
    url: brokerUrl,
    options: extraOptions
  };
}

/**
 * Adaptador de infraestructura MQTT que implementa IMessagePublisher e IMessageSubscriber (DIP + ISP).
 * Encapsula la librería 'mqtt' permitiendo reconexión automática, QoS, LWT y mTLS en modo seguro.
 */
export class MqttAdapter implements IMessagePublisher, IMessageSubscriber {
  private client: MqttClient | null = null;
  private readonly subscriptions: SubscriptionEntry[] = [];

  constructor(
    private readonly brokerUrl: string,
    private readonly clientId: string,
    private readonly logger: ILogger,
    private readonly extraOptions?: Partial<IClientOptions>,
    private readonly securityContext?: MqttSecurityContext
  ) {}

  public async connect(): Promise<void> {
    if (this.client?.connected) {
      return;
    }

    const { url, options } = resolveMqttConnectionTarget(
      this.brokerUrl,
      this.extraOptions,
      this.securityContext
    );

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const client = mqtt.connect(url, {
        clientId: this.clientId,
        clean: true,
        reconnectPeriod: 1500,
        connectTimeout: 8000,
        resubscribe: false,
        ...options
      });

      this.client = client;

      client.on('connect', () => {
        this.logger.info('Conectado al Broker MQTT', {
          brokerUrl: url,
          clientId: this.clientId,
          ...(this.securityContext ? { identity: this.securityContext.identity } : {})
        });
        for (const sub of this.subscriptions) {
          client.subscribe(sub.filter, { qos: sub.qos }, (err, granted) => {
            if (err || granted?.some((g) => g.qos === 128)) {
              this.logger.warn('Suscripción MQTT rechazada durante conexión/reconexión', {
                filter: sub.filter,
                error: err?.message ?? 'SUBACK 0x80 (no autorizado)'
              });
            }
          });
        }
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      client.on('message', (topic: string, payload: Buffer) => {
        for (const sub of this.subscriptions) {
          if (mqttTopicMatches(sub.filter, topic)) {
            Promise.resolve(sub.handler(topic, payload)).catch((err: unknown) => {
              this.logger.error('Error procesando mensaje MQTT', {
                topic,
                error: err instanceof Error ? err.message : String(err)
              });
            });
          }
        }
      });

      client.on('error', (err: Error) => {
        this.logger.error('Error en conexión MQTT', { error: err.message });
        if (!settled) {
          settled = true;
          this.client = null;
          client.end(true);
          reject(err);
        }
      });

      client.once('close', () => {
        if (!settled) {
          settled = true;
          this.client = null;
          client.end(true);
          reject(new Error('Conexión MQTT cerrada antes de completar el enlace'));
        }
      });

      client.on('reconnect', () => {
        this.logger.warn('Intentando reconexión al Broker MQTT', { clientId: this.clientId });
      });
    });
  }

  public async publish<T>(topic: string, payload: T, options?: PublishOptions): Promise<void> {
    if (!this.client) {
      throw new Error('MqttAdapter no está conectado');
    }

    const client = this.client;
    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const noReconnect = this.extraOptions?.reconnectPeriod === 0;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onClose = (): void => {
        if (!settled && noReconnect) {
          settled = true;
          reject(new Error('Conexión MQTT cerrada antes de confirmar publicación'));
        }
      };

      if (noReconnect) {
        client.once('close', onClose);
      }

      client.publish(
        topic,
        serialized,
        {
          qos: options?.qos ?? 0,
          retain: options?.retain ?? false
        },
        (err?: Error) => {
          if (noReconnect) {
            client.removeListener('close', onClose);
          }
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  public async subscribe(topicFilter: string, handler: MessageHandler, qos: 0 | 1 = 0): Promise<void> {
    const entry: SubscriptionEntry = { filter: topicFilter, qos, handler };
    this.subscriptions.push(entry);
    if (this.client?.connected) {
      await new Promise<void>((resolve, reject) => {
        this.client!.subscribe(topicFilter, { qos }, (err, granted) => {
          const denied = granted?.some((g) => g.qos === 128) ?? false;
          if (err || denied) {
            const index = this.subscriptions.indexOf(entry);
            if (index !== -1) {
              this.subscriptions.splice(index, 1);
            }
            reject(err ?? new Error(`Suscripción MQTT rechazada para ${topicFilter} (SUBACK 0x80)`));
            return;
          }
          resolve();
        });
      });
    }
  }

  public async disconnect(): Promise<void> {
    const client = this.client;
    if (!client) return;
    this.client = null;
    await new Promise<void>((resolve) => {
      let finished = false;
      const done = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(forceTimer);
        resolve();
      };
      const forceTimer = setTimeout(() => {
        client.end(true, {}, done);
      }, 300);
      client.end(!client.connected, {}, done);
    });
  }
}

export function mqttTopicMatches(filter: string, topic: string): boolean {
  const filterLevels = filter.split('/');
  const topicLevels = topic.split('/');

  for (let i = 0; i < filterLevels.length; i++) {
    const f = filterLevels[i];
    if (f === '#') return true;
    if (i >= topicLevels.length) return false;
    if (f !== '+' && f !== topicLevels[i]) return false;
  }

  return filterLevels.length === topicLevels.length;
}
