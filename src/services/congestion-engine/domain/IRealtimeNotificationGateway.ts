import { CongestionEvent } from '../../../shared/domain/entities/CongestionEvent';
import { MaterialDelivery } from '../../../shared/domain/entities/MaterialDelivery';
import { TrafficLight } from '../../../shared/domain/entities/TrafficLight';
import { Vehicle } from '../../../shared/domain/entities/Vehicle';
import { ProtocolTraceEvent } from '../../../shared/protocols/MqttTopics';

/**
 * DIP: Abstracción para notificaciones en tiempo real hacia la Capa de Presentación
 * ("Dispara notificación de tráfico" en el Diagrama de Componentes).
 */
export interface IRealtimeNotificationGateway {
  broadcastVehicleUpdate(vehicle: Vehicle): void;
  broadcastTrafficLightUpdate(light: TrafficLight): void;
  broadcastCongestionAlert(event: CongestionEvent): void;
  broadcastCongestionResolved(event: CongestionEvent): void;
  broadcastDeliveryRecorded(delivery: MaterialDelivery): void;
  broadcastProtocolTrace(trace: ProtocolTraceEvent): void;
}
