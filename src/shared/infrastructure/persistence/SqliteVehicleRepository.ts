import type { DatabaseSync } from 'node:sqlite';
import { MaterialType } from '../../domain/entities/MaterialDelivery';
import { Vehicle, VehicleStatus } from '../../domain/entities/Vehicle';
import { IVehicleReader, IVehicleWriter } from '../../domain/ports/IVehicleRepository';

interface VehicleRow {
  id: string;
  name: string;
  model: string;
  x: number;
  y: number;
  latitude: number;
  longitude: number;
  speed_kmh: number;
  heading_deg: number;
  status: string;
  current_zone: string;
  current_route_id: string;
  next_traffic_light_id: string | null;
  material_type: string;
  current_load_tons: number;
  trip_direction: string;
  updated_at: string;
}

export class SqliteVehicleRepository implements IVehicleReader, IVehicleWriter {
  constructor(private readonly db: DatabaseSync) {}

  public findAll(): Vehicle[] {
    const rows = this.db.prepare('SELECT * FROM vehicles ORDER BY id ASC').all() as unknown as VehicleRow[];
    return rows.map((row) => this.mapRow(row));
  }

  public findById(vehicleId: string): Vehicle | undefined {
    const row = this.db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId) as unknown as VehicleRow | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  public upsert(vehicle: Vehicle): void {
    this.db
      .prepare(
        `INSERT INTO vehicles (
          id, name, model, x, y, latitude, longitude, speed_kmh, heading_deg,
          status, current_zone, current_route_id, next_traffic_light_id,
          material_type, current_load_tons, trip_direction, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          model = excluded.model,
          x = excluded.x,
          y = excluded.y,
          latitude = excluded.latitude,
          longitude = excluded.longitude,
          speed_kmh = excluded.speed_kmh,
          heading_deg = excluded.heading_deg,
          status = excluded.status,
          current_zone = excluded.current_zone,
          current_route_id = excluded.current_route_id,
          next_traffic_light_id = excluded.next_traffic_light_id,
          material_type = excluded.material_type,
          current_load_tons = excluded.current_load_tons,
          trip_direction = excluded.trip_direction,
          updated_at = excluded.updated_at`
      )
      .run(
        vehicle.id,
        vehicle.name,
        vehicle.model,
        vehicle.coordinates.x,
        vehicle.coordinates.y,
        vehicle.coordinates.latitude,
        vehicle.coordinates.longitude,
        vehicle.speedKmh,
        vehicle.headingDeg,
        vehicle.status,
        vehicle.currentZone,
        vehicle.currentRouteId,
        vehicle.nextTrafficLightId,
        vehicle.materialType,
        vehicle.currentLoadTons,
        vehicle.tripDirection,
        vehicle.updatedAt
      );
  }

  public updateStatus(vehicleId: string, status: VehicleStatus, updatedAt: string): void {
    this.db
      .prepare('UPDATE vehicles SET status = ?, speed_kmh = 0, updated_at = ? WHERE id = ?')
      .run(status, updatedAt, vehicleId);
  }

  public recordPositionHistory(vehicle: Vehicle): void {
    this.db
      .prepare(
        `INSERT INTO vehicle_positions_history (
          vehicle_id, x, y, speed_kmh, status, current_zone, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        vehicle.id,
        vehicle.coordinates.x,
        vehicle.coordinates.y,
        vehicle.speedKmh,
        vehicle.status,
        vehicle.currentZone,
        vehicle.updatedAt
      );
  }

  private mapRow(row: VehicleRow): Vehicle {
    return {
      id: row.id,
      name: row.name,
      model: row.model,
      coordinates: {
        x: row.x,
        y: row.y,
        latitude: row.latitude,
        longitude: row.longitude
      },
      speedKmh: row.speed_kmh,
      headingDeg: row.heading_deg,
      status: row.status as VehicleStatus,
      currentZone: row.current_zone,
      currentRouteId: row.current_route_id,
      nextTrafficLightId: row.next_traffic_light_id,
      materialType: row.material_type as MaterialType,
      currentLoadTons: row.current_load_tons,
      tripDirection: row.trip_direction as Vehicle['tripDirection'],
      updatedAt: row.updated_at
    };
  }
}
