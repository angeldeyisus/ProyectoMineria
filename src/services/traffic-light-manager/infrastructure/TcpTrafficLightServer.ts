import crypto from 'node:crypto';
import net, { Server, Socket } from 'node:net';
import { TrafficLightColor, TrafficLightControlMode } from '../../../shared/domain/entities/TrafficLight';
import { ILogger } from '../../../shared/domain/ports/ILogger';
import {
  CommandAckPayload,
  HelloPayload,
  serializeTcpFrame,
  SetModePayload,
  SetStatePayload,
  StateReportPayload,
  TcpFrame,
  TcpFrameDecoder
} from '../../../shared/protocols/TcpProtocol';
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
}

/**
 * Servidor de Sockets TCP puros (node:net) para controladores de semáforo de campo.
 * Implementa ITrafficLightActuatorGateway (DIP) respetando el protocolo bidireccional
 * delimitado por tramas NDJSON con handshake, keepalive y correlación de ACKs.
 */
export class TcpTrafficLightServer implements ITrafficLightActuatorGateway {
  private server: Server | null = null;
  private readonly connections = new Map<string, Socket>();
  private readonly pendingCommands = new Map<string, PendingCommand>();
  private seqCounter = 0;

  constructor(private readonly logger: ILogger) {}

  public async start(port: number, callbacks: TcpTrafficLightCallbacks): Promise<void> {
    this.server = net.createServer((socket) => {
      this.handleConnection(socket, callbacks);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, '0.0.0.0', () => {
        this.logger.info(`Servidor TCP de Semáforos escuchando en tcp://0.0.0.0:${port}`);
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
        fallbackMode
      });

      socket.write(serializeTcpFrame(frame));
    });
  }

  private handleConnection(socket: Socket, callbacks: TcpTrafficLightCallbacks): void {
    const decoder = new TcpFrameDecoder();
    let registeredControllerId: string | null = null;

    socket.setNoDelay(true);

    socket.on('data', (chunk) => {
      let frames: TcpFrame[];
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        this.logger.warn('Trama TCP malformada descartada', {
          error: err instanceof Error ? err.message : String(err)
        });
        return;
      }

      for (const frame of frames) {
        if (frame.type === 'HELLO') {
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
          void callbacks.onHello(frame.controllerId, frame.payload as unknown as HelloPayload);
        } else if (frame.type === 'STATE_REPORT') {
          void callbacks.onStateReport(frame.controllerId, frame.payload as unknown as StateReportPayload);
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
          const ack = frame.payload as unknown as CommandAckPayload;
          const pending = this.pendingCommands.get(ack.commandId);
          if (pending) {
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
        }
      }
    });

    const cleanup = (): void => {
      if (registeredControllerId && this.connections.get(registeredControllerId) === socket) {
        this.connections.delete(registeredControllerId);
        void callbacks.onDisconnect(registeredControllerId);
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
