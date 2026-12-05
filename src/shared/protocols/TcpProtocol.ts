import { TrafficLightColor, TrafficLightControlMode } from '../domain/entities/TrafficLight';

/**
 * Protocolo de tramas delimitadas por salto de línea (NDJSON sobre TCP puro)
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

/**
 * Decodificador stateful de tramas TCP (SRP):
 * Resuelve la naturaleza orientada a stream de TCP ensamblando fragmentos
 * hasta encontrar el delimitador '\n' sin perder bytes residuales.
 */
export class TcpFrameDecoder {
  private buffer = '';

  public push(chunk: Buffer | string): TcpFrame[] {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const frames: TcpFrame[] = [];

    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);

      if (rawLine.length > 0) {
        const parsed = JSON.parse(rawLine) as TcpFrame;
        if (!parsed.type || !parsed.controllerId) {
          throw new Error(`Trama TCP inválida: falta 'type' o 'controllerId'`);
        }
        frames.push(parsed);
      }
      newlineIndex = this.buffer.indexOf('\n');
    }

    return frames;
  }

  public reset(): void {
    this.buffer = '';
  }
}
