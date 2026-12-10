import {
  isValidControlMode,
  isValidTrafficLightColor,
  TrafficLightColor,
  TrafficLightControlMode
} from '../domain/entities/TrafficLight';

/**
 * Protocolo de tramas delimitadas por salto de línea (NDJSON sobre TCP/TLS)
 * para la comunicación bidireccional entre el "Controlador de Semáforo (Firmware)"
 * y el "Gestor de Semáforos" a través de la Red Inalámbrica (Wi-Fi/Radio).
 *
 * Respeta principios fundamentales de Sockets TCP:
 *  - Framing explícito con límite máximo para manejar fragmentación/coalescencia sin agotamiento de memoria
 *  - Handshake inicial (HELLO / WELCOME)
 *  - Keepalive explícito (HEARTBEAT / HEARTBEAT_ACK) para detectar pérdida de enlace
 *  - Comandos con ID de correlación y confirmación determinista (SET_STATE -> COMMAND_ACK)
 */
export const MAX_TCP_FRAME_BYTES = 16 * 1024;

export type TcpFrameType =
  | 'HELLO'
  | 'WELCOME'
  | 'STATE_REPORT'
  | 'SET_STATE'
  | 'SET_MODE'
  | 'COMMAND_ACK'
  | 'HEARTBEAT'
  | 'HEARTBEAT_ACK'
  | 'ERROR';

export const VALID_TCP_FRAME_TYPES: ReadonlySet<TcpFrameType> = new Set<TcpFrameType>([
  'HELLO',
  'WELCOME',
  'STATE_REPORT',
  'SET_STATE',
  'SET_MODE',
  'COMMAND_ACK',
  'HEARTBEAT',
  'HEARTBEAT_ACK',
  'ERROR'
]);

export interface TcpFrame<T = Record<string, unknown>> {
  readonly type: TcpFrameType;
  readonly controllerId: string;
  readonly seq: number;
  readonly timestamp: string;
  readonly payload: T;
}

export interface HelloPayload {
  readonly name: string;
  readonly zone: string;
  readonly nodeId: string;
  readonly firmwareVersion: string;
  readonly color: TrafficLightColor;
  readonly controlMode: TrafficLightControlMode;
}

export interface WelcomePayload {
  readonly accepted: boolean;
  readonly server: string;
  readonly authenticatedIdentity?: string;
}

export interface StateReportPayload {
  readonly color: TrafficLightColor;
  readonly controlMode: TrafficLightControlMode;
  readonly queuedVehiclesSensor: number;
  readonly reason: string;
}

export interface SetStatePayload {
  readonly commandId: string;
  readonly targetColor: TrafficLightColor;
  readonly controlMode: TrafficLightControlMode;
  readonly requestedBy: string;
  readonly reason: string;
}

export interface SetModePayload {
  readonly commandId: string;
  readonly controlMode: TrafficLightControlMode;
  readonly requestedBy: string;
  readonly reason: string;
}

export interface CommandAckPayload {
  readonly commandId: string;
  readonly accepted: boolean;
  readonly currentColor: TrafficLightColor;
  readonly controlMode: TrafficLightControlMode;
  readonly message: string;
}

export interface ErrorPayload {
  readonly code: string;
  readonly message: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength;
}

export function validateTcpFrameEnvelope(parsed: unknown): TcpFrame {
  if (!isPlainObject(parsed)) {
    throw new Error('Trama TCP inválida: se esperaba un objeto JSON');
  }
  if (typeof parsed.type !== 'string' || !VALID_TCP_FRAME_TYPES.has(parsed.type as TcpFrameType)) {
    throw new Error('Trama TCP inválida: tipo de trama desconocido o faltante');
  }
  if (!isNonEmptyString(parsed.controllerId, 64)) {
    throw new Error(`Trama TCP inválida: falta 'controllerId' válido`);
  }
  if (typeof parsed.seq !== 'number' || !Number.isSafeInteger(parsed.seq) || parsed.seq < 0) {
    throw new Error(`Trama TCP inválida: 'seq' debe ser un entero no negativo`);
  }
  if (!isNonEmptyString(parsed.timestamp, 64)) {
    throw new Error(`Trama TCP inválida: 'timestamp' inválido o faltante`);
  }
  if (!isPlainObject(parsed.payload)) {
    throw new Error(`Trama TCP inválida: 'payload' debe ser un objeto JSON`);
  }

  return {
    type: parsed.type as TcpFrameType,
    controllerId: parsed.controllerId.trim(),
    seq: parsed.seq,
    timestamp: parsed.timestamp,
    payload: parsed.payload
  };
}

export function validateHelloPayload(payload: unknown): HelloPayload {
  if (!isPlainObject(payload)) {
    throw new Error('Payload HELLO inválido');
  }
  if (
    !isNonEmptyString(payload.name, 120) ||
    !isNonEmptyString(payload.zone, 120) ||
    !isNonEmptyString(payload.nodeId, 64) ||
    !isNonEmptyString(payload.firmwareVersion, 64) ||
    typeof payload.color !== 'string' ||
    !isValidTrafficLightColor(payload.color) ||
    typeof payload.controlMode !== 'string' ||
    !isValidControlMode(payload.controlMode)
  ) {
    throw new Error('Payload HELLO inválido: campos requeridos o enumeraciones incorrectas');
  }
  return {
    name: payload.name.trim(),
    zone: payload.zone.trim(),
    nodeId: payload.nodeId.trim(),
    firmwareVersion: payload.firmwareVersion.trim(),
    color: payload.color,
    controlMode: payload.controlMode
  };
}

export function validateStateReportPayload(payload: unknown): StateReportPayload {
  if (!isPlainObject(payload)) {
    throw new Error('Payload STATE_REPORT inválido');
  }
  if (
    typeof payload.color !== 'string' ||
    !isValidTrafficLightColor(payload.color) ||
    typeof payload.controlMode !== 'string' ||
    !isValidControlMode(payload.controlMode) ||
    typeof payload.queuedVehiclesSensor !== 'number' ||
    !Number.isInteger(payload.queuedVehiclesSensor) ||
    payload.queuedVehiclesSensor < 0 ||
    payload.queuedVehiclesSensor > 1000 ||
    !isBoundedString(payload.reason, 240)
  ) {
    throw new Error('Payload STATE_REPORT inválido');
  }
  return {
    color: payload.color,
    controlMode: payload.controlMode,
    queuedVehiclesSensor: payload.queuedVehiclesSensor,
    reason: payload.reason
  };
}

export function validateSetStatePayload(payload: unknown): SetStatePayload {
  if (!isPlainObject(payload)) {
    throw new Error('Payload SET_STATE inválido');
  }
  if (
    !isNonEmptyString(payload.commandId, 128) ||
    typeof payload.targetColor !== 'string' ||
    !isValidTrafficLightColor(payload.targetColor) ||
    typeof payload.controlMode !== 'string' ||
    !isValidControlMode(payload.controlMode) ||
    !isNonEmptyString(payload.requestedBy, 120) ||
    !isBoundedString(payload.reason, 240)
  ) {
    throw new Error('Payload SET_STATE inválido');
  }
  return {
    commandId: payload.commandId.trim(),
    targetColor: payload.targetColor,
    controlMode: payload.controlMode,
    requestedBy: payload.requestedBy.trim(),
    reason: payload.reason
  };
}

export function validateSetModePayload(payload: unknown): SetModePayload {
  if (!isPlainObject(payload)) {
    throw new Error('Payload SET_MODE inválido');
  }
  if (
    !isNonEmptyString(payload.commandId, 128) ||
    typeof payload.controlMode !== 'string' ||
    !isValidControlMode(payload.controlMode) ||
    !isNonEmptyString(payload.requestedBy, 120) ||
    !isBoundedString(payload.reason, 240)
  ) {
    throw new Error('Payload SET_MODE inválido');
  }
  return {
    commandId: payload.commandId.trim(),
    controlMode: payload.controlMode,
    requestedBy: payload.requestedBy.trim(),
    reason: payload.reason
  };
}

export function validateCommandAckPayload(payload: unknown): CommandAckPayload {
  if (!isPlainObject(payload)) {
    throw new Error('Payload COMMAND_ACK inválido');
  }
  if (
    !isNonEmptyString(payload.commandId, 128) ||
    typeof payload.accepted !== 'boolean' ||
    typeof payload.currentColor !== 'string' ||
    !isValidTrafficLightColor(payload.currentColor) ||
    typeof payload.controlMode !== 'string' ||
    !isValidControlMode(payload.controlMode) ||
    !isBoundedString(payload.message, 300)
  ) {
    throw new Error('Payload COMMAND_ACK inválido');
  }
  return {
    commandId: payload.commandId.trim(),
    accepted: payload.accepted,
    currentColor: payload.currentColor,
    controlMode: payload.controlMode,
    message: payload.message
  };
}

export function validateHeartbeatPayload(payload: unknown): { readonly uptimeSec?: number } {
  if (!isPlainObject(payload)) {
    throw new Error('Payload HEARTBEAT inválido');
  }
  if (
    payload.uptimeSec !== undefined &&
    (typeof payload.uptimeSec !== 'number' || !Number.isFinite(payload.uptimeSec) || payload.uptimeSec < 0)
  ) {
    throw new Error('Payload HEARTBEAT inválido: uptimeSec inválido');
  }
  return { uptimeSec: payload.uptimeSec };
}

export function serializeTcpFrame<T>(frame: TcpFrame<T>): string {
  return `${JSON.stringify(frame)}\n`;
}

/**
 * Decodificador stateful de tramas TCP (SRP):
 * Resuelve la naturaleza orientada a stream de TCP ensamblando fragmentos
 * hasta encontrar el delimitador '\n' sin perder bytes residuales ni superar el límite de memoria.
 */
export class TcpFrameDecoder {
  private buffer = '';

  constructor(private readonly maxFrameBytes: number = MAX_TCP_FRAME_BYTES) {}

  public push(chunk: Buffer | string): TcpFrame[] {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (Buffer.byteLength(this.buffer, 'utf8') + Buffer.byteLength(text, 'utf8') > this.maxFrameBytes * 4) {
      this.reset();
      throw new Error(`Trama TCP inválida: flujo excede el límite máximo de ${this.maxFrameBytes} bytes`);
    }

    this.buffer += text;
    const frames: TcpFrame[] = [];

    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);

      if (Buffer.byteLength(rawLine, 'utf8') > this.maxFrameBytes) {
        this.reset();
        throw new Error(`Trama TCP inválida: línea excede ${this.maxFrameBytes} bytes`);
      }

      if (rawLine.length > 0) {
        const parsed: unknown = JSON.parse(rawLine);
        frames.push(validateTcpFrameEnvelope(parsed));
      }
      newlineIndex = this.buffer.indexOf('\n');
    }

    if (Buffer.byteLength(this.buffer, 'utf8') > this.maxFrameBytes) {
      this.reset();
      throw new Error(`Trama TCP inválida: trama incompleta excede ${this.maxFrameBytes} bytes`);
    }

    return frames;
  }

  public reset(): void {
    this.buffer = '';
  }
}
