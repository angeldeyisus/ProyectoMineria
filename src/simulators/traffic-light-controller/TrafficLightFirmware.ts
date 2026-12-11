import net, { Socket } from 'node:net';
import tls from 'node:tls';
import { TrafficLightColor, TrafficLightControlMode } from '../../shared/domain/entities/TrafficLight';
import { ILogger } from '../../shared/domain/ports/ILogger';
import { MineNode } from '../../shared/domain/value-objects/MineTopology';
import {
  CommandAckPayload,
  HelloPayload,
  serializeTcpFrame,
  StateReportPayload,
  TcpFrame,
  TcpFrameDecoder,
  validSetMode,
  validSetState
} from '../../shared/protocols/TcpProtocol';
import { loadSecurityConfig, MvtsSecurityConfig, readIdentityMaterials } from '../../shared/security/SecurityConfig';
import { isControllerIdentity } from '../../shared/security/SecurityPolicy';

export interface TrafficLightCycleConfig {
  readonly greenDurationMs: number;
  readonly yellowDurationMs: number;
  readonly redDurationMs: number;
  readonly initialColor: TrafficLightColor;
}

/**
 * Simulador del nodo "Controlador de Semáforo (Firmware de Sensores y Actuadores)".
 * Se conecta mediante TCP (mTLS en modo seguro) al Gestor de Semáforos, envía telemetría de estado,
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
  private welcomed = false;
  private lastServerSeq = -1;

  constructor(
    private readonly controllerId: string,
    private readonly node: MineNode,
    private readonly tcpHost: string,
    private readonly tcpPort: number,
    private readonly cycleConfig: TrafficLightCycleConfig,
    private readonly logger: ILogger,
    private readonly security: MvtsSecurityConfig = loadSecurityConfig()
  ) {
    if (!isControllerIdentity(controllerId)) throw new Error(`Controlador desconocido: ${controllerId}`);
    if (security.mode === 'secure') readIdentityMaterials(security, controllerId);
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

    const socket = this.security.mode === 'secure'
      ? this.openTlsConnection()
      : net.createConnection({ host: this.tcpHost, port: this.tcpPort });
    this.socket = socket;
    this.decoder.reset();
    this.welcomed = false;
    this.lastServerSeq = -1;
    socket.setNoDelay(true);

    socket.on(this.security.mode === 'secure' ? 'secureConnect' : 'connect', () => {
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
        socket.destroy();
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

  private openTlsConnection(): tls.TLSSocket {
    if (!isControllerIdentity(this.controllerId)) throw new Error('Identidad de controlador inválida');
    const materials = readIdentityMaterials(this.security, this.controllerId);
    return tls.connect({
      host: this.tcpHost,
      port: this.tcpPort,
      ca: materials.ca,
      cert: materials.cert,
      key: materials.key,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      checkServerIdentity: (_host, certificate) => {
        const error = tls.checkServerIdentity(this.tcpHost, certificate);
        if (error) return error;
        if (certificate.subject.CN !== 'traffic-light-manager') {
          return new Error('Servidor TCP con identidad distinta de traffic-light-manager');
        }
        return undefined;
      }
    });
  }

  private handleIncomingFrame(frame: TcpFrame): void {
    if (frame.controllerId !== this.controllerId || frame.seq <= this.lastServerSeq) {
      this.socket?.destroy();
      return;
    }
    this.lastServerSeq = frame.seq;
    if (frame.type === 'WELCOME' && !this.welcomed) {
      this.welcomed = frame.payload?.accepted === true;
      if (!this.welcomed) this.socket?.destroy();
      return;
    }
    if (!this.welcomed) {
      this.socket?.destroy();
      return;
    }
    if (frame.type === 'SET_STATE') {
      if (!validSetState(frame.payload)) {
        this.socket?.destroy();
        return;
      }
      const cmd = frame.payload;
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
      if (!validSetMode(frame.payload)) {
        this.socket?.destroy();
        return;
      }
      const cmd = frame.payload;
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
    } else if (frame.type !== 'HEARTBEAT_ACK' || frame.payload?.alive !== true) {
      this.socket?.destroy();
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
