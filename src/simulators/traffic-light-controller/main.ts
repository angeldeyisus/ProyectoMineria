import { loadServiceConfig } from '../../shared/config/ServiceConfig';
import { TrafficLightColor } from '../../shared/domain/entities/TrafficLight';
import { MINE_NODES } from '../../shared/domain/value-objects/MineTopology';
import { ConsoleLogger } from '../../shared/infrastructure/logging/ConsoleLogger';
import { loadSecurityConfig, MvtsSecurityConfig } from '../../shared/security/SecurityConfig';
import { TrafficLightCycleConfig, TrafficLightFirmware } from './TrafficLightFirmware';

export interface RunningLightControllers {
  stop(): void;
}

const CYCLE_PROFILES: Record<string, TrafficLightCycleConfig> = {
  'SEM-01': { greenDurationMs: 13_000, yellowDurationMs: 2_500, redDurationMs: 11_000, initialColor: 'GREEN' },
  // Intersección Central: ciclo rojo ligeramente más prolongado para reflejar congestiones realistas
  'SEM-02': { greenDurationMs: 11_000, yellowDurationMs: 2_500, redDurationMs: 16_000, initialColor: 'RED' },
  'SEM-03': { greenDurationMs: 14_000, yellowDurationMs: 2_500, redDurationMs: 10_000, initialColor: 'GREEN' },
  'SEM-04': { greenDurationMs: 12_000, yellowDurationMs: 2_500, redDurationMs: 13_000, initialColor: 'RED' },
  'SEM-05': { greenDurationMs: 15_000, yellowDurationMs: 2_500, redDurationMs: 10_000, initialColor: 'GREEN' }
};

export function startTrafficLightControllers(options?: {
  tcpHost?: string;
  tcpPort?: number;
  onlyId?: string;
  security?: MvtsSecurityConfig;
}): RunningLightControllers {
  const config = loadServiceConfig();
  const security = options?.security ?? config.security ?? loadSecurityConfig();
  const host = options?.tcpHost ?? process.env.MVTS_LIGHT_TCP_HOST ?? '127.0.0.1';
  const port = options?.tcpPort ?? config.trafficLightManager.tcpPort;
  const logger = new ConsoleLogger('Controladores-Semaforos');

  const intersections = MINE_NODES.filter(
    (node) => node.trafficLightId && (!options?.onlyId || node.trafficLightId === options.onlyId)
  );

  const controllers = intersections.map((node, index) => {
    const id = node.trafficLightId!;
    const fallbackColor: TrafficLightColor = index % 2 === 0 ? 'GREEN' : 'RED';
    const profile = CYCLE_PROFILES[id] ?? {
      greenDurationMs: 12_000,
      yellowDurationMs: 2_500,
      redDurationMs: 12_000,
      initialColor: fallbackColor
    };
    const fw = new TrafficLightFirmware(id, node, host, port, profile, logger, { security });
    fw.start();
    return fw;
  });

  const scheme = security.mode === 'secure' ? 'tcps' : 'tcp';
  logger.info(`Iniciados ${controllers.length} controladores de semáforo por TCP`, {
    ids: intersections.map((i) => i.trafficLightId),
    target: `${scheme}://${host}:${port}`,
    securityMode: security.mode
  });

  return {
    stop: () => {
      for (const c of controllers) c.stop();
    }
  };
}

if (require.main === module) {
  const idArg = process.argv.find((a) => a.startsWith('--id='))?.split('=')[1];
  const running = startTrafficLightControllers({ onlyId: idArg });
  const shutdown = (): void => {
    running.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
