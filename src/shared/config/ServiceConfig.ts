import path from 'node:path';
import { loadSecurityConfig, MvtsSecurityConfig } from '../security/SecurityConfig';

export interface MvtsServiceConfig {
  readonly dbPath: string;
  /** Opcional para conservar los tests existentes; los servicios usan loadSecurityConfig() por defecto. */
  readonly security?: MvtsSecurityConfig;
  readonly mqtt: {
    readonly host: string;
    readonly port: number;
    readonly url: string;
  };
  readonly vehicleManager: {
    readonly httpPort: number;
    readonly grpcHost: string;
    readonly grpcPort: number;
  };
  readonly trafficLightManager: {
    readonly httpPort: number;
    readonly tcpPort: number;
    readonly grpcHost: string;
    readonly grpcPort: number;
  };
  readonly congestionEngine: {
    readonly httpWsPort: number;
  };
  readonly reportGenerator: {
    readonly httpPort: number;
  };
  readonly webApps: {
    readonly controlCenterPort: number;
    readonly managerialViewerPort: number;
  };
}

export function loadServiceConfig(): MvtsServiceConfig {
  const projectRoot = path.resolve(__dirname, '../../..');
  const mqttHost = process.env.MVTS_MQTT_HOST ?? '127.0.0.1';
  const mqttPort = Number(process.env.MVTS_MQTT_PORT ?? 1883);

  return {
    dbPath: process.env.MVTS_DB_PATH ?? path.join(projectRoot, 'data', 'mvts.sqlite'),
    security: loadSecurityConfig(),
    mqtt: {
      host: mqttHost,
      port: mqttPort,
      url: `mqtt://${mqttHost}:${mqttPort}`
    },
    vehicleManager: {
      httpPort: Number(process.env.MVTS_VEHICLE_HTTP_PORT ?? 3001),
      grpcHost: process.env.MVTS_VEHICLE_GRPC_HOST ?? '127.0.0.1',
      grpcPort: Number(process.env.MVTS_VEHICLE_GRPC_PORT ?? 50051)
    },
    trafficLightManager: {
      httpPort: Number(process.env.MVTS_LIGHT_HTTP_PORT ?? 3002),
      tcpPort: Number(process.env.MVTS_LIGHT_TCP_PORT ?? 4000),
      grpcHost: process.env.MVTS_LIGHT_GRPC_HOST ?? '127.0.0.1',
      grpcPort: Number(process.env.MVTS_LIGHT_GRPC_PORT ?? 50052)
    },
    congestionEngine: {
      httpWsPort: Number(process.env.MVTS_CONGESTION_PORT ?? 3003)
    },
    reportGenerator: {
      httpPort: Number(process.env.MVTS_REPORT_PORT ?? 3004)
    },
    webApps: {
      controlCenterPort: Number(process.env.MVTS_CONTROL_WEB_PORT ?? 4100),
      managerialViewerPort: Number(process.env.MVTS_MANAGER_WEB_PORT ?? 4200)
    }
  };
}
