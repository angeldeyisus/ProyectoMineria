import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { CongestionEvent } from '../../../shared/domain/entities/CongestionEvent';
import { MaterialDelivery } from '../../../shared/domain/entities/MaterialDelivery';
import { TrafficLight, TrafficLightColor, TrafficLightControlMode } from '../../../shared/domain/entities/TrafficLight';
import { Vehicle } from '../../../shared/domain/entities/Vehicle';
import { ILogger } from '../../../shared/domain/ports/ILogger';
import { MINE_MAP_DIMENSIONS, MINE_NODES, MINE_ROADS } from '../../../shared/domain/value-objects/MineTopology';
import { ProtocolTraceEvent } from '../../../shared/protocols/MqttTopics';
import { ClientToServerWsMessage, ServerToClientWsMessage } from '../../../shared/protocols/WsProtocol';
import { WebPrincipal } from '../../../shared/security/WebAuth';
import { WS_SUBPROTOCOL, WebSecurity } from '../../../shared/security/WebSecurity';
import { IRealtimeNotificationGateway } from '../domain/IRealtimeNotificationGateway';

const COLORS: readonly string[] = ['GREEN', 'YELLOW', 'RED'];
const MODES: readonly string[] = ['AUTO', 'MANUAL'];
const MAX_WS_PAYLOAD_BYTES = 8 * 1024;

export interface WebSocketGatewayDeps {
  getSnapshotData: () => {
    vehicles: Vehicle[];
    trafficLights: TrafficLight[];
    activeCongestions: CongestionEvent[];
    recentDeliveries: MaterialDelivery[];
  };
  onOverrideTrafficLight: (cmd: {
    trafficLightId: string;
    targetColor: TrafficLightColor;
    controlMode: TrafficLightControlMode;
    requestedBy: string;
    reason: string;
  }) => Promise<{ success: boolean; message: string }>;
  onResolveCongestion: (congestionId: string) => Promise<void>;
}

/**
 * Servidor WebSocket (Full-Duplex sobre TCP/HTTP) para el Centro de Control (PC Operador).
 * Implementa IRealtimeNotificationGateway (DIP).
 */
export class WebSocketGateway implements IRealtimeNotificationGateway {
  private wss: WebSocketServer | null = null;
  private readonly recentTraces: ProtocolTraceEvent[] = [];

  constructor(private readonly logger: ILogger) {}

  public attach(httpServer: http.Server, deps: WebSocketGatewayDeps, security?: WebSecurity): void {
    // Seguridad del upgrade: origen + token con rol de operador (modo seguro).
    const principals = new WeakMap<http.IncomingMessage, WebPrincipal | null>();
    this.wss = new WebSocketServer({
      server: httpServer,
      path: '/ws',
      maxPayload: MAX_WS_PAYLOAD_BYTES,
      handleProtocols: (protocols) => (protocols.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false),
      verifyClient: (info, done) => {
        if (!security) {
          done(true);
          return;
        }
        const decision = security.authenticateUpgrade(info.req, 'control-lights');
        if (!decision.ok) {
          this.logger.warn('Upgrade WebSocket rechazado', { reason: decision.reason, origin: info.origin });
          done(false, decision.status, decision.reason);
          return;
        }
        principals.set(info.req, decision.principal);
        done(true);
      }
    });

    this.wss.on('connection', (ws, req) => {
      const principal = principals.get(req) ?? null;
      this.logger.info('Cliente Centro de Control conectado vía WebSocket', {
        totalClients: this.wss?.clients.size ?? 0
      });

      const snapshotData = deps.getSnapshotData();
      const snapshotMessage: ServerToClientWsMessage = {
        type: 'SNAPSHOT',
        payload: {
          mapDimensions: MINE_MAP_DIMENSIONS,
          nodes: MINE_NODES,
          roads: MINE_ROADS,
          ...snapshotData,
          recentTraces: this.recentTraces.slice(0, 40)
        }
      };
      this.send(ws, snapshotMessage);

      ws.on('message', async (raw) => {
        try {
          if (principal && principal.exp * 1000 <= Date.now()) {
            ws.close(4401, 'Sesion expirada');
            return;
          }
          const msg = JSON.parse(raw.toString('utf8')) as ClientToServerWsMessage;
          if (msg.type === 'OVERRIDE_TRAFFIC_LIGHT') {
            const p = msg.payload;
            if (!p || typeof p.trafficLightId !== 'string' || !COLORS.includes(p.targetColor) ||
                !MODES.includes(p.controlMode)) {
              throw new Error('Comando de semaforo invalido');
            }
            const result = await deps.onOverrideTrafficLight({
              ...p,
              requestedBy: principal?.subject ?? p.requestedBy,
              reason: String(p.reason ?? '').slice(0, 200)
            });
            this.send(ws, {
              type: 'COMMAND_RESULT',
              payload: {
                success: result.success,
                message: result.message,
                trafficLightId: msg.payload.trafficLightId
              }
            });
          } else if (msg.type === 'RESOLVE_CONGESTION') {
            if (typeof msg.payload?.congestionId !== 'string') throw new Error('Congestion invalida');
            await deps.onResolveCongestion(msg.payload.congestionId);
          }
        } catch (err) {
          this.send(ws, {
            type: 'COMMAND_RESULT',
            payload: {
              success: false,
              message: err instanceof Error ? err.message : 'Error procesando comando WebSocket'
            }
          });
        }
      });

      ws.on('close', () => {
        this.logger.info('Cliente Centro de Control desconectado de WebSocket');
      });
    });
  }

  public broadcastVehicleUpdate(vehicle: Vehicle): void {
    this.broadcast({ type: 'VEHICLE_UPDATE', payload: vehicle });
  }

  public broadcastTrafficLightUpdate(light: TrafficLight): void {
    this.broadcast({ type: 'TRAFFIC_LIGHT_UPDATE', payload: light });
  }

  public broadcastCongestionAlert(event: CongestionEvent): void {
    this.broadcast({ type: 'CONGESTION_ALERT', payload: event });
  }

  public broadcastCongestionResolved(event: CongestionEvent): void {
    this.broadcast({ type: 'CONGESTION_RESOLVED', payload: event });
  }

  public broadcastDeliveryRecorded(delivery: MaterialDelivery): void {
    this.broadcast({ type: 'DELIVERY_RECORDED', payload: delivery });
  }

  public broadcastProtocolTrace(trace: ProtocolTraceEvent): void {
    this.recentTraces.unshift(trace);
    if (this.recentTraces.length > 80) {
      this.recentTraces.pop();
    }
    this.broadcast({ type: 'PROTOCOL_TRACE', payload: trace });
  }

  public async close(): Promise<void> {
    if (!this.wss) return;
    for (const client of this.wss.clients) {
      client.close();
    }
    await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
    this.wss = null;
  }

  private broadcast(message: ServerToClientWsMessage): void {
    if (!this.wss) return;
    const serialized = JSON.stringify(message);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  private send(ws: WebSocket, message: ServerToClientWsMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }
}
