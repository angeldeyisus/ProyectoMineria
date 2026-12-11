import crypto from 'node:crypto';
import * as grpc from '@grpc/grpc-js';
import { TrafficLightColor } from '../../shared/domain/entities/TrafficLight';
import { VehicleStatus, VehicleTelemetryPayload } from '../../shared/domain/entities/Vehicle';
import { ILogger } from '../../shared/domain/ports/ILogger';
import { euclideanDistance, mapXYToCoordinates } from '../../shared/domain/value-objects/Coordinates';
import {
  getMineNodeById,
  MineRouteDefinition
} from '../../shared/domain/value-objects/MineTopology';
import { MqttAdapter } from '../../shared/infrastructure/messaging/MqttAdapter';
import { parseTrafficLightEventPayload } from '../../shared/infrastructure/messaging/MqttPayloadValidator';
import { loadMvtsGrpcPackage } from '../../shared/protocols/GrpcLoader';
import { MQTT_TOPICS } from '../../shared/protocols/MqttTopics';
import { GrpcSecurity, grpcDeadline } from '../../shared/security/GrpcSecurity';
import { MvtsSecurityConfig } from '../../shared/security/SecurityConfig';
import { isVehicleIdentity } from '../../shared/security/SecurityPolicy';

export interface HaulTruckProfile {
  readonly id: string;
  readonly name: string;
  readonly model: string;
  readonly route: MineRouteDefinition;
  readonly cruiseSpeedKmh: number;
  readonly initialProgressIndex: number;
}

/**
 * Simulador del nodo "Dispositivo a Bordo (Vehículo) - App de Rastreo y Captura de Material".
 *
 * Estrategias aplicadas fielmente:
 *  - MQTT (Pub/Sub, QoS 0 + LWT): Telemetría GPS en tiempo real sobre red inalámbrica LTE/Radio.
 *  - gRPC (HTTP/2 + Protobuf): Reporte transaccional confiable de cantidad y tipo de material
 *    al llegar al punto final (Planta Chancadora o Botadero Este).
 */
export class HaulTruckAgent {
  private readonly mqtt: MqttAdapter;
  private readonly grpcClient: grpc.Client & {
    ReportMaterialDelivery: (
      req: Record<string, unknown>,
      opts: grpc.CallOptions,
      cb: (err: grpc.ServiceError | null, res: Record<string, unknown>) => void
    ) => void;
  };
  private readonly knownLightColors = new Map<string, TrafficLightColor>();

  private waypoints: string[];
  private segmentIndex = 0;
  private x: number;
  private y: number;
  private headingDeg = 0;
  private speedKmh = 0;
  private status: VehicleStatus = 'MOVING';
  private tripDirection: 'LOADED_TO_DESTINATION' | 'EMPTY_RETURNING' = 'LOADED_TO_DESTINATION';
  private currentLoadTons: number;
  private pauseTicksRemaining = 0;
  private tickTimer: NodeJS.Timeout | null = null;
  private readonly laneOffsetPx: number;

  constructor(
    private readonly profile: HaulTruckProfile,
    mqttUrl: string,
    vehicleGrpcAddress: string,
    private readonly logger: ILogger,
    security?: MvtsSecurityConfig
  ) {
    if (!isVehicleIdentity(profile.id)) {
      throw new Error(`Identidad de vehículo no reconocida para MQTT: ${profile.id}`);
    }
    this.waypoints = [...profile.route.waypoints];
    const startIdx = Math.min(profile.initialProgressIndex, this.waypoints.length - 2);
    this.segmentIndex = startIdx;

    const startNode = getMineNodeById(this.waypoints[startIdx]);
    // Pequeño desplazamiento por unidad para visualizar colas claramente en el mapa
    const numericSuffix = Number(profile.id.replace(/\D/g, '')) || 1;
    this.laneOffsetPx = ((numericSuffix % 3) - 1) * 10;
    this.x = startNode.coordinates.x + this.laneOffsetPx;
    this.y = startNode.coordinates.y + this.laneOffsetPx;
    this.currentLoadTons = this.generateLoadTons();

    this.mqtt = new MqttAdapter(
      mqttUrl,
      `mvts-truck-${profile.id}-${process.pid}`,
      logger,
      {
        will: {
          topic: MQTT_TOPICS.vehicleStatus(profile.id),
          payload: Buffer.from('OFFLINE'),
          qos: 1,
          retain: false
        }
      },
      { identity: profile.id, security }
    );

    // mTLS: el camión se autentica con SU certificado (CN = CAM-0X) y verifica que
    // el servidor sea "vehicle-manager". El servidor rechaza reportes a nombre de otro camión.
    const grpcSecurity = GrpcSecurity.forIdentity(profile.id, security);
    const pkg = loadMvtsGrpcPackage();
    this.grpcClient = new pkg.VehicleDeliveryService(
      vehicleGrpcAddress,
      grpcSecurity.channelCredentials(),
      grpcSecurity.clientChannelOptions('vehicle-manager')
    ) as unknown as typeof this.grpcClient;
  }

  public async start(): Promise<void> {
    await this.mqtt.connect();

    // Escucha el estado de los semáforos difundidos por el sitio central (mensajes retenidos incluidos)
    await this.mqtt.subscribe(
      MQTT_TOPICS.eventTrafficLightUpdated,
      (_topic, payload) => {
        const light = parseTrafficLightEventPayload(payload);
        if (!light) {
          this.logger.warn('Evento de semáforo MQTT inválido ignorado', { vehicleId: this.profile.id });
          return;
        }
        this.knownLightColors.set(light.id, light.color);
      },
      1
    );

    this.tickTimer = setInterval(() => {
      void this.step().catch((err: unknown) => {
        this.logger.warn('Error en ciclo de telemetría de vehículo', {
          vehicleId: this.profile.id,
          error: err instanceof Error ? err.message : String(err)
        });
      });
    }, 900);

    await this.publishTelemetry();
  }

  public async stop(): Promise<void> {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.grpcClient.close();
    await this.mqtt.disconnect();
  }

  private async step(): Promise<void> {
    if (this.pauseTicksRemaining > 0) {
      this.pauseTicksRemaining -= 1;
      this.speedKmh = 0;
      if (this.pauseTicksRemaining === 0) {
        this.status = 'MOVING';
      }
      await this.publishTelemetry();
      return;
    }

    const targetNode = getMineNodeById(this.waypoints[this.segmentIndex + 1]);
    const targetX = targetNode.coordinates.x + this.laneOffsetPx * 0.4;
    const targetY = targetNode.coordinates.y + this.laneOffsetPx * 0.4;

    const dx = targetX - this.x;
    const dy = targetY - this.y;
    const dist = Math.hypot(dx, dy);
    this.headingDeg = Math.round(((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360);

    // Respetar semáforo si la intersección destino está en ROJO o AMARILLO y estamos en zona de frenado
    const stopZoneRadius = 72 + Math.abs(this.laneOffsetPx) * 1.5;
    if (targetNode.trafficLightId && dist <= stopZoneRadius && dist >= 14) {
      const lightColor = this.knownLightColors.get(targetNode.trafficLightId);
      if (lightColor === 'RED' || lightColor === 'YELLOW') {
        this.status = 'WAITING_LIGHT';
        this.speedKmh = 0;
        await this.publishTelemetry();
        return;
      }
    }

    // Avanzar hacia el siguiente nodo
    const speedFactor = this.tripDirection === 'LOADED_TO_DESTINATION' ? 1.0 : 1.18;
    const stepPixels = (this.profile.cruiseSpeedKmh * speedFactor) * 0.62;

    if (dist <= stepPixels) {
      this.x = targetX;
      this.y = targetY;
      this.segmentIndex += 1;

      if (this.segmentIndex >= this.waypoints.length - 1) {
        await this.handleRouteEndpointReached();
      } else {
        this.status = 'MOVING';
        this.speedKmh = Math.round(this.profile.cruiseSpeedKmh * speedFactor * 10) / 10;
      }
    } else {
      this.x += (dx / dist) * stepPixels;
      this.y += (dy / dist) * stepPixels;
      this.status = 'MOVING';
      const jitter = (Math.random() - 0.5) * 2.2;
      this.speedKmh = Math.max(8, Math.round((this.profile.cruiseSpeedKmh * speedFactor + jitter) * 10) / 10);
    }

    await this.publishTelemetry();
  }

  private async handleRouteEndpointReached(): Promise<void> {
    if (this.tripDirection === 'LOADED_TO_DESTINATION') {
      // Llegó al punto final -> reportar entrega de material vía gRPC!
      this.status = 'UNLOADING';
      this.speedKmh = 0;
      this.pauseTicksRemaining = 3;

      const originNode = getMineNodeById(this.profile.route.originNodeId);
      const destNode = getMineNodeById(this.profile.route.destinationNodeId);

      await this.reportDeliveryViaGrpc(originNode.zone, destNode.zone);

      // Invertir ruta para retorno vacío al tajo de origen
      this.currentLoadTons = 0;
      this.tripDirection = 'EMPTY_RETURNING';
      this.waypoints = [...this.profile.route.waypoints].reverse();
      this.segmentIndex = 0;
    } else {
      // Llegó de regreso al tajo -> cargar nuevo material
      this.status = 'LOADING';
      this.speedKmh = 0;
      this.pauseTicksRemaining = 3;
      this.currentLoadTons = this.generateLoadTons();
      this.tripDirection = 'LOADED_TO_DESTINATION';
      this.waypoints = [...this.profile.route.waypoints];
      this.segmentIndex = 0;
    }
  }

  private reportDeliveryViaGrpc(originZone: string, destinationZone: string): Promise<void> {
    return new Promise((resolve) => {
      const deliveryId = `DEL-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      this.grpcClient.ReportMaterialDelivery(
        {
          delivery_id: deliveryId,
          vehicle_id: this.profile.id,
          vehicle_name: this.profile.name,
          material_type: this.profile.route.defaultMaterial,
          quantity_tons: this.currentLoadTons,
          origin_zone: originZone,
          destination_zone: destinationZone,
          delivered_at: new Date().toISOString()
        },
        { deadline: grpcDeadline() },
        (err, res) => {
          if (err) {
            this.logger.warn('Error reportando entrega de material por gRPC', {
              vehicleId: this.profile.id,
              error: err.message
            });
          } else {
            this.logger.info('Entrega confirmada por Gestor de Vehículos (gRPC)', {
              vehicleId: this.profile.id,
              deliveryId: res.delivery_id,
              material: this.profile.route.defaultMaterial,
              tons: this.currentLoadTons,
              destination: destinationZone
            });
          }
          resolve();
        }
      );
    });
  }

  private async publishTelemetry(): Promise<void> {
    const coords = mapXYToCoordinates(this.x, this.y);
    const fromNode = getMineNodeById(this.waypoints[Math.min(this.segmentIndex, this.waypoints.length - 1)]);
    const nextNode = getMineNodeById(
      this.waypoints[Math.min(this.segmentIndex + 1, this.waypoints.length - 1)]
    );

    const distToNext = euclideanDistance(coords, nextNode.coordinates);
    const currentZone = distToNext < 95 ? nextNode.zone : fromNode.zone;

    const payload: VehicleTelemetryPayload = {
      vehicleId: this.profile.id,
      name: this.profile.name,
      model: this.profile.model,
      x: coords.x,
      y: coords.y,
      latitude: coords.latitude,
      longitude: coords.longitude,
      speedKmh: this.speedKmh,
      headingDeg: this.headingDeg,
      status: this.status,
      currentZone,
      currentRouteId: this.profile.route.id,
      nextTrafficLightId: nextNode.trafficLightId ?? null,
      materialType: this.profile.route.defaultMaterial,
      currentLoadTons: this.currentLoadTons,
      tripDirection: this.tripDirection,
      timestamp: new Date().toISOString()
    };

    await this.mqtt.publish(MQTT_TOPICS.vehicleTelemetry(this.profile.id), payload, { qos: 0 });
  }

  private generateLoadTons(): number {
    const [min, max] = this.profile.route.capacityRangeTons;
    return Math.round((min + Math.random() * (max - min)) * 10) / 10;
  }
}
