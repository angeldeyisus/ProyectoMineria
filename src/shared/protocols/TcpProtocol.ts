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
 *  - Framing explícito para manejar fragmentación/coalescencia del flujo de bytes TCP
 *  - Handshake inicial (HELLO / WELCOME)
 *  - Keepalive explícito (HEARTBEAT / HEARTBEAT_ACK) para detectar pérdida de enlace
 *  - Comandos con ID de correlación y confirmación determinista (SET_STATE -> COMMAND_ACK)
 */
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

export function serializeTcpFrame<T>(frame: TcpFrame<T>): string {
  return `${JSON.stringify(frame)}\n`;
}

export const MAX_TCP_FRAME_BYTES = 16 * 1024;
const FRAME_TYPES: readonly string[] = [
  'HELLO', 'WELCOME', 'STATE_REPORT', 'SET_STATE', 'SET_MODE',
  'COMMAND_ACK', 'HEARTBEAT', 'HEARTBEAT_ACK', 'ERROR'
];

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, max = 200): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

export function validHello(value: unknown): value is HelloPayload {
  return object(value) && text(value.name, 80) && text(value.zone, 80) &&
    text(value.nodeId, 80) && text(value.firmwareVersion, 40) &&
    typeof value.color === 'string' && isValidTrafficLightColor(value.color) &&
    typeof value.controlMode === 'string' && isValidControlMode(value.controlMode);
}

export function validStateReport(value: unknown): value is StateReportPayload {
  return object(value) && typeof value.color === 'string' && isValidTrafficLightColor(value.color) &&
    typeof value.controlMode === 'string' && isValidControlMode(value.controlMode) &&
    Number.isInteger(value.queuedVehiclesSensor) &&
    (value.queuedVehiclesSensor as number) >= 0 && (value.queuedVehiclesSensor as number) <= 1000 &&
    text(value.reason);
}

export function validCommandAck(value: unknown): value is CommandAckPayload {
  return object(value) && text(value.commandId, 100) && typeof value.accepted === 'boolean' &&
    typeof value.currentColor === 'string' && isValidTrafficLightColor(value.currentColor) &&
    typeof value.controlMode === 'string' && isValidControlMode(value.controlMode) && text(value.message, 300);
}

export function validSetState(value: unknown): value is SetStatePayload {
  return object(value) && text(value.commandId, 100) &&
    typeof value.targetColor === 'string' && isValidTrafficLightColor(value.targetColor) &&
    typeof value.controlMode === 'string' && isValidControlMode(value.controlMode) &&
    text(value.requestedBy, 120) && text(value.reason, 300);
}

export function validSetMode(value: unknown): value is SetModePayload {
  return object(value) && text(value.commandId, 100) &&
    typeof value.controlMode === 'string' && isValidControlMode(value.controlMode) &&
    text(value.requestedBy, 120) && text(value.reason, 300);
}

/**
 * Decodificador stateful de tramas TCP (SRP):
 * Resuelve la naturaleza orientada a stream de TCP ensamblando fragmentos
 * hasta encontrar el delimitador '\n' sin perder bytes residuales.
 */
export class TcpFrameDecoder {
  private buffer = '';

  public push(chunk: Buffer | string): TcpFrame[] {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (Buffer.byteLength(this.buffer) > MAX_TCP_FRAME_BYTES * 2) {
      throw new Error('Trama TCP inválida: buffer demasiado grande');
    }
    const frames: TcpFrame[] = [];

    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);

      if (rawLine.length > 0) {
        if (Buffer.byteLength(rawLine) > MAX_TCP_FRAME_BYTES) {
          throw new Error('Trama TCP inválida: tamaño excedido');
        }
        const parsed: unknown = JSON.parse(rawLine);
        if (!object(parsed) || !FRAME_TYPES.includes(parsed.type as string) ||
          !text(parsed.controllerId, 32) || !Number.isSafeInteger(parsed.seq) ||
          (parsed.seq as number) < 0 || !text(parsed.timestamp, 40) || !object(parsed.payload)) {
          throw new Error("Trama TCP inválida: sobre incompleto o incorrecto");
        }
        frames.push(parsed as unknown as TcpFrame);
      }
      newlineIndex = this.buffer.indexOf('\n');
    }

    return frames;
  }

  public reset(): void {
    this.buffer = '';
  }
}
