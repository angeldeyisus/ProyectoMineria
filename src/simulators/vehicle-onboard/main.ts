import { loadServiceConfig } from '../../shared/config/ServiceConfig';
import { isVehicleIdentity } from '../../shared/security/SecurityPolicy';
import { MINE_ROUTES } from '../../shared/domain/value-objects/MineTopology';
import { ConsoleLogger } from '../../shared/infrastructure/logging/ConsoleLogger';
import { MvtsSecurityConfig } from '../../shared/security/SecurityConfig';
import { HaulTruckAgent, HaulTruckProfile } from './HaulTruckAgent';

export interface RunningVehicleSimulators {
  stop(): Promise<void>;
}

const FLEET_PROFILES: readonly HaulTruckProfile[] = [
  {
    id: 'CAM-01',
    name: 'Haul CAT 797F #01',
    model: 'CAT 797F (363t)',
    route: MINE_ROUTES[0], // Tajo Norte -> Intersección Central -> Planta (COBRE)
    cruiseSpeedKmh: 30,
    initialProgressIndex: 0
  },
  {
    id: 'CAM-02',
    name: 'Haul Komatsu 930E #02',
    model: 'Komatsu 930E (290t)',
    route: MINE_ROUTES[1], // Banco Oeste -> Intersección Central -> Planta (ORO)
    cruiseSpeedKmh: 32,
    initialProgressIndex: 0
  },
  {
    id: 'CAM-03',
    name: 'Haul CAT 793D #03',
    model: 'CAT 793D (240t)',
    route: MINE_ROUTES[2], // Tajo Sur -> Intersección Central -> Planta (HIERRO)
    cruiseSpeedKmh: 28,
    initialProgressIndex: 1
  },
  {
    id: 'CAM-04',
    name: 'Haul Liebherr T284 #04',
    model: 'Liebherr T284 (363t)',
    route: MINE_ROUTES[3], // Tajo Norte -> Planta Directa (PLATA)
    cruiseSpeedKmh: 33,
    initialProgressIndex: 1
  },
  {
    id: 'CAM-05',
    name: 'Haul CAT 797F #05',
    model: 'CAT 797F (363t)',
    route: MINE_ROUTES[4], // Banco Oeste -> Intersección Central -> Botadero (ESTERIL)
    cruiseSpeedKmh: 29,
    initialProgressIndex: 0
  },
  {
    id: 'CAM-06',
    name: 'Haul Komatsu 930E #06',
    model: 'Komatsu 930E (290t)',
    route: MINE_ROUTES[5], // Tajo Sur -> Botadero Este (ESTERIL)
    cruiseSpeedKmh: 31,
    initialProgressIndex: 1
  }
];

export async function startVehicleSimulators(options?: {
  mqttUrl?: string;
  vehicleGrpcAddress?: string;
  onlyId?: string;
  security?: MvtsSecurityConfig;
}): Promise<RunningVehicleSimulators> {
  const config = loadServiceConfig();
  const mqttUrl = options?.mqttUrl ?? config.mqtt.url;
  const grpcAddr =
    options?.vehicleGrpcAddress ??
    `${config.vehicleManager.grpcHost}:${config.vehicleManager.grpcPort}`;
  const security = options?.security ?? config.security;
  const logger = new ConsoleLogger('Dispositivos-Vehiculos');

  const selected = FLEET_PROFILES.filter((p) => !options?.onlyId || p.id === options.onlyId);
  const agents = selected.map((profile) => {
    if (!isVehicleIdentity(profile.id)) throw new Error(`Camión sin identidad registrada: ${profile.id}`);
    return new HaulTruckAgent(profile, mqttUrl, grpcAddr, logger, security);
  });

  await Promise.all(agents.map((a) => a.start()));
  logger.info(`Flota simulada iniciada (${agents.length} dispositivos a bordo)`, {
    ids: selected.map((s) => s.id),
    mqttUrl: security?.mode === 'secure' ? mqttUrl.replace(/^mqtt:\/\//, 'mqtts://') : mqttUrl,
    grpcAddr
  });

  return {
    stop: async () => {
      await Promise.all(agents.map((a) => a.stop()));
    }
  };
}

if (require.main === module) {
  const idArg = process.argv.find((a) => a.startsWith('--id='))?.split('=')[1];
  startVehicleSimulators({ onlyId: idArg })
    .then((running) => {
      const shutdown = async (): Promise<void> => {
        await running.stop();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Error iniciando simuladores de vehículos:', err);
      process.exit(1);
    });
}
