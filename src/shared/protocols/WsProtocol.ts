import { CongestionEvent } from '../domain/entities/CongestionEvent';
import { MaterialDelivery } from '../domain/entities/MaterialDelivery';
import { TrafficLight, TrafficLightColor, TrafficLightControlMode } from '../domain/entities/TrafficLight';
import { Vehicle } from '../domain/entities/Vehicle';
import { MINE_MAP_DIMENSIONS, MineNode, MineRoadSegment } from '../domain/value-objects/MineTopology';
import { ProtocolTraceEvent } from './MqttTopics';

/**
 * Mensajes enviados del Servidor (Motor de Congestiones / Gateway WS) al Centro de Control (PC Operador).
 */
export type ServerToClientWsMessage =
  | {
      type: 'SNAPSHOT';
      payload: {
        mapDimensions: typeof MINE_MAP_DIMENSIONS;
        nodes: readonly MineNode[];
        roads: readonly MineRoadSegment[];
        vehicles: Vehicle[];
        trafficLights: TrafficLight[];
        activeCongestions: CongestionEvent[];
        recentDeliveries: MaterialDelivery[];
        recentTraces: ProtocolTraceEvent[];
      };
    }
  | { type: 'VEHICLE_UPDATE'; payload: Vehicle }
  | { type: 'TRAFFIC_LIGHT_UPDATE'; payload: TrafficLight }
  | { type: 'CONGESTION_ALERT'; payload: CongestionEvent }
  | { type: 'CONGESTION_RESOLVED'; payload: CongestionEvent }
  | { type: 'DELIVERY_RECORDED'; payload: MaterialDelivery }
  | { type: 'PROTOCOL_TRACE'; payload: ProtocolTraceEvent }
  | { type: 'COMMAND_RESULT'; payload: { success: boolean; message: string; trafficLightId?: string } };

/**
 * Mensajes enviados desde el Centro de Control (PC Operador) hacia el Servidor por WebSocket (Full-Duplex).
 */
export type ClientToServerWsMessage =
  | {
      type: 'OVERRIDE_TRAFFIC_LIGHT';
      payload: {
        trafficLightId: string;
        targetColor: TrafficLightColor;
        controlMode: TrafficLightControlMode;
        requestedBy: string;
        reason: string;
      };
    }
  | {
      type: 'RESOLVE_CONGESTION';
      payload: {
        congestionId: string;
      };
    }
  | {
      type: 'PING';
    };
