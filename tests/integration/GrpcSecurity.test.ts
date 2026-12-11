import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as grpc from '@grpc/grpc-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TrafficLightControlService } from '../../src/services/traffic-light-manager/application/TrafficLightControlService';
import { TrafficLightGrpcServer } from '../../src/services/traffic-light-manager/infrastructure/TrafficLightGrpcServer';
import { MaterialDeliveryService } from '../../src/services/vehicle-manager/application/MaterialDeliveryService';
import { VehicleTrackingService } from '../../src/services/vehicle-manager/application/VehicleTrackingService';
import { VehicleGrpcServer } from '../../src/services/vehicle-manager/infrastructure/VehicleGrpcServer';
import { ILogger } from '../../src/shared/domain/ports/ILogger';
import { loadMvtsGrpcPackage } from '../../src/shared/protocols/GrpcLoader';
import { GrpcSecurity, requireText } from '../../src/shared/security/GrpcSecurity';
import { loadSecurityConfig, readIdentityMaterials } from '../../src/shared/security/SecurityConfig';
import { MvtsIdentity, ServiceIdentity } from '../../src/shared/security/SecurityPolicy';

type UnaryFn = (
  req: Record<string, unknown>,
  opts: grpc.CallOptions,
  cb: (err: grpc.ServiceError | null, res: Record<string, unknown>) => void
) => void;
type AnyClient = grpc.Client & Record<string, UnaryFn>;

const silentLogger: ILogger = { info() {}, warn() {}, error() {}, debug() {} };
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mvts-grpc-sec-'));
const certsDir = path.join(tempDir, 'certs');
const rogueDir = path.join(tempDir, 'rogue');
const config = loadSecurityConfig({ MVTS_SECURITY_MODE: 'secure', MVTS_SECURITY_DIR: certsDir });

function generate(dir: string): void {
  const result = spawnSync(
    process.execPath,
    [path.resolve(__dirname, '../../scripts/setup-security.cjs'), `--dir=${dir}`],
    { encoding: 'utf8', timeout: 90_000 }
  );
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || 'Falló setup-security');
}

const recorded: Array<Record<string, unknown>> = [];
const lightOrders: Array<Record<string, unknown>> = [];

// Dobles de prueba de la capa de aplicación: aquí solo probamos el canal gRPC.
const deliveryService = {
  recordDelivery: async (input: Record<string, unknown>) => {
    recorded.push(input);
    return { id: 'DEL-TEST', quantityTons: input.quantityTons, materialType: input.materialType };
  }
} as unknown as MaterialDeliveryService;
const trackingService = { getAllVehicles: () => [] } as unknown as VehicleTrackingService;
const lightService = {
  changeLightState: async (input: Record<string, unknown>) => {
    lightOrders.push(input);
    return {
      trafficLight: { id: input.trafficLightId, color: input.targetColor, controlMode: 'MANUAL', updatedAt: 'now' },
      previousColor: 'GREEN',
      message: 'ok'
    };
  },
  getAllTrafficLights: () => []
} as unknown as TrafficLightControlService;

let vehicleServer: VehicleGrpcServer;
let lightServer: TrafficLightGrpcServer;
let vehicleAddr = '';
let lightAddr = '';
const clients: grpc.Client[] = [];

function vehicleClientAs(identity: MvtsIdentity, expected: ServiceIdentity = 'vehicle-manager'): AnyClient {
  const sec = GrpcSecurity.forIdentity(identity, config);
  const c = new (loadMvtsGrpcPackage().VehicleDeliveryService)(
    vehicleAddr, sec.channelCredentials(), sec.clientChannelOptions(expected)
  ) as unknown as AnyClient;
  clients.push(c);
  return c;
}

function lightClientAs(identity: MvtsIdentity): AnyClient {
  const sec = GrpcSecurity.forIdentity(identity, config);
  const c = new (loadMvtsGrpcPackage().TrafficLightControlService)(
    lightAddr, sec.channelCredentials(), sec.clientChannelOptions('traffic-light-manager')
  ) as unknown as AnyClient;
  clients.push(c);
  return c;
}

function call(client: AnyClient, method: string, req: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    client[method](req, { deadline: new Date(Date.now() + 3000) }, (err, res) => (err ? reject(err) : resolve(res)));
  });
}

async function expectStatus(promise: Promise<unknown>, code: grpc.status): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

function delivery(vehicleId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    delivery_id: `DEL-${vehicleId}`,
    vehicle_id: vehicleId,
    vehicle_name: `Camión ${vehicleId}`,
    material_type: 'COBRE',
    quantity_tons: 220,
    origin_zone: 'Tajo Norte',
    destination_zone: 'Planta Chancadora',
    delivered_at: new Date().toISOString(),
    ...overrides
  };
}

const lightOrder = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  traffic_light_id: 'SEM-02',
  target_color: 'RED',
  control_mode: 'MANUAL',
  requested_by: 'OPERADOR_TEST',
  reason: 'Prueba',
  ...overrides
});

describe('Seguridad del canal gRPC (mTLS + autorización por método)', () => {
  beforeAll(async () => {
    generate(certsDir);
    generate(rogueDir);
    vehicleServer = new VehicleGrpcServer(
      deliveryService, trackingService, silentLogger, GrpcSecurity.forIdentity('vehicle-manager', config)
    );
    lightServer = new TrafficLightGrpcServer(
      lightService, silentLogger, GrpcSecurity.forIdentity('traffic-light-manager', config)
    );
    vehicleAddr = `127.0.0.1:${await vehicleServer.start('127.0.0.1', 0)}`;
    lightAddr = `127.0.0.1:${await lightServer.start('127.0.0.1', 0)}`;
  }, 120_000);

  afterAll(async () => {
    clients.forEach((c) => c.close());
    await vehicleServer?.stop();
    await lightServer?.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('Entrega de material (camión → Gestor de Vehículos)', () => {
    it('acepta la entrega de un camión que reporta con su propia identidad', async () => {
      const res = await call(vehicleClientAs('CAM-01'), 'ReportMaterialDelivery', delivery('CAM-01'));
      expect(res.accepted).toBe(true);
      expect(recorded.at(-1)?.vehicleId).toBe('CAM-01');
    });

    it('rechaza (PERMISSION_DENIED) un camión que reporta a nombre de otro', async () => {
      const before = recorded.length;
      await expectStatus(
        call(vehicleClientAs('CAM-01'), 'ReportMaterialDelivery', delivery('CAM-02')),
        grpc.status.PERMISSION_DENIED
      );
      expect(recorded.length).toBe(before);
    });

    it('rechaza que un servicio registre entregas en lugar de un camión', async () => {
      await expectStatus(
        call(vehicleClientAs('report-generator'), 'ReportMaterialDelivery', delivery('CAM-01')),
        grpc.status.PERMISSION_DENIED
      );
    });

    it('rechaza (INVALID_ARGUMENT) cantidades imposibles y textos maliciosos', async () => {
      const cam = vehicleClientAs('CAM-03');
      await expectStatus(
        call(cam, 'ReportMaterialDelivery', delivery('CAM-03', { quantity_tons: 99_999 })),
        grpc.status.INVALID_ARGUMENT
      );
      await expectStatus(
        call(cam, 'ReportMaterialDelivery', delivery('CAM-03', { origin_zone: 'Zona\nFALSA' })),
        grpc.status.INVALID_ARGUMENT
      );
      await expectStatus(
        call(cam, 'ReportMaterialDelivery', delivery('CAM-03', { delivered_at: 'ayer' })),
        grpc.status.INVALID_ARGUMENT
      );
    });
  });

  describe('Snapshots internos (Generador de Reportes)', () => {
    it('permite a report-generator consultar flota y semáforos', async () => {
      const fleet = await call(vehicleClientAs('report-generator'), 'GetFleetSnapshot', {});
      expect(fleet).toHaveProperty('generated_at');
      const lights = await call(lightClientAs('report-generator'), 'GetTrafficLightsSnapshot', {});
      expect(lights).toHaveProperty('generated_at');
    });

    it('rechaza snapshots solicitados por un camión o por otro servicio', async () => {
      await expectStatus(call(vehicleClientAs('CAM-01'), 'GetFleetSnapshot', {}), grpc.status.PERMISSION_DENIED);
      await expectStatus(
        call(lightClientAs('congestion-engine'), 'GetTrafficLightsSnapshot', {}),
        grpc.status.PERMISSION_DENIED
      );
    });
  });

  describe('Cambio remoto de semáforo (Motor de Congestiones → Gestor de Semáforos)', () => {
    it('ejecuta la orden de congestion-engine y deja rastro del servicio autenticado', async () => {
      const res = await call(lightClientAs('congestion-engine'), 'ChangeLightState', lightOrder());
      expect(res.success).toBe(true);
      expect(lightOrders.at(-1)?.requestedBy).toBe('OPERADOR_TEST via congestion-engine');
    });

    it('rechaza la orden si viene de un rol incorrecto (reportes, camión o semáforo)', async () => {
      const before = lightOrders.length;
      for (const identity of ['report-generator', 'CAM-02', 'SEM-02'] as const) {
        await expectStatus(call(lightClientAs(identity), 'ChangeLightState', lightOrder()), grpc.status.PERMISSION_DENIED);
      }
      expect(lightOrders.length).toBe(before);
    });

    it('valida color, modo y semáforo de la orden', async () => {
      const ce = lightClientAs('congestion-engine');
      await expectStatus(call(ce, 'ChangeLightState', lightOrder({ target_color: 'PURPLE' })), grpc.status.INVALID_ARGUMENT);
      // control_mode es un enum Protobuf: un valor desconocido no viaja, llega como el
      // valor por defecto (UNSPECIFIED) y el servidor lo trata como MANUAL (opción segura).
      await call(ce, 'ChangeLightState', lightOrder({ control_mode: 'HACK' }));
      expect(lightOrders.at(-1)?.controlMode).toBe('MANUAL');
      await expectStatus(call(ce, 'ChangeLightState', lightOrder({ traffic_light_id: 'SEM-99' })), grpc.status.NOT_FOUND);
    });
  });

  describe('Canal TLS', () => {
    it('rechaza un cliente sin cifrar', async () => {
      const c = new (loadMvtsGrpcPackage().VehicleDeliveryService)(
        vehicleAddr, grpc.credentials.createInsecure()
      ) as unknown as AnyClient;
      clients.push(c);
      await expectStatus(call(c, 'GetFleetSnapshot', {}), grpc.status.UNAVAILABLE);
    });

    it('rechaza un cliente TLS que no presenta certificado', async () => {
      const ca = fs.readFileSync(config.caCertPath);
      const c = new (loadMvtsGrpcPackage().VehicleDeliveryService)(
        vehicleAddr, grpc.credentials.createSsl(ca), { 'grpc.ssl_target_name_override': 'vehicle-manager' }
      ) as unknown as AnyClient;
      clients.push(c);
      await expectStatus(call(c, 'GetFleetSnapshot', {}), grpc.status.UNAVAILABLE);
    });

    it('rechaza un certificado emitido por otra CA aunque diga "report-generator"', async () => {
      const rogue = readIdentityMaterials(
        loadSecurityConfig({ MVTS_SECURITY_MODE: 'secure', MVTS_SECURITY_DIR: rogueDir }),
        'report-generator'
      );
      const legitCa = fs.readFileSync(config.caCertPath);
      const c = new (loadMvtsGrpcPackage().VehicleDeliveryService)(
        vehicleAddr,
        grpc.credentials.createSsl(legitCa, rogue.key, rogue.cert),
        { 'grpc.ssl_target_name_override': 'vehicle-manager' }
      ) as unknown as AnyClient;
      clients.push(c);
      await expectStatus(call(c, 'GetFleetSnapshot', {}), grpc.status.UNAVAILABLE);
    });

    it('el cliente rechaza un servidor que no es la identidad esperada', async () => {
      // El servidor de vehículos tiene certificado válido de la CA, pero no es "traffic-light-manager"
      const c = vehicleClientAs('report-generator', 'traffic-light-manager');
      await expectStatus(call(c, 'GetFleetSnapshot', {}), grpc.status.UNAVAILABLE);
    });
  });

  it('requireText limita longitud, obligatoriedad y caracteres de control', () => {
    expect(requireText('  CAM-01 ', 'vehicle_id')).toBe('CAM-01');
    expect(requireText('', 'reason', 10, true)).toBe('');
    expect(() => requireText('', 'vehicle_id')).toThrow('obligatorio');
    expect(() => requireText('x'.repeat(65), 'vehicle_id')).toThrow('excede');
    expect(() => requireText('a\u0000b', 'vehicle_id')).toThrow('no permitidos');
  });
});
