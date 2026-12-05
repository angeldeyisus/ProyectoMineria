import type { DatabaseSync } from 'node:sqlite';
import {
  TrafficLight,
  TrafficLightColor,
  TrafficLightControlMode,
  TrafficLightStateChange
} from '../../domain/entities/TrafficLight';
import { ITrafficLightReader, ITrafficLightWriter } from '../../domain/ports/ITrafficLightRepository';

interface TrafficLightRow {
  id: string;
  name: string;
  zone: string;
  node_id: string;
  x: number;
  y: number;
  latitude: number;
  longitude: number;
  color: string;
  control_mode: string;
  connected: number;
  queued_vehicles_sensor: number;
  last_changed_by: string;
  last_change_reason: string;
  updated_at: string;
}

interface TrafficLightHistoryRow {
  id: string;
  traffic_light_id: string;
  previous_color: string;
  new_color: string;
  control_mode: string;
  changed_by: string;
  reason: string;
  changed_at: string;
}

export class SqliteTrafficLightRepository implements ITrafficLightReader, ITrafficLightWriter {
  constructor(private readonly db: DatabaseSync) {}

  public findAll(): TrafficLight[] {
    const rows = this.db.prepare('SELECT * FROM traffic_lights ORDER BY id ASC').all() as unknown as TrafficLightRow[];
    return rows.map((r) => this.mapRow(r));
  }

  public findById(id: string): TrafficLight | undefined {
    const row = this.db
      .prepare('SELECT * FROM traffic_lights WHERE id = ?')
      .get(id) as unknown as TrafficLightRow | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  public findHistory(trafficLightId?: string, limit = 50): TrafficLightStateChange[] {
    const rows = (
      trafficLightId
        ? this.db
            .prepare('SELECT * FROM traffic_light_history WHERE traffic_light_id = ? ORDER BY changed_at DESC LIMIT ?')
            .all(trafficLightId, limit)
        : this.db.prepare('SELECT * FROM traffic_light_history ORDER BY changed_at DESC LIMIT ?').all(limit)
    ) as unknown as TrafficLightHistoryRow[];

    return rows.map((r) => ({
      id: r.id,
      trafficLightId: r.traffic_light_id,
      previousColor: r.previous_color as TrafficLightColor,
      newColor: r.new_color as TrafficLightColor,
      controlMode: r.control_mode as TrafficLightControlMode,
      changedBy: r.changed_by,
      reason: r.reason,
      changedAt: r.changed_at
    }));
  }

  public upsert(trafficLight: TrafficLight): void {
    this.db
      .prepare(
        `INSERT INTO traffic_lights (
          id, name, zone, node_id, x, y, latitude, longitude,
          color, control_mode, connected, queued_vehicles_sensor,
          last_changed_by, last_change_reason, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          zone = excluded.zone,
          node_id = excluded.node_id,
          x = excluded.x,
          y = excluded.y,
          latitude = excluded.latitude,
          longitude = excluded.longitude,
          color = excluded.color,
          control_mode = excluded.control_mode,
          connected = excluded.connected,
          queued_vehicles_sensor = excluded.queued_vehicles_sensor,
          last_changed_by = excluded.last_changed_by,
          last_change_reason = excluded.last_change_reason,
          updated_at = excluded.updated_at`
      )
      .run(
        trafficLight.id,
        trafficLight.name,
        trafficLight.zone,
        trafficLight.nodeId,
        trafficLight.coordinates.x,
        trafficLight.coordinates.y,
        trafficLight.coordinates.latitude,
        trafficLight.coordinates.longitude,
        trafficLight.color,
        trafficLight.controlMode,
        trafficLight.connected ? 1 : 0,
        trafficLight.queuedVehiclesSensor,
        trafficLight.lastChangedBy,
        trafficLight.lastChangeReason,
        trafficLight.updatedAt
      );
  }

  public setConnectionStatus(id: string, connected: boolean, updatedAt: string): void {
    this.db
      .prepare('UPDATE traffic_lights SET connected = ?, updated_at = ? WHERE id = ?')
      .run(connected ? 1 : 0, updatedAt, id);
  }

  public recordStateChange(change: TrafficLightStateChange): void {
    this.db
      .prepare(
        `INSERT INTO traffic_light_history (
          id, traffic_light_id, previous_color, new_color,
          control_mode, changed_by, reason, changed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        change.id,
        change.trafficLightId,
        change.previousColor,
        change.newColor,
        change.controlMode,
        change.changedBy,
        change.reason,
        change.changedAt
      );
  }

  private mapRow(row: TrafficLightRow): TrafficLight {
    return {
      id: row.id,
      name: row.name,
      zone: row.zone,
      nodeId: row.node_id,
      coordinates: {
        x: row.x,
        y: row.y,
        latitude: row.latitude,
        longitude: row.longitude
      },
      color: row.color as TrafficLightColor,
      controlMode: row.control_mode as TrafficLightControlMode,
      connected: row.connected === 1,
      queuedVehiclesSensor: row.queued_vehicles_sensor,
      lastChangedBy: row.last_changed_by,
      lastChangeReason: row.last_change_reason,
      updatedAt: row.updated_at
    };
  }
}
