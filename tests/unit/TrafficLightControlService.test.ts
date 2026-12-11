import { describe, expect, it } from 'vitest';
import { TrafficLightControlService } from '../../src/services/traffic-light-manager/application/TrafficLightControlService';
import {
  ActuatorCommandResult,
  ITrafficLightActuatorGateway
} from '../../src/services/traffic-light-manager/domain/ITrafficLightActuatorGateway';
import {
  TrafficLight,
  TrafficLightColor,
  TrafficLightControlMode,
  TrafficLightStateChange
} from '../../src/shared/domain/entities/TrafficLight';
import { ILogger } from '../../src/shared/domain/ports/ILogger';
import { IMessagePublisher } from '../../src/shared/domain/ports/IMessagingPort';
import {
  ITrafficLightReader,
  ITrafficLightWriter
} from '../../src/shared/domain/ports/ITrafficLightRepository';
import { mapXYToCoordinates } from '../../src/shared/domain/value-objects/Coordinates';

class InMemoryLightRepo implements ITrafficLightReader, ITrafficLightWriter {
  private readonly lights = new Map<string, TrafficLight>();
  public readonly history: TrafficLightStateChange[] = [];

  constructor(initial: TrafficLight[]) {
    for (const l of initial) this.lights.set(l.id, l);
  }
  findAll(): TrafficLight[] { return Array.from(this.lights.values()); }
  findById(id: string): TrafficLight | undefined { return this.lights.get(id); }
  findHistory(): TrafficLightStateChange[] { return this.history; }
  upsert(light: TrafficLight): void { this.lights.set(light.id, light); }
  setConnectionStatus(id: string, connected: boolean, updatedAt: string): void {
    const l = this.lights.get(id);
    if (l) this.lights.set(id, { ...l, connected, updatedAt });
  }
  recordStateChange(change: TrafficLightStateChange): void { this.history.push(change); }
}

const noopLogger: ILogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

describe('TrafficLightControlService (SRP + DIP)', () => {
  it('envía comando al actuador TCP, persiste estado e historial y publica evento retenido', async () => {
    const repo = new InMemoryLightRepo([
      {
        id: 'SEM-02',
        name: 'Intersección Central',
        zone: 'Intersección Central',
        nodeId: 'N_INT_CENTRAL',
        coordinates: mapXYToCoordinates(505, 325),
        color: 'RED',
        controlMode: 'AUTO',
        connected: true,
        queuedVehiclesSensor: 3,
        lastChangedBy: 'AUTO',
        lastChangeReason: 'Ciclo',
        updatedAt: new Date().toISOString()
      }
    ]);

    const sentCommands: Array<{ id: string; color: TrafficLightColor; mode: TrafficLightControlMode }> = [];
    const gateway: ITrafficLightActuatorGateway = {
      isControllerConnected: () => true,
      sendSetStateCommand: async (id, color, mode): Promise<ActuatorCommandResult> => {
        sentCommands.push({ id, color, mode });
        return {
          delivered: true,
          acknowledged: true,
          currentColor: color,
          controlMode: mode,
          message: 'ACK OK'
        };
      },
      sendSetModeCommand: async (_id, mode): Promise<ActuatorCommandResult> => ({
        delivered: true,
        acknowledged: true,
        currentColor: 'GREEN',
        controlMode: mode,
        message: 'MODE OK'
      })
    };

    const published: Array<{ topic: string; retain?: boolean }> = [];
    const publisher: IMessagePublisher = {
      publish: async (topic, _payload, opts) => {
        published.push({ topic, retain: opts?.retain });
      }
    };

    const service = new TrafficLightControlService(repo, repo, gateway, publisher, noopLogger);

    const result = await service.changeLightState({
      trafficLightId: 'SEM-02',
      targetColor: 'GREEN',
      controlMode: 'MANUAL',
      requestedBy: 'OPERADOR_1',
      reason: 'Despeje de congestión',
      sourceProtocol: 'REST'
    });

    expect(result.previousColor).toBe('RED');
    expect(result.trafficLight.color).toBe('GREEN');
    expect(result.deliveredOverTcp).toBe(true);
    expect(sentCommands).toEqual([{ id: 'SEM-02', color: 'GREEN', mode: 'MANUAL' }]);
    expect(repo.history).toHaveLength(1);
    expect(published.some((p) => p.retain === true)).toBe(true);
  });

  it('rechaza colores inválidos respetando reglas de dominio', async () => {
    const repo = new InMemoryLightRepo([]);
    const gateway: ITrafficLightActuatorGateway = {
      isControllerConnected: () => false,
      sendSetStateCommand: async () => { throw new Error('no llamado'); },
      sendSetModeCommand: async () => { throw new Error('no llamado'); }
    };
    const publisher: IMessagePublisher = { publish: async () => {} };
    const service = new TrafficLightControlService(repo, repo, gateway, publisher, noopLogger);

    await expect(
      service.changeLightState({
        trafficLightId: 'SEM-01',
        targetColor: 'BLUE',
        requestedBy: 'OP',
        reason: 'Test',
        sourceProtocol: 'REST'
      })
    ).rejects.toThrow(/Color de semáforo inválido/);
  });

  it('no registra cambios físicos si el controlador está desconectado o niega el ACK', async () => {
    const original: TrafficLight = {
      id: 'SEM-02', name: 'Intersección Central', zone: 'Intersección Central',
      nodeId: 'N_INT_CENTRAL', coordinates: mapXYToCoordinates(505, 325),
      color: 'RED', controlMode: 'AUTO', connected: false, queuedVehiclesSensor: 0,
      lastChangedBy: 'AUTO', lastChangeReason: 'Ciclo', updatedAt: new Date().toISOString()
    };
    const repo = new InMemoryLightRepo([original]);
    let connected = false;
    const gateway: ITrafficLightActuatorGateway = {
      isControllerConnected: () => connected,
      sendSetStateCommand: async () => ({
        delivered: true, acknowledged: false, currentColor: 'RED',
        controlMode: 'AUTO', message: 'Sin confirmación'
      }),
      sendSetModeCommand: async () => ({
        delivered: true, acknowledged: false, currentColor: 'RED',
        controlMode: 'AUTO', message: 'Sin confirmación'
      })
    };
    const service = new TrafficLightControlService(repo, repo, gateway, { publish: async () => {} }, noopLogger);
    const input = {
      trafficLightId: 'SEM-02', targetColor: 'GREEN', controlMode: 'MANUAL',
      requestedBy: 'operador', reason: 'Despeje', sourceProtocol: 'REST' as const
    };
    await expect(service.changeLightState(input)).rejects.toThrow(/desconectado/);
    connected = true;
    await expect(service.changeLightState(input)).rejects.toThrow(/No se confirmó/);
    await expect(service.setControlMode('SEM-02', 'MANUAL', 'operador', 'Modo')).rejects.toThrow(/No se confirmó/);
    expect(repo.findById('SEM-02')).toEqual(original);
    expect(repo.history).toHaveLength(0);
  });
});
