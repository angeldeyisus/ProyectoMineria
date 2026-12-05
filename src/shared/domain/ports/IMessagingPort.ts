export interface PublishOptions {
  readonly qos?: 0 | 1;
  readonly retain?: boolean;
}

/**
 * ISP + DIP: Abstracción para publicación Pub/Sub (implementada por MqttAdapter).
 */
export interface IMessagePublisher {
  publish<T>(topic: string, payload: T, options?: PublishOptions): Promise<void>;
}

export type MessageHandler = (topic: string, payload: Buffer) => void | Promise<void>;

/**
 * ISP + DIP: Abstracción para suscripción Pub/Sub (implementada por MqttAdapter).
 */
export interface IMessageSubscriber {
  subscribe(topicFilter: string, handler: MessageHandler, qos?: 0 | 1): Promise<void>;
}
