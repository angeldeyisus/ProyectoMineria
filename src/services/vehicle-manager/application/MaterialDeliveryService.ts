import crypto from 'node:crypto';
import {
  isValidMaterialType,
  MaterialDelivery,
  MaterialType
} from '../../../shared/domain/entities/MaterialDelivery';
import { ILogger } from '../../../shared/domain/ports/ILogger';
import {
  IDeliveryQueryReader,
  IDeliveryRecorder
} from '../../../shared/domain/ports/IMaterialDeliveryRepository';
import { IMessagePublisher } from '../../../shared/domain/ports/IMessagingPort';
import { MQTT_TOPICS, ProtocolTraceEvent } from '../../../shared/protocols/MqttTopics';

export interface RecordDeliveryInput {
  readonly deliveryId?: string;
  readonly vehicleId: string;
  readonly vehicleName: string;
  readonly materialType: string;
  readonly quantityTons: number;
  readonly originZone: string;
  readonly destinationZone: string;
  readonly deliveredAt?: string;
}

/**
 * SRP + DIP: Servicio de aplicación encargado exclusivamente de validar,
 * registrar y notificar entregas de material al llegar los vehículos a su punto final.
 */
export class MaterialDeliveryService {
  constructor(
    private readonly deliveryRecorder: IDeliveryRecorder,
    private readonly deliveryReader: IDeliveryQueryReader,
    private readonly publisher: IMessagePublisher,
    private readonly logger: ILogger
  ) {}

  public async recordDelivery(input: RecordDeliveryInput): Promise<MaterialDelivery> {
    if (!input.vehicleId?.trim()) {
      throw new Error('El identificador del vehículo es obligatorio');
    }
    if (!isValidMaterialType(input.materialType)) {
      throw new Error(`Tipo de material no válido: ${input.materialType}`);
    }
    if (!Number.isFinite(input.quantityTons) || input.quantityTons <= 0) {
      throw new Error('La cantidad de material (toneladas) debe ser mayor a cero');
    }

    const delivery: MaterialDelivery = {
      id: input.deliveryId?.trim() || crypto.randomUUID(),
      vehicleId: input.vehicleId.trim(),
      vehicleName: input.vehicleName?.trim() || input.vehicleId.trim(),
      materialType: input.materialType as MaterialType,
      quantityTons: Math.round(input.quantityTons * 10) / 10,
      originZone: input.originZone?.trim() || 'Origen Mina',
      destinationZone: input.destinationZone?.trim() || 'Planta Chancadora',
      deliveredAt: input.deliveredAt || new Date().toISOString()
    };

    this.deliveryRecorder.save(delivery);

    this.logger.info('Entrega de material registrada vía gRPC', {
      deliveryId: delivery.id,
      vehicleId: delivery.vehicleId,
      material: delivery.materialType,
      tons: delivery.quantityTons,
      destination: delivery.destinationZone
    });

    await this.publisher.publish(MQTT_TOPICS.eventDeliveryRecorded, delivery, { qos: 1 });

    const trace: ProtocolTraceEvent = {
      id: crypto.randomUUID(),
      protocol: 'gRPC',
      source: `Vehículo ${delivery.vehicleId}`,
      target: 'Gestor de Vehículos',
      summary: `ReportMaterialDelivery · ${delivery.quantityTons}t ${delivery.materialType} → ${delivery.destinationZone}`,
      timestamp: new Date().toISOString()
    };
    await this.publisher.publish(MQTT_TOPICS.eventProtocolTrace, trace, { qos: 0 });

    return delivery;
  }

  public getRecentDeliveries(limit = 30): MaterialDelivery[] {
    return this.deliveryReader.findRecent(limit);
  }
}
