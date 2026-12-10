import crypto from 'node:crypto';
import net, { Server, Socket } from 'node:net';
import tls, { TLSSocket } from 'node:tls';
import { TrafficLightColor, TrafficLightControlMode } from '../../../shared/domain/entities/TrafficLight';
import { ILogger } from '../../../shared/domain/ports/ILogger';
import {
  CommandAckPayload,
  ErrorPayload,
  HelloPayload,
  MAX_TCP_FRAME_BYTES,
  serializeTcpFrame,
  SetModePayload,
  SetStatePayload,
  StateReportPayload,
  TcpFrame,
  TcpFrameDecoder,
  validateCommandAckPayload,
  validateHeartbeatPayload,
  validateHelloPayload,
  validateStateReportPayload,
  WelcomePayload
} from '../../../shared/protocols/TcpProtocol';
import {
  loadSecurityConfig,
  MvtsSecurityConfig,
  readIdentityMaterials
} from '../../../shared/security/SecurityConfig';
import { isControllerIdentity, mayConnectController } from '../../../shared/security/SecurityPolicy';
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

export interface TcpTrafficLightServerOptions {
  readonly security?: MvtsSecurityConfig;
  readonly handshakeTimeoutMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
  readonly maxFrameBytes?: number;
  readonly maxConnections?: number;
  readonly maxFramesPerWindow?: number;
  readonly rateWindowMs?: number;
  readonly maxPendingCommandsPerController?: number;
}

interface PendingCommand {
  readonly controllerId: string;
  readonly socket: Socket;
  resolve: (result: ActuatorCommandResult) => void;
  timer: NodeJS.Timeout;
  fallbackColor: TrafficLightColor;
  fallbackMode: TrafficLightControlMode;
}

/**
 * Servidor de Sockets TCP/TLS para controladores de semáforo de campo.
 * Implementa ITrafficLightActuatorGateway (DIP) respetando el protocolo bidireccional
 * delimitado por tramas NDJSON con mTLS en modo secure, vinculación estricta
 * de controllerId a la sesión autenticada, keepalive y correlación segura de ACKs.
 */
export class TcpTrafficLightServer implements ITrafficLightActuatorGateway {
  private server: Server | null = null;
  private readonly connections = new Map<string, Socket>();
  private readonly activeSockets = new Set<Socket>();
  private readonly pendingCommands = new Map<string, PendingCommand>();
  private seqCounter = 0;

  private readonly security: MvtsSecurityConfig;
  private readonly handshakeTimeoutMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly maxFrameBytes: number;
  private readonly maxConnections: number;
  private readonly maxFramesPerWindow: number;
  private readonly rateWindowMs: number;
  private readonly maxPendingCommandsPerController: number;

  constructor(
    private readonly logger: ILogger,
    options?: TcpTrafficLightServerOptions
  ) {
    this.security = options?.security ?? loadSecurityConfig();
    this.handshakeTimeoutMs = options?.handshakeTimeoutMs ?? 5_000;
    this.heartbeatTimeoutMs = options?.heartbeatTimeoutMs ?? 35_000;
    this.commandTimeoutMs = options?.commandTimeoutMs ?? 3_000;
    this.maxFrameBytes = options?.maxFrameBytes ?? MAX_TCP_FRAME_BYTES;
    this.maxConnections = options?.maxConnections ?? 32;
    this.maxFramesPerWindow = options?.maxFramesPerWindow ?? 60;
    this.rateWindowMs = options?.rateWindowMs ?? 10_000;
    this.maxPendingCommandsPerController = options?.maxPendingCommandsPerController ?? 20;
  }

  public async start(port: number, callbacks: TcpTrafficLightCallbacks): Promise<void> {
    if (this.security.mode === 'secure') {
      const materials = readIdentityMaterials(this.security, 'traffic-light-manager');
      const tlsServer = tls.createServer(
        {
          ca: materials.ca,
          cert: materials.cert,
          key: materials.key,
          requestCert: true,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2'
        },
        (socket) => {
          this.handleConnection(socket, callbacks);
        }
      );

      tlsServer.on('tlsClientError', (err, tlsSocket) => {
        this.logger.warn('Conexión TLS rechazada en servidor TCP de semáforos', {
          error: err.message,
          remoteAddress: tlsSocket.remoteAddress ?? 'UNKNOWN'
        });
      });

      this.server = tlsServer;
    } else {
      this.logger.warn('Servidor TCP de Semáforos iniciando en modo demo sin cifrado TLS ni mTLS');
      this.server = net.createServer((socket) => {
        this.handleConnection(socket, callbacks);
      });
    }

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, '0.0.0.0', () => {
        const boundPort = this.getPort() ?? port;
        const scheme = this.security.mode === 'secure' ? 'tcps' : 'tcp';
        this.logger.info(`Servidor TCP de Semáforos escuchando en ${scheme}://0.0.0.0:${boundPort}`, {
          securityMode: this.security.mode
        });
        resolve();
      });
    });
  }

  public getPort(): number | null {
    if (!this.server) return null;
    const address = this.server.address();
    return address && typeof address !== 'string' ? address.port : null;
  }

  public isControllerConnected(controllerId: string): boolean {
    const socket = this.connections.get(controllerId);
    return Boolean(socket && !socket.destroyed && socket.writable);
  }

  public async sendSetStateCommand(
    controllerId: string,
    targetColor: TrafficLightColor,
    controlMode: TrafficLightControlMode,
    requestedBy: string,
    reason: string
  ): Promise<ActuatorCommandResult> {
    const socket = this.connections.get(controllerId);
    if (!socket || socket.destroyed || !socket.writable) {
      return {
        delivered: false,
        acknowledged: false,
        currentColor: targetColor,
        controlMode,
        message: `Controlador ${controllerId} no conectado por TCP`
      };
    }

    if (this.countPendingForController(controllerId) >= this.maxPendingCommandsPerController) {
      return {
        delivered: false,
        acknowledged: false,
        currentColor: targetColor,
        controlMode,
        message: `Demasiados comandos pendientes para ${controllerId}`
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
    if (!socket || socket.destroyed || !socket.writable) {
      return {
        delivered: false,
        acknowledged: false,
        currentColor: 'GREEN',
        controlMode,
        message: `Controlador ${controllerId} no conectado por TCP`
      };
    }

    if (this.countPendingForController(controllerId) >= this.maxPendingCommandsPerController) {
      return {
        delivered: false,
        acknowledged: false,
        currentColor: 'GREEN',
        controlMode,
        message: `Demasiados comandos pendientes para ${controllerId}`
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
    for (const [commandId, pending] of this.pendingCommands.entries()) {
      clearTimeout(pending.timer);
      this.pendingCommands.delete(commandId);
      pending.resolve({
        delivered: false,
        acknowledged: false,
        currentColor: pending.fallbackColor,
        controlMode: pending.fallbackMode,
        message: `Servidor TCP detenido antes de recibir ACK de ${pending.controllerId}`
      });
    }

    for (const socket of this.activeSockets) {
      socket.destroy();
    }
    this.activeSockets.clear();
    this.connections.clear();

    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }

  private countPendingForController(controllerId: string): number {
    let count = 0;
    for (const pending of this.pendingCommands.values()) {
      if (pending.controllerId === controllerId) count++;
    }
    return count;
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
      }, this.commandTimeoutMs);

      this.pendingCommands.set(commandId, {
        controllerId: frame.controllerId,
        socket,
        resolve,
        timer,
        fallbackColor,
        fallbackMode
      });

      try {
        socket.write(serializeTcpFrame(frame));
      } catch (err) {
        clearTimeout(timer);
        this.pendingCommands.delete(commandId);
        resolve({
          delivered: false,
          acknowledged: false,
          currentColor: fallbackColor,
          controlMode: fallbackMode,
          message: `Error enviando comando TCP a ${frame.controllerId}: ${err instanceof Error ? err.message : String(err)}`
        });
      }
    });
  }

  private handleConnection(socket: Socket, callbacks: TcpTrafficLightCallbacks): void {
    if (this.activeSockets.size >= this.maxConnections) {
      this.logger.warn('Límite de conexiones TCP alcanzado; rechazando socket entrante', {
        maxConnections: this.maxConnections,
        remoteAddress: socket.remoteAddress ?? 'UNKNOWN'
      });
      socket.destroy();
      return;
    }

    let verifiedPeerIdentity: string | null = null;
    if (this.security.mode === 'secure') {
      verifiedPeerIdentity = getVerifiedPeerIdentity(socket as TLSSocket);
      if (!verifiedPeerIdentity || !isControllerIdentity(verifiedPeerIdentity)) {
        this.logger.warn('Identidad TLS de cliente no autorizada para canal TCP de semáforos', {
          peerIdentity: verifiedPeerIdentity ?? 'UNVERIFIED',
          remoteAddress: socket.remoteAddress ?? 'UNKNOWN'
        });
        this.writeErrorAndDestroy(
          socket,
          verifiedPeerIdentity ?? 'UNKNOWN',
          'UNAUTHORIZED_PEER',
          'Certificado de cliente no corresponde a un controlador de semáforo autorizado'
        );
        return;
      }
    }

    this.activeSockets.add(socket);
    const decoder = new TcpFrameDecoder(this.maxFrameBytes);
    let registeredControllerId: string | null = null;
    let lastClientSeq = 0;
    let windowStartedAt = Date.now();
    let framesInWindow = 0;
    let closed = false;
    let rejected = false;

    socket.setNoDelay(true);

    let handshakeTimer: NodeJS.Timeout | null = null;
    let inactivityTimer: NodeJS.Timeout | null = null;

    const resetInactivityTimer = (): void => {
      if (inactivityTimer) {
        clearTimeout(inactivityTimer);
        inactivityTimer = null;
      }
      if (this.heartbeatTimeoutMs > 0 && !closed && !rejected) {
        inactivityTimer = setTimeout(() => {
          rejectAndClose(
            'HEARTBEAT_TIMEOUT',
            `Sin actividad/heartbeat del controlador ${registeredControllerId ?? 'UNKNOWN'}`
          );
        }, this.heartbeatTimeoutMs);
        inactivityTimer.unref();
      }
    };

    const rejectAndClose = (code: string, message: string): void => {
      if (rejected || closed) return;
      rejected = true;
      this.logger.warn('Trama o sesión TCP de controlador rechazada', {
        code,
        message,
        controllerId: registeredControllerId ?? 'UNAUTHENTICATED',
        peerIdentity: verifiedPeerIdentity ?? 'DEMO'
      });
      this.writeErrorAndDestroy(
        socket,
        registeredControllerId ?? verifiedPeerIdentity ?? 'UNKNOWN',
        code,
        message
      );
    };

    if (this.handshakeTimeoutMs > 0) {
      handshakeTimer = setTimeout(() => {
        if (!registeredControllerId) {
          rejectAndClose('HANDSHAKE_TIMEOUT', 'Tiempo de espera agotado para HELLO inicial');
        }
      }, this.handshakeTimeoutMs);
      handshakeTimer.unref();
    }

    socket.on('data', (chunk) => {
      if (rejected || closed) return;

      let frames: TcpFrame[];
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        rejectAndClose('INVALID_FRAME', err instanceof Error ? err.message : String(err));
        return;
      }

      for (const frame of frames) {
        if (rejected || closed) return;

        const now = Date.now();
        if (now - windowStartedAt >= this.rateWindowMs) {
          windowStartedAt = now;
          framesInWindow = 0;
        }
        framesInWindow++;
        if (framesInWindow > this.maxFramesPerWindow) {
          rejectAndClose('RATE_LIMIT_EXCEEDED', 'Límite de tramas TCP por ventana excedido');
          return;
        }

        if (frame.seq <= lastClientSeq) {
          rejectAndClose('INVALID_SEQUENCE', `Número de secuencia inválido o repetido (${frame.seq})`);
          return;
        }
        lastClientSeq = frame.seq;
        resetInactivityTimer();

        if (frame.type === 'HELLO') {
          if (registeredControllerId !== null) {
            rejectAndClose('DUPLICATE_HELLO', 'Handshake HELLO duplicado en una sesión ya autenticada');
            return;
          }

          if (this.security.mode === 'secure') {
            if (!verifiedPeerIdentity || !mayConnectController(verifiedPeerIdentity, frame.controllerId)) {
              rejectAndClose(
                'IDENTITY_MISMATCH',
                `Identidad TLS ${verifiedPeerIdentity ?? 'UNKNOWN'} no autorizada para controllerId ${frame.controllerId}`
              );
              return;
            }
          } else if (!isControllerIdentity(frame.controllerId)) {
            rejectAndClose('UNKNOWN_CONTROLLER', `Identificador de controlador no permitido: ${frame.controllerId}`);
            return;
          }

          let helloPayload: HelloPayload;
          try {
            helloPayload = validateHelloPayload(frame.payload);
          } catch (err) {
            rejectAndClose('INVALID_HELLO_PAYLOAD', err instanceof Error ? err.message : String(err));
            return;
          }

          const existing = this.connections.get(frame.controllerId);
          if (existing && !existing.destroyed && existing !== socket) {
            rejectAndClose(
              'CONTROLLER_ALREADY_CONNECTED',
              `Ya existe una sesión activa para ${frame.controllerId}`
            );
            return;
          }

          if (handshakeTimer) {
            clearTimeout(handshakeTimer);
            handshakeTimer = null;
          }
          registeredControllerId = frame.controllerId;
          this.connections.set(registeredControllerId, socket);

          const welcome: TcpFrame<WelcomePayload> = {
            type: 'WELCOME',
            controllerId: registeredControllerId,
            seq: ++this.seqCounter,
            timestamp: new Date().toISOString(),
            payload: {
              accepted: true,
              server: 'MVTS-Gestor-Semaforos',
              authenticatedIdentity: verifiedPeerIdentity ?? registeredControllerId
            }
          };
          socket.write(serializeTcpFrame(welcome));

          void callbacks.onHello(registeredControllerId, helloPayload).catch((err) => {
            this.logger.error('Error procesando HELLO de controlador', {
              controllerId: registeredControllerId,
              error: err instanceof Error ? err.message : String(err)
            });
          });
          continue;
        }

        if (registeredControllerId === null) {
          rejectAndClose('HANDSHAKE_REQUIRED', `Trama ${frame.type} rechazada antes de completar HELLO`);
          return;
        }

        if (
          frame.controllerId !== registeredControllerId ||
          (this.security.mode === 'secure' && verifiedPeerIdentity !== frame.controllerId)
        ) {
          rejectAndClose(
            'CONTROLLER_ID_MISMATCH',
            `Trama con controllerId ${frame.controllerId} rechazada en sesión de ${registeredControllerId}`
          );
          return;
        }

        if (frame.type === 'STATE_REPORT') {
          let reportPayload: StateReportPayload;
          try {
            reportPayload = validateStateReportPayload(frame.payload);
          } catch (err) {
            rejectAndClose('INVALID_STATE_REPORT', err instanceof Error ? err.message : String(err));
            return;
          }
          void callbacks.onStateReport(registeredControllerId, reportPayload).catch((err) => {
            this.logger.error('Error procesando STATE_REPORT de controlador', {
              controllerId: registeredControllerId,
              error: err instanceof Error ? err.message : String(err)
            });
          });
        } else if (frame.type === 'HEARTBEAT') {
          try {
            validateHeartbeatPayload(frame.payload);
          } catch (err) {
            rejectAndClose('INVALID_HEARTBEAT', err instanceof Error ? err.message : String(err));
            return;
          }
          socket.write(
            serializeTcpFrame({
              type: 'HEARTBEAT_ACK',
              controllerId: registeredControllerId,
              seq: ++this.seqCounter,
              timestamp: new Date().toISOString(),
              payload: { alive: true }
            })
          );
        } else if (frame.type === 'COMMAND_ACK') {
          let ack: CommandAckPayload;
          try {
            ack = validateCommandAckPayload(frame.payload);
          } catch (err) {
            rejectAndClose('INVALID_COMMAND_ACK', err instanceof Error ? err.message : String(err));
            return;
          }

          const pending = this.pendingCommands.get(ack.commandId);
          if (!pending) {
            this.logger.warn('COMMAND_ACK recibido para comando desconocido o expirado', {
              controllerId: registeredControllerId,
              commandId: ack.commandId
            });
            this.writeErrorFrame(
              socket,
              registeredControllerId,
              'UNKNOWN_COMMAND_ACK',
              `commandId ${ack.commandId} desconocido o expirado`
            );
            continue;
          }

          if (pending.controllerId !== registeredControllerId || pending.socket !== socket) {
            rejectAndClose(
              'UNAUTHORIZED_COMMAND_ACK',
              `COMMAND_ACK ${ack.commandId} de ${registeredControllerId} no corresponde al controlador/sesión origen (${pending.controllerId})`
            );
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
        } else {
          rejectAndClose('UNEXPECTED_FRAME_TYPE', `Tipo de trama no permitido desde controlador: ${frame.type}`);
          return;
        }
      }
    });

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      if (inactivityTimer) {
        clearTimeout(inactivityTimer);
        inactivityTimer = null;
      }
      this.activeSockets.delete(socket);

      for (const [commandId, pending] of this.pendingCommands.entries()) {
        if (pending.socket === socket) {
          clearTimeout(pending.timer);
          this.pendingCommands.delete(commandId);
          pending.resolve({
            delivered: true,
            acknowledged: false,
            currentColor: pending.fallbackColor,
            controlMode: pending.fallbackMode,
            message: `Conexión TCP cerrada antes de recibir COMMAND_ACK de ${pending.controllerId}`
          });
        }
      }

      if (registeredControllerId && this.connections.get(registeredControllerId) === socket) {
        this.connections.delete(registeredControllerId);
        void callbacks.onDisconnect(registeredControllerId).catch((err) => {
          this.logger.error('Error procesando desconexión de controlador', {
            controllerId: registeredControllerId,
            error: err instanceof Error ? err.message : String(err)
          });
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

  private writeErrorFrame(socket: Socket, controllerId: string, code: string, message: string): void {
    if (socket.destroyed || !socket.writable) return;
    const frame: TcpFrame<ErrorPayload> = {
      type: 'ERROR',
      controllerId,
      seq: ++this.seqCounter,
      timestamp: new Date().toISOString(),
      payload: { code, message }
    };
    try {
      socket.write(serializeTcpFrame(frame));
    } catch {
      // Ignorar fallos de escritura al cerrar conexión
    }
  }

  private writeErrorAndDestroy(socket: Socket, controllerId: string, code: string, message: string): void {
    this.writeErrorFrame(socket, controllerId, code, message);
    if (!socket.destroyed) {
      socket.end(() => socket.destroy());
      setTimeout(() => {
        if (!socket.destroyed) socket.destroy();
      }, 100).unref();
    }
  }
}
