import net, { Socket } from 'node:net';
import tls, { TLSSocket } from 'node:tls';
import { TrafficLightColor, TrafficLightControlMode } from '../../shared/domain/entities/TrafficLight';
import { ILogger } from '../../shared/domain/ports/ILogger';
import { MineNode } from '../../shared/domain/value-objects/MineTopology';
import {
  CommandAckPayload,
  HelloPayload,
  MAX_TCP_FRAME_BYTES,
  serializeTcpFrame,
  SetModePayload,
  SetStatePayload,
  StateReportPayload,
  TcpFrame,
  TcpFrameDecoder,
  validateSetModePayload,
  validateSetStatePayload
} from '../../shared/protocols/TcpProtocol';
import {
  IdentityMaterials,
  loadSecurityConfig,
  MvtsSecurityConfig,
  readIdentityMaterials
} from '../../shared/security/SecurityConfig';
import { isControllerIdentity } from '../../shared/security/SecurityPolicy';
import { getVerifiedPeerIdentity } from '../../shared/security/TlsPeerIdentity';

export interface TrafficLightCycleConfig {
  readonly greenDurationMs: number;
  readonly yellowDurationMs: number;
  readonly redDurationMs: number;
  readonly initialColor: TrafficLightColor;
}

export interface TrafficLightFirmwareOptions {
  readonly security?: MvtsSecurityConfig;
  readonly expectedServerIdentity?: string;
  readonly heartbeatIntervalMs?: number;
  readonly reconnectDelayMs?: number;
  readonly maxFrameBytes?: number;
}

/**
 * Simulador del nodo "Controlador de Semáforo (Firmware de Sensores y Actuadores)".
 * Se conecta mediante Socket TCP/TLS al Gestor de Semáforos, autentica con mTLS en modo secure,
 * verifica la identidad esperada del servidor, envía telemetría de estado, heartbeats
 * y ejecuta órdenes validadas de cambio de luz con confirmación determinista (COMMAND_ACK).
 */
export class TrafficLightFirmware {
  private socket: Socket | null = null;
  private readonly decoder: TcpFrameDecoder;
  private color: TrafficLightColor;
  private controlMode: TrafficLightControlMode = 'AUTO';
  private seq = 0;
  private lastServerSeq = 0;
  private welcomeReceived = false;
  private phaseTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  private readonly security: MvtsSecurityConfig;
  private readonly expectedServerIdentity: string;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectDelayMs: number;
  private identityMaterials: IdentityMaterials | null = null;

  constructor(
    private readonly controllerId: string,
    private readonly node: MineNode,
    private readonly tcpHost: string,
    private readonly tcpPort: number,
    private readonly cycleConfig: TrafficLightCycleConfig,
    private readonly logger: ILogger,
    options?: TrafficLightFirmwareOptions
  ) {
    this.color = cycleConfig.initialColor;
    this.security = options?.security ?? loadSecurityConfig();
    this.expectedServerIdentity = options?.expectedServerIdentity ?? 'traffic-light-manager';
    this.heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 10_000;
    this.reconnectDelayMs = options?.reconnectDelayMs ?? 2_000;
    this.decoder = new TcpFrameDecoder(options?.maxFrameBytes ?? MAX_TCP_FRAME_BYTES);
  }

  public start(): void {
    if (this.security.mode === 'secure') {
      if (!isControllerIdentity(this.controllerId)) {
        throw new Error(`Identidad de controlador no autorizada en modo seguro: ${this.controllerId}`);
      }
      this.identityMaterials = readIdentityMaterials(this.security, this.controllerId);
    }

    this.stopped = false;
    this.connect();
    this.scheduleNextAutoPhase();
  }

  public stop(): void {
    this.stopped = true;
    this.welcomeReceived = false;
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

  public isConnected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed && this.welcomeReceived);
  }

  public getCurrentState(): {
    readonly color: TrafficLightColor;
    readonly controlMode: TrafficLightControlMode;
    readonly welcomeReceived: boolean;
  } {
    return {
      color: this.color,
      controlMode: this.controlMode,
      welcomeReceived: this.welcomeReceived
    };
  }

  private connect(): void {
    if (this.stopped) return;

    this.decoder.reset();
    this.lastServerSeq = 0;
    this.welcomeReceived = false;

    const socket = this.createSocket();
    this.socket = socket;
    socket.setNoDelay(true);

    const onAuthenticatedReady = (): void => {
      if (this.stopped || socket.destroyed) return;

      if (this.security.mode === 'secure') {
        const tlsSocket = socket as TLSSocket;
        const peerIdentity = getVerifiedPeerIdentity(tlsSocket);
        if (!tlsSocket.authorized || peerIdentity !== this.expectedServerIdentity) {
          this.logger.warn('Identidad TLS del Gestor de Semáforos rechazada; cerrando enlace', {
            controllerId: this.controllerId,
            expectedServerIdentity: this.expectedServerIdentity,
            actualServerIdentity: peerIdentity ?? 'UNVERIFIED'
          });
          socket.destroy();
          return;
        }
      }

      this.logger.info('Enlace TCP establecido con Gestor de Semáforos', {
        controllerId: this.controllerId,
        color: this.color,
        securityMode: this.security.mode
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
      }, this.heartbeatIntervalMs);
    };

    if (this.security.mode === 'secure') {
      socket.once('secureConnect', onAuthenticatedReady);
    } else {
      socket.once('connect', onAuthenticatedReady);
    }

    socket.on('data', (chunk) => {
      try {
        const frames = this.decoder.push(chunk);
        for (const frame of frames) {
          this.handleIncomingFrame(frame);
        }
      } catch (err) {
        this.logger.warn('Error decodificando trama TCP del servidor; cerrando enlace', {
          controllerId: this.controllerId,
          error: err instanceof Error ? err.message : String(err)
        });
        socket.destroy();
      }
    });

    const scheduleReconnect = (): void => {
      this.welcomeReceived = false;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelayMs);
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

  private createSocket(): Socket {
    if (this.security.mode !== 'secure') {
      return net.createConnection({ host: this.tcpHost, port: this.tcpPort });
    }

    let materials = this.identityMaterials;
    if (!materials) {
      if (!isControllerIdentity(this.controllerId)) {
        throw new Error(`Identidad de controlador no autorizada en modo seguro: ${this.controllerId}`);
      }
      materials = readIdentityMaterials(this.security, this.controllerId);
      this.identityMaterials = materials;
    }

    const expectedServer = this.expectedServerIdentity;
    return tls.connect({
      host: this.tcpHost,
      port: this.tcpPort,
      ca: materials.ca,
      cert: materials.cert,
      key: materials.key,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      servername: net.isIP(this.tcpHost) === 0 ? this.tcpHost : expectedServer,
      checkServerIdentity: (_host, cert) => {
        const hostCheck = tls.checkServerIdentity(this.tcpHost, cert);
        if (hostCheck) {
          return hostCheck;
        }
        const cn: unknown = cert.subject?.CN;
        if (cn !== expectedServer) {
          return new Error(
            `Identidad del servidor TCP inválida: esperado CN=${expectedServer}, recibido CN=${String(cn ?? 'UNKNOWN')}`
          );
        }
        return undefined;
      }
    });
  }

  private handleIncomingFrame(frame: TcpFrame): void {
    if (frame.controllerId !== this.controllerId) {
      this.logger.warn('Trama TCP rechazada: controllerId no coincide con este controlador', {
        controllerId: this.controllerId,
        frameControllerId: frame.controllerId,
        type: frame.type
      });
      this.socket?.destroy();
      return;
    }

    if (frame.seq <= this.lastServerSeq) {
      this.logger.warn('Trama TCP rechazada: secuencia repetida o fuera de orden', {
        controllerId: this.controllerId,
        seq: frame.seq,
        lastServerSeq: this.lastServerSeq
      });
      this.socket?.destroy();
      return;
    }
    this.lastServerSeq = frame.seq;

    if (frame.type === 'WELCOME') {
      if (frame.payload?.accepted === true) {
        this.welcomeReceived = true;
      } else {
        this.logger.warn('Servidor rechazó el handshake HELLO', {
          controllerId: this.controllerId
        });
        this.socket?.destroy();
      }
      return;
    }

    if (frame.type === 'HEARTBEAT_ACK') {
      return;
    }

    if (frame.type === 'ERROR') {
      this.logger.warn('Servidor TCP reportó error de protocolo/autorización', {
        controllerId: this.controllerId,
        payload: frame.payload
      });
      return;
    }

    if (!this.welcomeReceived) {
      this.logger.warn('Comando TCP recibido antes de completar handshake WELCOME; ignorado', {
        controllerId: this.controllerId,
        type: frame.type
      });
      return;
    }

    if (frame.type === 'SET_STATE') {
      let cmd: SetStatePayload;
      try {
        cmd = validateSetStatePayload(frame.payload);
      } catch (err) {
        this.logger.warn('Payload SET_STATE inválido rechazado por controlador', {
          controllerId: this.controllerId,
          error: err instanceof Error ? err.message : String(err)
        });
        const maybeCommandId =
          typeof frame.payload?.commandId === 'string' && frame.payload.commandId.trim().length > 0
            ? frame.payload.commandId.trim()
            : null;
        if (maybeCommandId) {
          this.sendCommandAck(maybeCommandId, false, 'Comando SET_STATE rechazado por payload inválido');
        }
        return;
      }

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

      this.sendCommandAck(
        cmd.commandId,
        true,
        `Actuador ${this.controllerId} conmutado a ${this.color} (${this.controlMode}) vía TCP`
      );
    } else if (frame.type === 'SET_MODE') {
      let cmd: SetModePayload;
      try {
        cmd = validateSetModePayload(frame.payload);
      } catch (err) {
        this.logger.warn('Payload SET_MODE inválido rechazado por controlador', {
          controllerId: this.controllerId,
          error: err instanceof Error ? err.message : String(err)
        });
        const maybeCommandId =
          typeof frame.payload?.commandId === 'string' && frame.payload.commandId.trim().length > 0
            ? frame.payload.commandId.trim()
            : null;
        if (maybeCommandId) {
          this.sendCommandAck(maybeCommandId, false, 'Comando SET_MODE rechazado por payload inválido');
        }
        return;
      }

      this.controlMode = cmd.controlMode;
      if (this.phaseTimer) {
        clearTimeout(this.phaseTimer);
        this.phaseTimer = null;
      }
      if (this.controlMode === 'AUTO') {
        this.scheduleNextAutoPhase();
      }

      this.sendCommandAck(
        cmd.commandId,
        true,
        `Controlador ${this.controllerId} cambiado a modo ${this.controlMode}`
      );
    } else {
      this.logger.warn('Trama TCP inesperada desde servidor', {
        controllerId: this.controllerId,
        type: frame.type
      });
    }
  }

  private sendCommandAck(commandId: string, accepted: boolean, message: string): void {
    const ack: TcpFrame<CommandAckPayload> = {
      type: 'COMMAND_ACK',
      controllerId: this.controllerId,
      seq: ++this.seq,
      timestamp: new Date().toISOString(),
      payload: {
        commandId,
        accepted,
        currentColor: this.color,
        controlMode: this.controlMode,
        message
      }
    };
    this.sendFrame(ack);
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
