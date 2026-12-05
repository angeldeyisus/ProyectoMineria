import { Vehicle, VehicleStatus } from '../entities/Vehicle';

/**
 * ISP (Interface Segregation Principle):
 * Puerto de lectura para servicios que únicamente consultan vehículos (p. ej. Reportes o Consultas REST).
 */
export interface IVehicleReader {
  findAll(): Vehicle[];
  findById(vehicleId: string): Vehicle | undefined;
}

/**
 * ISP: Puerto de escritura para persistencia de posiciones y estado del vehículo.
 */
export interface IVehicleWriter {
  upsert(vehicle: Vehicle): void;
  updateStatus(vehicleId: string, status: VehicleStatus, updatedAt: string): void;
  recordPositionHistory(vehicle: Vehicle): void;
}
