import mqtt, { IClientOptions, MqttClient } from 'mqtt';
import { ILogger } from '../../domain/ports/ILogger';
import {
  IMessagePublisher,
  IMessageSubscriber,
  MessageHandler,
  PublishOptions
} from '../../domain/ports/IMessagingPort';

interface SubscriptionEntry {
  readonly filter: string;
  readonly qos: 0 | 1;
  readonly handler: MessageHandler;
}

/**
 * Adaptador de infraestructura MQTT que implementa IMessagePublisher e IMessageSubscriber (DIP + ISP).
 * Encapsula la librería 'mqtt' permitiendo reconexión automática, QoS y Last Will & Testament (LWT).
 */
export class MqttAdapter implements IMessagePublisher, IMessageSubscriber {
  private client: MqttClient | null = null;
  private readonly subscriptions: SubscriptionEntry[] = [];

  constructor(
    private readonly brokerUrl: string,
    private readonly clientId: string,
    private readonly logger: ILogger,
    private readonly extraOptions?: Partial<IClientOptions>
  ) {}

  public async connect(): Promise<void> {
    if (this.client?.connected) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const client = mqtt.connect(this.brokerUrl, {
        clientId: this.clientId,
        clean: true,
        reconnectPeriod: 1500,
        connectTimeout: 8000,
        ...this.extraOptions
      });

      this.client = client;

      client.on('connect', () => {
        this.logger.info('Conectado al Broker MQTT', { brokerUrl: this.brokerUrl, clientId: this.clientId });
        for (const sub of this.subscriptions) {
          client.subscribe(sub.filter, { qos: sub.qos });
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
          reject(err);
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

    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
    await new Promise<void>((resolve, reject) => {
      this.client!.publish(
        topic,
        serialized,
        {
          qos: options?.qos ?? 0,
          retain: options?.retain ?? false
        },
        (err?: Error) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  public async subscribe(topicFilter: string, handler: MessageHandler, qos: 0 | 1 = 0): Promise<void> {
    this.subscriptions.push({ filter: topicFilter, qos, handler });
    if (this.client?.connected) {
      await new Promise<void>((resolve, reject) => {
        this.client!.subscribe(topicFilter, { qos }, (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  }

  public async disconnect(): Promise<void> {
    if (!this.client) return;
    await new Promise<void>((resolve) => {
      this.client!.end(false, {}, () => resolve());
    });
    this.client = null;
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
