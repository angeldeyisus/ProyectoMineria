import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { determineMiningShift, getSpanishDayOfWeek } from '../../domain/entities/CongestionEvent';
import { ALL_MATERIAL_TYPES, MaterialType } from '../../domain/entities/MaterialDelivery';
import { MINE_NODES } from '../../domain/value-objects/MineTopology';

interface NodeSqliteModule {
  DatabaseSync: typeof DatabaseSyncType;
}

function getNodeSqlite(): NodeSqliteModule {
  const builtinLoader = (process as unknown as { getBuiltinModule?: (id: string) => unknown })
    .getBuiltinModule;
  if (builtinLoader) {
    const mod = builtinLoader('node:sqlite') as NodeSqliteModule | undefined;
    if (mod) return mod;
  }
  // Fallback estándar en CommonJS
  const specifier = ['node', 'sqlite'].join(':');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(specifier) as NodeSqliteModule;
}

/**
 * Inicializa la conexión SQLite compartida por los servicios MVTS en modo WAL
 * (Write-Ahead Logging) para permitir lecturas y escrituras concurrentes seguras
 * entre múltiples procesos distribuidos del Servidor Central MVTS.
 */
export function openMvtsDatabase(dbPath: string, options?: { seedHistory?: boolean }): DatabaseSyncType {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const { DatabaseSync } = getNodeSqlite();
  const db = new DatabaseSync(dbPath);

  // Debe establecerse antes de solicitar WAL: varios procesos pueden abrir
  // la base al mismo tiempo y journal_mode también necesita un lock de escritura.
  db.exec('PRAGMA busy_timeout = 8000;');
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');

  initializeSchema(db);
  seedTrafficLights(db);

  if (options?.seedHistory !== false) {
    seedHistoricalAnalyticsIfEmpty(db);
  }

  return db;
}

function initializeSchema(db: DatabaseSyncType): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS vehicles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      model TEXT NOT NULL,
      x REAL NOT NULL,
      y REAL NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      speed_kmh REAL NOT NULL,
      heading_deg REAL NOT NULL,
      status TEXT NOT NULL,
      current_zone TEXT NOT NULL,
      current_route_id TEXT NOT NULL,
      next_traffic_light_id TEXT,
      material_type TEXT NOT NULL,
      current_load_tons REAL NOT NULL,
      trip_direction TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS vehicle_positions_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vehicle_id TEXT NOT NULL,
      x REAL NOT NULL,
      y REAL NOT NULL,
      speed_kmh REAL NOT NULL,
      status TEXT NOT NULL,
      current_zone TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_veh_hist_vehicle_time
      ON vehicle_positions_history(vehicle_id, recorded_at);

    CREATE TABLE IF NOT EXISTS traffic_lights (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      zone TEXT NOT NULL,
      node_id TEXT NOT NULL,
      x REAL NOT NULL,
      y REAL NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      color TEXT NOT NULL,
      control_mode TEXT NOT NULL,
      connected INTEGER NOT NULL DEFAULT 0,
      queued_vehicles_sensor INTEGER NOT NULL DEFAULT 0,
      last_changed_by TEXT NOT NULL,
      last_change_reason TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS traffic_light_history (
      id TEXT PRIMARY KEY,
      traffic_light_id TEXT NOT NULL,
      previous_color TEXT NOT NULL,
      new_color TEXT NOT NULL,
      control_mode TEXT NOT NULL,
      changed_by TEXT NOT NULL,
      reason TEXT NOT NULL,
      changed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tl_hist_light_time
      ON traffic_light_history(traffic_light_id, changed_at);

    CREATE TABLE IF NOT EXISTS material_deliveries (
      id TEXT PRIMARY KEY,
      vehicle_id TEXT NOT NULL,
      vehicle_name TEXT NOT NULL,
      material_type TEXT NOT NULL,
      quantity_tons REAL NOT NULL,
      origin_zone TEXT NOT NULL,
      destination_zone TEXT NOT NULL,
      delivered_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_deliveries_time
      ON material_deliveries(delivered_at);
    CREATE INDEX IF NOT EXISTS idx_deliveries_material
      ON material_deliveries(material_type);

    CREATE TABLE IF NOT EXISTS congestion_events (
      id TEXT PRIMARY KEY,
      zone TEXT NOT NULL,
      traffic_light_id TEXT,
      severity TEXT NOT NULL,
      status TEXT NOT NULL,
      vehicle_count INTEGER NOT NULL,
      vehicle_ids_json TEXT NOT NULL,
      average_speed_kmh REAL NOT NULL,
      estimated_delay_sec INTEGER NOT NULL,
      detection_strategy TEXT NOT NULL,
      conditions_json TEXT NOT NULL,
      detected_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_congestion_status_time
      ON congestion_events(status, detected_at);
    CREATE INDEX IF NOT EXISTS idx_congestion_zone
      ON congestion_events(zone);
  `);
}

function seedTrafficLights(db: DatabaseSyncType): void {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO traffic_lights (
      id, name, zone, node_id, x, y, latitude, longitude,
      color, control_mode, connected, queued_vehicles_sensor,
      last_changed_by, last_change_reason, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const intersections = MINE_NODES.filter((node) => node.trafficLightId);
  intersections.forEach((node, index) => {
    const initialColor = index % 2 === 0 ? 'GREEN' : 'RED';
    stmt.run(
      node.trafficLightId!,
      node.name,
      node.zone,
      node.id,
      node.coordinates.x,
      node.coordinates.y,
      node.coordinates.latitude,
      node.coordinates.longitude,
      initialColor,
      'AUTO',
      0,
      0,
      'SYSTEM_INIT',
      'Inicialización de topología minera',
      now
    );
  });
}

function seedHistoricalAnalyticsIfEmpty(db: DatabaseSyncType): void {
  const deliveryCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM material_deliveries').get() as { cnt: number };
  if (deliveryCountRow.cnt === 0) {
    seedHistoricalDeliveries(db);
  }

  const congestionCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM congestion_events').get() as { cnt: number };
  if (congestionCountRow.cnt === 0) {
    seedHistoricalCongestions(db);
  }
}

function seedHistoricalDeliveries(db: DatabaseSyncType): void {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO material_deliveries (
      id, vehicle_id, vehicle_name, material_type, quantity_tons,
      origin_zone, destination_zone, delivered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const vehicles = [
    { id: 'CAM-01', name: 'Haul CAT 797F #01', origin: 'Tajo Norte', dest: 'Planta Chancadora' },
    { id: 'CAM-02', name: 'Haul Komatsu 930E #02', origin: 'Banco Oeste', dest: 'Planta Chancadora' },
    { id: 'CAM-03', name: 'Haul CAT 793D #03', origin: 'Tajo Sur', dest: 'Planta Chancadora' },
    { id: 'CAM-04', name: 'Haul Liebherr T284 #04', origin: 'Tajo Norte', dest: 'Planta Chancadora' },
    { id: 'CAM-05', name: 'Haul CAT 797F #05', origin: 'Banco Oeste', dest: 'Botadero Este' },
    { id: 'CAM-06', name: 'Haul Komatsu 930E #06', origin: 'Tajo Sur', dest: 'Botadero Este' }
  ];

  const now = Date.now();
  const msPerDay = 86_400_000;

  db.exec('BEGIN');
  try {
    // 28 días de historia determinista para reportes de día, semana y mes
    for (let dayOffset = 0; dayOffset < 28; dayOffset++) {
      const tripsToday = dayOffset === 0 ? 5 : 4 + (dayOffset % 3);
      for (let t = 0; t < tripsToday; t++) {
        const vehicle = vehicles[(dayOffset + t) % vehicles.length];
        const material: MaterialType =
          vehicle.dest === 'Botadero Este'
            ? 'ESTERIL'
            : ALL_MATERIAL_TYPES[(dayOffset + t) % 4];
        const baseTons = material === 'ESTERIL' ? 235 : material === 'HIERRO' ? 225 : material === 'COBRE' ? 205 : 170;
        const variation = ((dayOffset * 13 + t * 7) % 35) - 10;
        const tons = Math.round((baseTons + variation) * 10) / 10;

        const hoursAgo = dayOffset === 0 ? Math.max(0.4, (t + 1) * 1.1) : 2 + t * 3.5;
        const deliveredDate = new Date(now - dayOffset * msPerDay - hoursAgo * 3_600_000);

        insert.run(
          `SEED-DEL-${dayOffset}-${t}`,
          vehicle.id,
          vehicle.name,
          material,
          tons,
          vehicle.origin,
          vehicle.dest,
          deliveredDate.toISOString()
        );
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function seedHistoricalCongestions(db: DatabaseSyncType): void {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO congestion_events (
      id, zone, traffic_light_id, severity, status, vehicle_count,
      vehicle_ids_json, average_speed_kmh, estimated_delay_sec,
      detection_strategy, conditions_json, detected_at, resolved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const scenarios = [
    {
      zone: 'Intersección Central',
      lightId: 'SEM-02',
      severity: 'HIGH',
      count: 3,
      vehicles: ['CAM-01', 'CAM-02', 'CAM-05'],
      speed: 2.1,
      delay: 145,
      slope: 6.5,
      strategy: 'RedLightQueueStrategy',
      cause: 'Confluencia de 3 rutas principales durante ciclo ROJO prolongado en SEM-02',
      rec: 'Extender ventana VERDE en SEM-02 (+15s) durante cambios de turno de mañana'
    },
    {
      zone: 'Acceso Planta',
      lightId: 'SEM-04',
      severity: 'MEDIUM',
      count: 2,
      vehicles: ['CAM-01', 'CAM-03'],
      speed: 4.3,
      delay: 85,
      slope: 7.0,
      strategy: 'ZoneSpeedClusterStrategy',
      cause: 'Acumulación de camiones cargados ascendiendo Troncal Planta (pendiente 7%)',
      rec: 'Escalonar despacho desde Tajo Norte y Tajo Sur con separación mínima de 90s'
    },
    {
      zone: 'Rampa Norte',
      lightId: 'SEM-01',
      severity: 'MEDIUM',
      count: 2,
      vehicles: ['CAM-01', 'CAM-04'],
      speed: 5.0,
      delay: 70,
      slope: 8.5,
      strategy: 'RedLightQueueStrategy',
      cause: 'Pendiente pronunciada (8.5%) combinada con detención en semáforo SEM-01',
      rec: 'Priorizar ola verde ascendente para camiones cargados en Rampa Norte'
    },
    {
      zone: 'Intersección Central',
      lightId: 'SEM-02',
      severity: 'CRITICAL',
      count: 4,
      vehicles: ['CAM-01', 'CAM-02', 'CAM-03', 'CAM-05'],
      speed: 0.8,
      delay: 240,
      slope: 6.5,
      strategy: 'RedLightQueueStrategy',
      cause: 'Saturación simultánea en horario pico de despacho por bloqueo en SEM-02',
      rec: 'Activar protocolo de control manual preventivo desde Centro de Control en horario pico'
    },
    {
      zone: 'Rampa Sur',
      lightId: 'SEM-03',
      severity: 'LOW',
      count: 2,
      vehicles: ['CAM-03', 'CAM-06'],
      speed: 6.8,
      delay: 50,
      slope: 9.2,
      strategy: 'ZoneSpeedClusterStrategy',
      cause: 'Reducción de velocidad en rampa de 9.2% con doble convoy de hierro y estéril',
      rec: 'Separar salidas de mineral pesado y estéril en Tajo Sur'
    }
  ] as const;

  const now = Date.now();
  const msPerDay = 86_400_000;

  db.exec('BEGIN');
  try {
    for (let i = 0; i < 14; i++) {
      const sc = scenarios[i % scenarios.length];
      const daysAgo = Math.floor(i * 1.8);
      const detectedDate = new Date(now - daysAgo * msPerDay - ((i % 4) * 2 + 1) * 3_600_000);
      const resolvedDate = new Date(detectedDate.getTime() + sc.delay * 1000);

      const conditions = {
        trafficLightColor: sc.strategy === 'RedLightQueueStrategy' ? 'RED' : 'YELLOW',
        trafficLightMode: 'AUTO',
        roadSlopePercent: sc.slope,
        shift: determineMiningShift(detectedDate),
        hourOfDay: detectedDate.getHours(),
        dayOfWeek: getSpanishDayOfWeek(detectedDate),
        primaryCause: sc.cause,
        preventiveRecommendation: sc.rec
      };

      insert.run(
        `SEED-CONG-${i + 1}`,
        sc.zone,
        sc.lightId,
        sc.severity,
        'RESOLVED',
        sc.count,
        JSON.stringify(sc.vehicles),
        sc.speed,
        sc.delay,
        sc.strategy,
        JSON.stringify(conditions),
        detectedDate.toISOString(),
        resolvedDate.toISOString()
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
