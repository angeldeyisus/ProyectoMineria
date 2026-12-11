import crypto from 'node:crypto';
import net, { Server, Socket } from 'node:net';
import tls from 'node:tls';
import { TrafficLightColor, TrafficLightControlMode } from '../../../shared/domain/entities/TrafficLight';
import { ILogger } from '../../../shared/domain/ports/ILogger';
import {
  HelloPayload,
  serializeTcpFrame,
  SetModePayload,
  SetStatePayload,
  StateReportPayload,
  TcpFrame,
  TcpFrameDecoder,
  validCommandAck,
  validHello,
  validStateReport
} from '../../../shared/protocols/TcpProtocol';
import { loadSecurityConfig, MvtsSecurityConfig, readIdentityMaterials } from '../../../shared/security/SecurityConfig';
import { mayConnectController } from '../../../shared/security/SecurityPolicy';
import { getVerifiedPeerIdentity } from '../../../shared/security/TlsPeerIdentity';
import {
  ActuatorCommandResult,
  ITrafficLightActuatorGateway
} from '../domain/ITrafficLightActuatorGateway';

export interface TcpTrafficLightCallbacks {
  onHello: (controllerId: string, payload: HelloPayload) => Promise<void>;
  onStateReport: (controllerId: string, payload: StateReportPayload) => Promise<void>;
  onDisconnect: (controllerId: string) => Promise<void>;
}

interface PendingCommand {
  resolve: (result: ActuatorCommandResult) => void;
  timer: NodeJS.Timeout;
  fallbackColor: TrafficLightColor;
  fallbackMode: TrafficLightControlMode;
  socket: Socket;
  controllerId: string;
}

/**
 * Servidor de sockets TCP para controladores de semáforo de campo (mTLS en modo seguro).
 * Implementa ITrafficLightActuatorGateway (DIP) respetando el protocolo bidireccional
 * delimitado por tramas NDJSON con handshake, keepalive y correlación de ACKs.
 */
export class TcpTrafficLightServer implements ITrafficLightActuatorGateway {
  private server: Server | null = null;
  private readonly connections = new Map<string, Socket>();
  private readonly pendingCommands = new Map<string, PendingCommand>();
  private seqCounter = 0;

  constructor(
    private readonly logger: ILogger,
    private readonly security: MvtsSecurityConfig = loadSecurityConfig()
  ) {}

  public async start(port: number, callbacks: TcpTrafficLightCallbacks): Promise<void> {
    if (this.security.mode === 'secure') {
      const materials = readIdentityMaterials(this.security, 'traffic-light-manager');
      const server = tls.createServer({
        key: materials.key, cert: materials.cert, ca: materials.ca,
        requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2'
      });
      server.on('secureConnection', (socket) => {
        const peer = getVerifiedPeerIdentity(socket);
        if (!peer || !mayConnectController(peer, peer)) {
          socket.destroy();
          return;
        }
        this.handleConnection(socket, callbacks, peer);
      });
      server.on('tlsClientError', (err) => this.logger.warn('Controlador TLS rechazado', { error: err.message }));
      this.server = server;
    } else {
      this.server = net.createServer((socket) => this.handleConnection(socket, callbacks, null));
    }

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, '0.0.0.0', () => {
        this.logger.info(`Servidor de Semáforos escuchando en ${this.security.mode === 'secure' ? 'tls' : 'tcp'}://0.0.0.0:${port}`);
        resolve();
      });
    });
  }

  public isControllerConnected(controllerId: string): boolean {
    const socket = this.connections.get(controllerId);
    return Boolean(socket && !socket.destroyed);
  }

  public async sendSetStateCommand(
    controllerId: string,
    targetColor: TrafficLightColor,
    controlMode: TrafficLightControlMode,
    requestedBy: string,
    reason: string
  ): Promise<ActuatorCommandResult> {
    const socket = this.connections.get(controllerId);
    if (!socket || socket.destroyed) {
      return {
        delivered: false,
        acknowledged: false,
        currentColor: targetColor,
        controlMode,
        message: `Controlador ${controllerId} no conectado por TCP`
      };
    }

    const commandId = crypto.randomUUID();
    const frame: TcpFrame<SetStatePayload> = {
      type: 'SET_STATE',
      controllerId,
      seq: ++this.seqCounter,
      timestamp: new Date().toISOString(),
      payload: {
        commandId,
        targetColor,
        controlMode,
        requestedBy,
        reason
      }
    };

    return this.dispatchWithAck(socket, commandId, frame, targetColor, controlMode);
  }

  public async sendSetModeCommand(
    controllerId: string,
    controlMode: TrafficLightControlMode,
    requestedBy: string,
    reason: string
  ): Promise<ActuatorCommandResult> {
    const socket = this.connections.get(controllerId);
    if (!socket || socket.destroyed) {
      return {
        delivered: false,
        acknowledged: false,
        currentColor: 'GREEN',
        controlMode,
        message: `Controlador ${controllerId} no conectado por TCP`
      };
    }

    const commandId = crypto.randomUUID();
    const frame: TcpFrame<SetModePayload> = {
      type: 'SET_MODE',
      controllerId,
      seq: ++this.seqCounter,
      timestamp: new Date().toISOString(),
      payload: {
        commandId,
        controlMode,
        requestedBy,
        reason
      }
    };

    return this.dispatchWithAck(socket, commandId, frame, 'GREEN', controlMode);
  }

  public async stop(): Promise<void> {
    for (const pending of this.pendingCommands.values()) {
      clearTimeout(pending.timer);
      pending.resolve(this.failedAck(pending, 'Servidor TCP detenido'));
    }
    this.pendingCommands.clear();

    for (const socket of this.connections.values()) {
      socket.destroy();
    }
    this.connections.clear();

    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }

  private dispatchWithAck<T>(
    socket: Socket,
    commandId: string,
    frame: TcpFrame<T>,
    fallbackColor: TrafficLightColor,
    fallbackMode: TrafficLightControlMode
  ): Promise<ActuatorCommandResult> {
    return new Promise<ActuatorCommandResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(commandId);
        resolve({
          delivered: true,
          acknowledged: false,
          currentColor: fallbackColor,
          controlMode: fallbackMode,
          message: `Timeout esperando COMMAND_ACK TCP de ${frame.controllerId}`
        });
      }, 3000);

      this.pendingCommands.set(commandId, {
        resolve,
        timer,
        fallbackColor,
        fallbackMode,
        socket,
        controllerId: frame.controllerId
      });

      socket.write(serializeTcpFrame(frame));
    });
  }

  private failedAck(pending: PendingCommand, message: string): ActuatorCommandResult {
    return {
      delivered: true, acknowledged: false,
      currentColor: pending.fallbackColor, controlMode: pending.fallbackMode, message
    };
  }

  private handleConnection(socket: Socket, callbacks: TcpTrafficLightCallbacks, verifiedIdentity: string | null): void {
    const decoder = new TcpFrameDecoder();
    let registeredControllerId: string | null = null;
    let lastSeq = -1;
    const registrationTimer = setTimeout(() => socket.destroy(), 5000);

    socket.setNoDelay(true);
    socket.setTimeout(40_000, () => socket.destroy());

    socket.on('data', (chunk) => {
      let frames: TcpFrame[];
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        this.logger.warn('Trama TCP malformada descartada', {
          error: err instanceof Error ? err.message : String(err)
        });
        socket.destroy();
        return;
      }

      for (const frame of frames) {
        if (frame.seq <= lastSeq ||
          (registeredControllerId !== null && frame.controllerId !== registeredControllerId) ||
          (registeredControllerId === null && frame.type !== 'HELLO')) {
          socket.destroy();
          return;
        }
        lastSeq = frame.seq;
        if (frame.type === 'HELLO') {
          if (registeredControllerId !== null || !validHello(frame.payload) ||
            (verifiedIdentity !== null && !mayConnectController(verifiedIdentity, frame.controllerId)) ||
            this.isControllerConnected(frame.controllerId)) {
            socket.destroy();
            return;
          }
          clearTimeout(registrationTimer);
          registeredControllerId = frame.controllerId;
          this.connections.set(frame.controllerId, socket);
          socket.write(
            serializeTcpFrame({
              type: 'WELCOME',
              controllerId: frame.controllerId,
              seq: ++this.seqCounter,
              timestamp: new Date().toISOString(),
              payload: { accepted: true, server: 'MVTS-Gestor-Semaforos' }
            })
          );
          void callbacks.onHello(frame.controllerId, frame.payload).catch((err: unknown) => {
            this.logger.warn('Error registrando controlador', { error: String(err) });
            socket.destroy();
          });
        } else if (frame.type === 'STATE_REPORT') {
          if (!validStateReport(frame.payload)) {
            socket.destroy();
            return;
          }
          void callbacks.onStateReport(frame.controllerId, frame.payload).catch((err: unknown) => {
            this.logger.warn('Error procesando reporte de semáforo', { error: String(err) });
          });
        } else if (frame.type === 'HEARTBEAT') {
          socket.write(
            serializeTcpFrame({
              type: 'HEARTBEAT_ACK',
              controllerId: frame.controllerId,
              seq: ++this.seqCounter,
              timestamp: new Date().toISOString(),
              payload: { alive: true }
            })
          );
        } else if (frame.type === 'COMMAND_ACK') {
          if (!validCommandAck(frame.payload)) {
            socket.destroy();
            return;
          }
          const ack = frame.payload;
          const pending = this.pendingCommands.get(ack.commandId);
          if (pending) {
            if (pending.socket !== socket || pending.controllerId !== frame.controllerId) {
              socket.destroy();
              return;
            }
            clearTimeout(pending.timer);
            this.pendingCommands.delete(ack.commandId);
            pending.resolve({
              delivered: true,
              acknowledged: ack.accepted,
              currentColor: ack.currentColor,
              controlMode: ack.controlMode,
              message: ack.message
            });
          }
        } else {
          socket.destroy();
          return;
        }
      }
    });

    const cleanup = (): void => {
      clearTimeout(registrationTimer);
      for (const [id, pending] of this.pendingCommands) {
        if (pending.socket === socket) {
          clearTimeout(pending.timer);
          this.pendingCommands.delete(id);
          pending.resolve(this.failedAck(pending, 'Conexión del controlador cerrada sin ACK'));
        }
      }
      if (registeredControllerId && this.connections.get(registeredControllerId) === socket) {
        this.connections.delete(registeredControllerId);
        void callbacks.onDisconnect(registeredControllerId).catch((err: unknown) => {
          this.logger.warn('Error registrando desconexión de controlador', { error: String(err) });
        });
      }
    };

    socket.on('close', cleanup);
    socket.on('error', (err) => {
      this.logger.warn('Error en socket TCP de controlador', {
        controllerId: registeredControllerId ?? 'UNKNOWN',
        error: err.message
      });
    });
  }
}
