import type { DatabaseSync } from 'node:sqlite';
import {
  CongestionConditions,
  CongestionEvent,
  CongestionSeverity,
  CongestionStatus
} from '../../domain/entities/CongestionEvent';
import {
  CongestionFilter,
  ICongestionReader,
  ICongestionWriter
} from '../../domain/ports/ICongestionRepository';

interface CongestionRow {
  id: string;
  zone: string;
  traffic_light_id: string | null;
  severity: string;
  status: string;
  vehicle_count: number;
  vehicle_ids_json: string;
  average_speed_kmh: number;
  estimated_delay_sec: number;
  detection_strategy: string;
  conditions_json: string;
  detected_at: string;
  resolved_at: string | null;
}

export class SqliteCongestionRepository implements ICongestionWriter, ICongestionReader {
  constructor(private readonly db: DatabaseSync) {}

  public save(event: CongestionEvent): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO congestion_events (
          id, zone, traffic_light_id, severity, status, vehicle_count,
          vehicle_ids_json, average_speed_kmh, estimated_delay_sec,
          detection_strategy, conditions_json, detected_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.id,
        event.zone,
        event.trafficLightId,
        event.severity,
        event.status,
        event.vehicleCount,
        JSON.stringify(event.vehicleIds),
        event.averageSpeedKmh,
        event.estimatedDelaySec,
        event.detectionStrategy,
        JSON.stringify(event.conditions),
        event.detectedAt,
        event.resolvedAt
      );
  }

  public markResolved(id: string, resolvedAt: string): CongestionEvent | undefined {
    this.db
      .prepare("UPDATE congestion_events SET status = 'RESOLVED', resolved_at = ? WHERE id = ?")
      .run(resolvedAt, id);
    return this.findById(id);
  }

  public findById(id: string): CongestionEvent | undefined {
    const row = this.db
      .prepare('SELECT * FROM congestion_events WHERE id = ?')
      .get(id) as unknown as CongestionRow | undefined;
    return row ? this.mapRow(row) : undefined;
  }

  public findActive(): CongestionEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM congestion_events WHERE status = 'ACTIVE' ORDER BY detected_at DESC")
      .all() as unknown as CongestionRow[];
    return rows.map((row) => this.mapRow(row));
  }

  public findByFilter(filter?: CongestionFilter): CongestionEvent[] {
    const clauses: string[] = [];
    const params: string[] = [];

    if (filter?.fromIso) {
      clauses.push('detected_at >= ?');
      params.push(filter.fromIso);
    }
    if (filter?.toIso) {
      clauses.push('detected_at <= ?');
      params.push(filter.toIso);
    }
    if (filter?.zone) {
      clauses.push('zone = ?');
      params.push(filter.zone);
    }
    if (filter?.severity) {
      clauses.push('severity = ?');
      params.push(filter.severity);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM congestion_events ${where} ORDER BY detected_at DESC`)
      .all(...params) as unknown as CongestionRow[];

    return rows.map((row) => this.mapRow(row));
  }

  private mapRow(row: CongestionRow): CongestionEvent {
    return {
      id: row.id,
      zone: row.zone,
      trafficLightId: row.traffic_light_id,
      severity: row.severity as CongestionSeverity,
      status: row.status as CongestionStatus,
      vehicleCount: row.vehicle_count,
      vehicleIds: JSON.parse(row.vehicle_ids_json) as string[],
      averageSpeedKmh: row.average_speed_kmh,
      estimatedDelaySec: row.estimated_delay_sec,
      detectionStrategy: row.detection_strategy,
      conditions: JSON.parse(row.conditions_json) as CongestionConditions,
      detectedAt: row.detected_at,
      resolvedAt: row.resolved_at
    };
  }
}
