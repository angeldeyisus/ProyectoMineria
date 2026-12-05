import type { DatabaseSync } from 'node:sqlite';
import { MaterialDelivery, MaterialType } from '../../domain/entities/MaterialDelivery';
import {
  DeliveryFilter,
  IDeliveryQueryReader,
  IDeliveryRecorder
} from '../../domain/ports/IMaterialDeliveryRepository';

interface DeliveryRow {
  id: string;
  vehicle_id: string;
  vehicle_name: string;
  material_type: string;
  quantity_tons: number;
  origin_zone: string;
  destination_zone: string;
  delivered_at: string;
}

export class SqliteMaterialDeliveryRepository implements IDeliveryRecorder, IDeliveryQueryReader {
  constructor(private readonly db: DatabaseSync) {}

  public save(delivery: MaterialDelivery): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO material_deliveries (
          id, vehicle_id, vehicle_name, material_type, quantity_tons,
          origin_zone, destination_zone, delivered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        delivery.id,
        delivery.vehicleId,
        delivery.vehicleName,
        delivery.materialType,
        delivery.quantityTons,
        delivery.originZone,
        delivery.destinationZone,
        delivery.deliveredAt
      );
  }

  public findByFilter(filter?: DeliveryFilter): MaterialDelivery[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter?.fromIso) {
      clauses.push('delivered_at >= ?');
      params.push(filter.fromIso);
    }
    if (filter?.toIso) {
      clauses.push('delivered_at <= ?');
      params.push(filter.toIso);
    }
    if (filter?.materialType) {
      clauses.push('material_type = ?');
      params.push(filter.materialType);
    }
    if (filter?.vehicleId) {
      clauses.push('vehicle_id = ?');
      params.push(filter.vehicleId);
    }
    if (filter?.destinationZone) {
      clauses.push('destination_zone = ?');
      params.push(filter.destinationZone);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM material_deliveries ${where} ORDER BY delivered_at DESC`)
      .all(...params) as unknown as DeliveryRow[];

    return rows.map((row) => this.mapRow(row));
  }

  public findRecent(limit: number): MaterialDelivery[] {
    const rows = this.db
      .prepare('SELECT * FROM material_deliveries ORDER BY delivered_at DESC LIMIT ?')
      .all(limit) as unknown as DeliveryRow[];
    return rows.map((row) => this.mapRow(row));
  }

  private mapRow(row: DeliveryRow): MaterialDelivery {
    return {
      id: row.id,
      vehicleId: row.vehicle_id,
      vehicleName: row.vehicle_name,
      materialType: row.material_type as MaterialType,
      quantityTons: row.quantity_tons,
      originZone: row.origin_zone,
      destinationZone: row.destination_zone,
      deliveredAt: row.delivered_at
    };
  }
}
