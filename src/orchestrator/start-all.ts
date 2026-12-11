import { ChildProcess, spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { loadServiceConfig } from '../shared/config/ServiceConfig';
import { assertSecurityPreflight, loadSecurityConfig } from '../shared/security/SecurityConfig';
import { loadWebCredentials } from '../shared/security/WebAuth';

interface NodeLaunchSpec {
  readonly name: string;
  readonly entryScript: string;
  readonly waitForPort?: number;
}

function waitForTcpPort(port: number, host = '127.0.0.1', timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = (): void => {
      const socket = net.createConnection({ host, port });
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - started >= timeoutMs) {
          reject(new Error(`Timeout esperando puerto ${host}:${port}`));
        } else {
          setTimeout(attempt, 200);
        }
      });
    };
    attempt();
  });
}

/**
 * Orquestador de desarrollo/demostración:
 * Lanza cada componente distribuido MVTS en su propio proceso independiente del SO,
 * garantizando comunicación real por red (MQTT, Sockets TCP, gRPC, WebSockets y REST).
 */
async function main(): Promise<void> {
  const security = loadSecurityConfig();
  if (security.mode === 'demo') {
    if (process.env.MVTS_ALLOW_INSECURE_DEMO !== '1') {
      throw new Error(
        'El modo demo utiliza canales sin cifrar y requiere consentimiento explícito: ' +
        'MVTS_ALLOW_INSECURE_DEMO=1. No expongas estos puertos en una red no confiable.'
      );
    }
    console.warn('[MVTS] MODO DEMO INSEGURO: no usar en redes no confiables.');
  } else {
    assertSecurityPreflight(security);
    loadWebCredentials();
    console.log('[MVTS] MODO SEGURO: mTLS (MQTT/TCP/gRPC), HTTPS/WSS y control de roles.');
  }
  const config = loadServiceConfig();
  const rootDir = path.resolve(__dirname, '../..');
  const tsxCli = path.join(rootDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');

  const childEnv = {
    ...process.env,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, '--no-warnings=ExperimentalWarning'].filter(Boolean).join(' ')
  };

  const children: ChildProcess[] = [];

  const spawnNode = (spec: NodeLaunchSpec): ChildProcess => {
    const child = spawn(
      process.execPath,
      ['--no-warnings=ExperimentalWarning', tsxCli, path.join(rootDir, spec.entryScript)],
      {
        cwd: rootDir,
        env: childEnv,
        stdio: 'inherit'
      }
    );
    children.push(child);
    child.on('exit', (code) => {
      if (code !== null && code !== 0) {
        console.error(`[MVTS-Orchestrator] Nodo ${spec.name} terminó con código ${code}`);
      }
    });
    return child;
  };

  const shutdownAll = (): void => {
    console.log('\n[MVTS-Orchestrator] Deteniendo todos los nodos distribuidos...');
    for (const child of children) {
      if (!child.killed) {
        child.kill('SIGTERM');
      }
    }
    setTimeout(() => process.exit(0), 600);
  };

  process.on('SIGINT', shutdownAll);
  process.on('SIGTERM', shutdownAll);
  process.on('exit', () => {
    for (const child of children) {
      if (!child.killed) child.kill();
    }
  });

  console.log('=========================================================================');
  console.log('  MVTS - Map View Traffic System (Sistema Distribuido Minero)');
  console.log('  Iniciando 9 procesos independientes (MQTT, TCP, gRPC, WS, REST)');
  console.log('=========================================================================');

  // Fase 1: Broker MQTT
  spawnNode({
    name: 'MQTT-Broker',
    entryScript: 'src/infrastructure-nodes/mqtt-broker/main.ts',
    waitForPort: config.mqtt.port
  });
  await waitForTcpPort(config.mqtt.port);

  // Fase 2: arrancar uno por uno. Todos inicializan el mismo SQLite y el
  // PRAGMA journal_mode/semillas requieren acceso exclusivo al abrir.
  const backendSpecs: NodeLaunchSpec[] = [
    {
      name: 'Gestor-Vehiculos',
      entryScript: 'src/services/vehicle-manager/main.ts',
      waitForPort: config.vehicleManager.httpPort
    },
    {
      name: 'Gestor-Semaforos',
      entryScript: 'src/services/traffic-light-manager/main.ts',
      waitForPort: config.trafficLightManager.httpPort
    },
    {
      name: 'Motor-Congestiones',
      entryScript: 'src/services/congestion-engine/main.ts',
      waitForPort: config.congestionEngine.httpWsPort
    },
    {
      name: 'Generador-Reportes',
      entryScript: 'src/services/report-generator/main.ts',
      waitForPort: config.reportGenerator.httpPort
    }
  ];
  for (const spec of backendSpecs) {
    spawnNode(spec);
    await waitForTcpPort(spec.waitForPort!);
  }

  // Fase 3: Simuladores de campo + Servidores web (Centro de Control y Visor Gerencial)
  const edgeSpecs: NodeLaunchSpec[] = [
    {
      name: 'Sim-Semaforos-TCP',
      entryScript: 'src/simulators/traffic-light-controller/main.ts'
    },
    {
      name: 'Sim-Vehiculos-MQTT-gRPC',
      entryScript: 'src/simulators/vehicle-onboard/main.ts'
    },
    {
      name: 'Web-Centro-Control',
      entryScript: 'src/web-servers/control-center/main.ts',
      waitForPort: config.webApps.controlCenterPort
    },
    {
      name: 'Web-Visor-Gerencial',
      entryScript: 'src/web-servers/managerial-viewer/main.ts',
      waitForPort: config.webApps.managerialViewerPort
    }
  ];
  for (const spec of edgeSpecs) spawnNode(spec);
  await Promise.all(edgeSpecs.filter((s) => s.waitForPort).map((s) => waitForTcpPort(s.waitForPort!)));

  console.log('\n=========================================================================');
  console.log('  SISTEMA MVTS OPERATIVO (9 PROCESOS DISTRIBUIDOS ACTIVOS)');
  console.log(`  • Centro de Control (PC Operador): ${security.mode === 'secure' ? 'https' : 'http'}://localhost:${config.webApps.controlCenterPort}`);
  console.log(`  • Dispositivo Gerencial (Reportes): ${security.mode === 'secure' ? 'https' : 'http'}://localhost:${config.webApps.managerialViewerPort}`);
  console.log(`  • Broker MQTT (Pub/Sub):            ${security.mode === 'secure' ? 'mqtts' : 'mqtt'}://localhost:${config.mqtt.port}`);
  console.log(`  • Controladores Semáforo (TCP):     ${security.mode === 'secure' ? 'tls' : 'tcp'}://localhost:${config.trafficLightManager.tcpPort}`);
  console.log(`  • Gestor Vehículos (REST / gRPC):   :${config.vehicleManager.httpPort} / :${config.vehicleManager.grpcPort}`);
  console.log(`  • Gestor Semáforos (REST / gRPC):   :${config.trafficLightManager.httpPort} / :${config.trafficLightManager.grpcPort}`);
  console.log(`  • Motor Congestiones (REST + WS):   :${config.congestionEngine.httpWsPort} (${security.mode === 'secure' ? 'wss' : 'ws'}://.../ws)`);
  console.log(`  • Generador Reportes (REST):        :${config.reportGenerator.httpPort}`);
  console.log('  Presiona Ctrl+C para detener todos los nodos.');
  console.log('=========================================================================\n');
}

main().catch((err) => {
  console.error('[MVTS-Orchestrator] Fallo en arranque:', err);
  process.exit(1);
});
