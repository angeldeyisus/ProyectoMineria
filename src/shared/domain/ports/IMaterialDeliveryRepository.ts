import { MaterialDelivery, MaterialType } from '../entities/MaterialDelivery';

export interface DeliveryFilter {
  readonly fromIso?: string;
  readonly toIso?: string;
  readonly materialType?: MaterialType;
  readonly vehicleId?: string;
  readonly destinationZone?: string;
}

/**
 * ISP: Puerto de registro transaccional de entregas (usado por Gestor de Vehículos).
 */
export interface IDeliveryRecorder {
  save(delivery: MaterialDelivery): void;
}

/**
 * ISP: Puerto de consulta histórica de entregas (usado por Generador de Reportes).
 */
export interface IDeliveryQueryReader {
  findByFilter(filter?: DeliveryFilter): MaterialDelivery[];
  findRecent(limit: number): MaterialDelivery[];
}
