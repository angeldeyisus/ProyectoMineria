import crypto from 'node:crypto';
import {
  isValidControlMode,
  isValidTrafficLightColor,
  TrafficLight,
  TrafficLightColor,
  TrafficLightControlMode,
  TrafficLightStateChange
} from '../../../shared/domain/entities/TrafficLight';
import { ILogger } from '../../../shared/domain/ports/ILogger';
import { IMessagePublisher } from '../../../shared/domain/ports/IMessagingPort';
import {
  ITrafficLightReader,
  ITrafficLightWriter
} from '../../../shared/domain/ports/ITrafficLightRepository';
import { getIntersectionByTrafficLightId } from '../../../shared/domain/value-objects/MineTopology';
import { MQTT_TOPICS, ProtocolTraceEvent } from '../../../shared/protocols/MqttTopics';
import { HelloPayload, StateReportPayload } from '../../../shared/protocols/TcpProtocol';
import { ITrafficLightActuatorGateway } from '../domain/ITrafficLightActuatorGateway';

export interface ChangeLightStateInput {
  readonly trafficLightId: string;
  readonly targetColor: string;
  readonly controlMode?: string;
  readonly requestedBy: string;
  readonly reason: string;
  readonly sourceProtocol: 'REST' | 'gRPC';
}

export interface ChangeLightStateResult {
  readonly previousColor: TrafficLightColor;
  readonly trafficLight: TrafficLight;
  readonly deliveredOverTcp: boolean;
  readonly message: string;
}

/**
 * SRP + DIP: Orquesta el estado de los semáforos mineros, su persistencia y sincronización
 * bidireccional con los controladores de campo (TCP) y consumidores internos (MQTT).
 */
export class TrafficLightControlService {
  constructor(
    private readonly reader: ITrafficLightReader,
    private readonly writer: ITrafficLightWriter,
    private readonly actuatorGateway: ITrafficLightActuatorGateway,
    private readonly publisher: IMessagePublisher,
    private readonly logger: ILogger
  ) {}

  public getAllTrafficLights(): TrafficLight[] {
    return this.reader.findAll();
  }

  public getTrafficLightById(id: string): TrafficLight | undefined {
    return this.reader.findById(id);
  }

  public getStateHistory(trafficLightId?: string, limit = 50): TrafficLightStateChange[] {
    return this.reader.findHistory(trafficLightId, limit);
  }

  public async handleControllerHello(controllerId: string, payload: HelloPayload): Promise<TrafficLight> {
    const existing = this.reader.findById(controllerId);
    const topo = getIntersectionByTrafficLightId(controllerId);
    const now = new Date().toISOString();

    const light: TrafficLight = {
      id: controllerId,
      name: payload.name || existing?.name || topo?.name || controllerId,
      zone: payload.zone || existing?.zone || topo?.zone || 'Zona Mina',
      nodeId: payload.nodeId || existing?.nodeId || topo?.id || controllerId,
      coordinates: existing?.coordinates ?? topo?.coordinates ?? { x: 500, y: 320, latitude: 30.98, longitude: -110.3 },
      color: isValidTrafficLightColor(payload.color) ? payload.color : existing?.color ?? 'GREEN',
      controlMode: isValidControlMode(payload.controlMode) ? payload.controlMode : 'AUTO',
      connected: true,
      queuedVehiclesSensor: 0,
      lastChangedBy: `FIRMWARE_${payload.firmwareVersion}`,
      lastChangeReason: 'Enlace TCP establecido con controlador de campo',
      updatedAt: now
    };

    this.writer.upsert(light);
    await this.publisher.publish(MQTT_TOPICS.eventTrafficLightUpdated, light, { qos: 1, retain: true });
    await this.emitTrace('TCP', `Controlador ${controllerId}`, 'Gestor de Semáforos', `HELLO · Conectado (${light.color})`);

    this.logger.info('Controlador de semáforo conectado por TCP', {
      controllerId,
      color: light.color,
      firmware: payload.firmwareVersion
    });

    return light;
  }

  public async handleControllerStateReport(
    controllerId: string,
    payload: StateReportPayload
  ): Promise<TrafficLight | undefined> {
    const existing = this.reader.findById(controllerId);
    if (!existing) {
      return undefined;
    }

    const now = new Date().toISOString();
    const colorChanged = existing.color !== payload.color;

    const updated: TrafficLight = {
      ...existing,
      color: payload.color,
      controlMode: payload.controlMode,
      connected: true,
      queuedVehiclesSensor: payload.queuedVehiclesSensor,
      lastChangedBy: colorChanged ? `CONTROLADOR_${controllerId}` : existing.lastChangedBy,
      lastChangeReason: colorChanged ? payload.reason : existing.lastChangeReason,
      updatedAt: now
    };

    this.writer.upsert(updated);

    if (colorChanged) {
      this.writer.recordStateChange({
        id: crypto.randomUUID(),
        trafficLightId: controllerId,
        previousColor: existing.color,
        newColor: updated.color,
        controlMode: updated.controlMode,
        changedBy: updated.lastChangedBy,
        reason: payload.reason,
        changedAt: now
      });

      await this.emitTrace(
        'TCP',
        `Controlador ${controllerId}`,
        'Gestor de Semáforos',
        `STATE_REPORT · ${existing.color} → ${updated.color} (${updated.controlMode})`
      );
    }

    await this.publisher.publish(MQTT_TOPICS.eventTrafficLightUpdated, updated, { qos: 1, retain: true });
    return updated;
  }

  public async handleControllerDisconnect(controllerId: string): Promise<void> {
    const now = new Date().toISOString();
    this.writer.setConnectionStatus(controllerId, false, now);
    const updated = this.reader.findById(controllerId);
    if (updated) {
      await this.publisher.publish(MQTT_TOPICS.eventTrafficLightUpdated, updated, { qos: 1, retain: true });
    }
    this.logger.warn('Controlador de semáforo desconectado', { controllerId });
  }

  public async changeLightState(input: ChangeLightStateInput): Promise<ChangeLightStateResult> {
    if (!isValidTrafficLightColor(input.targetColor)) {
      throw new Error(`Color de semáforo inválido: ${input.targetColor}. Use GREEN, YELLOW o RED.`);
    }

    const mode: TrafficLightControlMode =
      input.controlMode && isValidControlMode(input.controlMode) ? input.controlMode : 'MANUAL';

    const existing = this.reader.findById(input.trafficLightId);
    if (!existing) {
      throw new Error(`Semáforo no encontrado: ${input.trafficLightId}`);
    }

    const previousColor = existing.color;
    const requestedBy = input.requestedBy?.trim() || 'OPERADOR_CENTRAL';
    const reason = input.reason?.trim() || 'Intervención manual desde Estación Central';

    let deliveredOverTcp = false;
    let message = `Semáforo ${existing.id} actualizado a ${input.targetColor} (${mode})`;

    if (this.actuatorGateway.isControllerConnected(existing.id)) {
      const ack = await this.actuatorGateway.sendSetStateCommand(
        existing.id,
        input.targetColor,
        mode,
        requestedBy,
        reason
      );
      deliveredOverTcp = ack.delivered && ack.acknowledged;
      message = ack.message;

      await this.emitTrace(
        'TCP',
        'Gestor de Semáforos',
        `Controlador ${existing.id}`,
        `SET_STATE ${input.targetColor} (${mode}) → ${ack.acknowledged ? 'ACK OK' : 'SIN ACK'}`
      );
      if (!deliveredOverTcp || ack.currentColor !== input.targetColor || ack.controlMode !== mode) {
        throw new Error(`No se confirmó el cambio físico del semáforo ${existing.id}: ${message}`);
      }
    } else {
      throw new Error(`Controlador de ${existing.id} desconectado: no se cambió el estado en BD`);
    }

    const now = new Date().toISOString();
    const updated: TrafficLight = {
      ...existing,
      color: input.targetColor,
      controlMode: mode,
      lastChangedBy: requestedBy,
      lastChangeReason: reason,
      updatedAt: now
    };

    this.writer.upsert(updated);
    this.writer.recordStateChange({
      id: crypto.randomUUID(),
      trafficLightId: existing.id,
      previousColor,
      newColor: updated.color,
      controlMode: mode,
      changedBy: requestedBy,
      reason,
      changedAt: now
    });

    await this.publisher.publish(MQTT_TOPICS.eventTrafficLightUpdated, updated, { qos: 1, retain: true });
    await this.emitTrace(
      input.sourceProtocol,
      requestedBy,
      'Gestor de Semáforos',
      `Cambio de luz ${existing.id}: ${previousColor} → ${updated.color} (${reason})`
    );

    this.logger.info('Orden de cambio de semáforo aplicada', {
      id: existing.id,
      previousColor,
      newColor: updated.color,
      mode,
      deliveredOverTcp,
      requestedBy
    });

    return {
      previousColor,
      trafficLight: updated,
      deliveredOverTcp,
      message
    };
  }

  public async setControlMode(
    trafficLightId: string,
    targetMode: string,
    requestedBy: string,
    reason: string
  ): Promise<TrafficLight> {
    if (!isValidControlMode(targetMode)) {
      throw new Error(`Modo de control inválido: ${targetMode}. Use AUTO o MANUAL.`);
    }

    const existing = this.reader.findById(trafficLightId);
    if (!existing) {
      throw new Error(`Semáforo no encontrado: ${trafficLightId}`);
    }

    if (!this.actuatorGateway.isControllerConnected(existing.id)) {
      throw new Error(`Controlador de ${existing.id} desconectado: no se cambió el modo en BD`);
    }
    const ack = await this.actuatorGateway.sendSetModeCommand(existing.id, targetMode, requestedBy, reason);
    if (!ack.delivered || !ack.acknowledged || ack.controlMode !== targetMode) {
      throw new Error(`No se confirmó el cambio físico de modo en ${existing.id}: ${ack.message}`);
    }
    await this.emitTrace(
      'TCP',
      'Gestor de Semáforos',
      `Controlador ${existing.id}`,
      `SET_MODE ${targetMode} → ACK OK`
    );

    const updated: TrafficLight = {
      ...existing,
      controlMode: targetMode,
      lastChangedBy: requestedBy,
      lastChangeReason: reason,
      updatedAt: new Date().toISOString()
    };

    this.writer.upsert(updated);
    await this.publisher.publish(MQTT_TOPICS.eventTrafficLightUpdated, updated, { qos: 1, retain: true });
    return updated;
  }

  private async emitTrace(
    protocol: ProtocolTraceEvent['protocol'],
    source: string,
    target: string,
    summary: string
  ): Promise<void> {
    const trace: ProtocolTraceEvent = {
      id: crypto.randomUUID(),
      protocol,
      source,
      target,
      summary,
      timestamp: new Date().toISOString()
    };
    await this.publisher.publish(MQTT_TOPICS.eventProtocolTrace, trace, { qos: 0 });
  }
}
