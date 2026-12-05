import { TrafficLight, TrafficLightStateChange } from '../entities/TrafficLight';

/**
 * ISP: Operaciones de lectura sobre semáforos.
 */
export interface ITrafficLightReader {
  findAll(): TrafficLight[];
  findById(id: string): TrafficLight | undefined;
  findHistory(trafficLightId?: string, limit?: number): TrafficLightStateChange[];
}

/**
 * ISP: Operaciones de escritura sobre semáforos y bitácora de cambios.
 */
export interface ITrafficLightWriter {
  upsert(trafficLight: TrafficLight): void;
  setConnectionStatus(id: string, connected: boolean, updatedAt: string): void;
  recordStateChange(change: TrafficLightStateChange): void;
}
