import net, { Socket } from 'node:net';
import { TrafficLightColor, TrafficLightControlMode } from '../../shared/domain/entities/TrafficLight';
import { ILogger } from '../../shared/domain/ports/ILogger';
import { MineNode } from '../../shared/domain/value-objects/MineTopology';
import {
  CommandAckPayload,
  HelloPayload,
  serializeTcpFrame,
  SetModePayload,
  SetStatePayload,
  StateReportPayload,
  TcpFrame,
  TcpFrameDecoder
} from '../../shared/protocols/TcpProtocol';

export interface TrafficLightCycleConfig {
  readonly greenDurationMs: number;
  readonly yellowDurationMs: number;
  readonly redDurationMs: number;
  readonly initialColor: TrafficLightColor;
}

/**
 * Simulador del nodo "Controlador de Semáforo (Firmware de Sensores y Actuadores)".
 * Se conecta mediante Socket TCP puro al Gestor de Semáforos, envía telemetría de estado,
 * heartbeats y ejecuta órdenes de cambio de luz con confirmación determinista (COMMAND_ACK).
 */
export class TrafficLightFirmware {
  private socket: Socket | null = null;
  private readonly decoder = new TcpFrameDecoder();
  private color: TrafficLightColor;
  private controlMode: TrafficLightControlMode = 'AUTO';
  private seq = 0;
  private phaseTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly controllerId: string,
    private readonly node: MineNode,
    private readonly tcpHost: string,
    private readonly tcpPort: number,
    private readonly cycleConfig: TrafficLightCycleConfig,
    private readonly logger: ILogger
  ) {
    this.color = cycleConfig.initialColor;
  }

  public start(): void {
    this.stopped = false;
    this.connect();
    this.scheduleNextAutoPhase();
  }

  public stop(): void {
    this.stopped = true;
    if (this.phaseTimer) clearTimeout(this.phaseTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.phaseTimer = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }

  private connect(): void {
    if (this.stopped) return;

    const socket = net.createConnection({ host: this.tcpHost, port: this.tcpPort });
    this.socket = socket;
    this.decoder.reset();
    socket.setNoDelay(true);

    socket.on('connect', () => {
      this.logger.info(`Enlace TCP establecido con Gestor de Semáforos`, {
        controllerId: this.controllerId,
        color: this.color
      });

      const hello: TcpFrame<HelloPayload> = {
        type: 'HELLO',
        controllerId: this.controllerId,
        seq: ++this.seq,
        timestamp: new Date().toISOString(),
        payload: {
          name: this.node.name,
          zone: this.node.zone,
          nodeId: this.node.id,
          firmwareVersion: '2.4.1-MVTS',
          color: this.color,
          controlMode: this.controlMode
        }
      };
      this.sendFrame(hello);

      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        this.sendFrame({
          type: 'HEARTBEAT',
          controllerId: this.controllerId,
          seq: ++this.seq,
          timestamp: new Date().toISOString(),
          payload: { uptimeSec: Math.round(process.uptime()) }
        });
      }, 10_000);
    });

    socket.on('data', (chunk) => {
      try {
        const frames = this.decoder.push(chunk);
        for (const frame of frames) {
          this.handleIncomingFrame(frame);
        }
      } catch (err) {
        this.logger.warn('Error decodificando trama TCP del servidor', {
          controllerId: this.controllerId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    });

    const scheduleReconnect = (): void => {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => this.connect(), 2000);
      }
    };

    socket.on('error', (err) => {
      this.logger.warn('Error TCP en controlador, reintentando...', {
        controllerId: this.controllerId,
        error: err.message
      });
    });

    socket.on('close', scheduleReconnect);
  }

  private handleIncomingFrame(frame: TcpFrame): void {
    if (frame.type === 'SET_STATE') {
      const cmd = frame.payload as unknown as SetStatePayload;
      this.color = cmd.targetColor;
      this.controlMode = cmd.controlMode;

      if (this.phaseTimer) {
        clearTimeout(this.phaseTimer);
        this.phaseTimer = null;
      }
      if (this.controlMode === 'AUTO') {
        this.scheduleNextAutoPhase();
      }

      this.logger.info('Comando remoto SET_STATE ejecutado en actuador', {
        controllerId: this.controllerId,
        color: this.color,
        mode: this.controlMode,
        requestedBy: cmd.requestedBy
      });

      const ack: TcpFrame<CommandAckPayload> = {
        type: 'COMMAND_ACK',
        controllerId: this.controllerId,
        seq: ++this.seq,
        timestamp: new Date().toISOString(),
        payload: {
          commandId: cmd.commandId,
          accepted: true,
          currentColor: this.color,
          controlMode: this.controlMode,
          message: `Actuador ${this.controllerId} conmutado a ${this.color} (${this.controlMode}) vía TCP`
        }
      };
      this.sendFrame(ack);
    } else if (frame.type === 'SET_MODE') {
      const cmd = frame.payload as unknown as SetModePayload;
      this.controlMode = cmd.controlMode;
      if (this.phaseTimer) {
        clearTimeout(this.phaseTimer);
        this.phaseTimer = null;
      }
      if (this.controlMode === 'AUTO') {
        this.scheduleNextAutoPhase();
      }

      const ack: TcpFrame<CommandAckPayload> = {
        type: 'COMMAND_ACK',
        controllerId: this.controllerId,
        seq: ++this.seq,
        timestamp: new Date().toISOString(),
        payload: {
          commandId: cmd.commandId,
          accepted: true,
          currentColor: this.color,
          controlMode: this.controlMode,
          message: `Controlador ${this.controllerId} cambiado a modo ${this.controlMode}`
        }
      };
      this.sendFrame(ack);
    }
  }

  private scheduleNextAutoPhase(): void {
    if (this.stopped || this.controlMode !== 'AUTO') return;

    const duration =
      this.color === 'GREEN'
        ? this.cycleConfig.greenDurationMs
        : this.color === 'YELLOW'
          ? this.cycleConfig.yellowDurationMs
          : this.cycleConfig.redDurationMs;

    this.phaseTimer = setTimeout(() => {
      if (this.stopped || this.controlMode !== 'AUTO') return;

      const nextColor: TrafficLightColor =
        this.color === 'GREEN' ? 'YELLOW' : this.color === 'YELLOW' ? 'RED' : 'GREEN';
      this.color = nextColor;

      const report: TcpFrame<StateReportPayload> = {
        type: 'STATE_REPORT',
        controllerId: this.controllerId,
        seq: ++this.seq,
        timestamp: new Date().toISOString(),
        payload: {
          color: this.color,
          controlMode: this.controlMode,
          queuedVehiclesSensor: this.color === 'RED' ? Math.floor(Math.random() * 3) + 1 : 0,
          reason: 'Ciclo automático temporizado de firmware'
        }
      };
      this.sendFrame(report);
      this.scheduleNextAutoPhase();
    }, duration);
  }

  private sendFrame<T>(frame: TcpFrame<T>): void {
    if (this.socket && !this.socket.destroyed && this.socket.writable) {
      this.socket.write(serializeTcpFrame(frame));
    }
  }
}
