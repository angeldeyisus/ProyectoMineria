import { describe, expect, it } from 'vitest';
import {
  serializeTcpFrame,
  TcpFrame,
  TcpFrameDecoder,
  validateCommandAckPayload,
  validateHelloPayload,
  validateSetModePayload,
  validateSetStatePayload,
  validateStateReportPayload
} from '../../src/shared/protocols/TcpProtocol';

describe('TcpProtocol & TcpFrameDecoder', () => {
  it('ensambla correctamente una trama TCP fragmentada en múltiples chunks', () => {
    const decoder = new TcpFrameDecoder();
    const frame: TcpFrame = {
      type: 'STATE_REPORT',
      controllerId: 'SEM-02',
      seq: 1,
      timestamp: '2026-12-03T00:00:00.000Z',
      payload: { color: 'RED', controlMode: 'AUTO', queuedVehiclesSensor: 3, reason: 'Ciclo' }
    };

    const raw = serializeTcpFrame(frame);
    const part1 = raw.slice(0, 18);
    const part2 = raw.slice(18, 45);
    const part3 = raw.slice(45);

    expect(decoder.push(part1)).toHaveLength(0);
    expect(decoder.push(part2)).toHaveLength(0);
    const decoded = decoder.push(part3);

    expect(decoded).toHaveLength(1);
    expect(decoded[0].controllerId).toBe('SEM-02');
    expect(decoded[0].type).toBe('STATE_REPORT');
  });

  it('separa múltiples tramas TCP coalescidas en un solo paquete', () => {
    const decoder = new TcpFrameDecoder();
    const f1: TcpFrame = {
      type: 'HEARTBEAT',
      controllerId: 'SEM-01',
      seq: 1,
      timestamp: '2026-12-03T00:00:00.000Z',
      payload: {}
    };
    const f2: TcpFrame = {
      type: 'COMMAND_ACK',
      controllerId: 'SEM-01',
      seq: 2,
      timestamp: '2026-12-03T00:00:01.000Z',
      payload: { commandId: 'cmd-1', accepted: true }
    };

    const combined = serializeTcpFrame(f1) + serializeTcpFrame(f2);
    const decoded = decoder.push(Buffer.from(combined, 'utf8'));

    expect(decoded).toHaveLength(2);
    expect(decoded[0].type).toBe('HEARTBEAT');
    expect(decoded[1].type).toBe('COMMAND_ACK');
  });

  it('lanza error cuando la trama carece de campos obligatorios', () => {
    const decoder = new TcpFrameDecoder();
    expect(() => decoder.push('{"foo":"bar"}\n')).toThrow(/Trama TCP inválida/);
  });

  it('rechaza tipos desconocidos, secuencias negativas o payloads no objeto', () => {
    const decoder = new TcpFrameDecoder();
    expect(() =>
      decoder.push(
        JSON.stringify({
          type: 'FAKE_TYPE',
          controllerId: 'SEM-01',
          seq: 1,
          timestamp: '2026-12-03T00:00:00.000Z',
          payload: {}
        }) + '\n'
      )
    ).toThrow(/tipo de trama desconocido/);

    expect(() =>
      decoder.push(
        JSON.stringify({
          type: 'HEARTBEAT',
          controllerId: 'SEM-01',
          seq: -1,
          timestamp: '2026-12-03T00:00:00.000Z',
          payload: {}
        }) + '\n'
      )
    ).toThrow(/seq/);

    expect(() =>
      decoder.push(
        JSON.stringify({
          type: 'HEARTBEAT',
          controllerId: 'SEM-01',
          seq: 1,
          timestamp: '2026-12-03T00:00:00.000Z',
          payload: ['not-an-object']
        }) + '\n'
      )
    ).toThrow(/payload/);
  });

  it('rechaza tramas o buffers que exceden el límite máximo de bytes', () => {
    const decoder = new TcpFrameDecoder(128);
    expect(() => decoder.push('x'.repeat(130))).toThrow(/excede/);
    expect(() => decoder.push('x'.repeat(200) + '\n')).toThrow(/excede/);
  });

  it('valida estrictamente los payloads HELLO, STATE_REPORT, SET_STATE, SET_MODE y COMMAND_ACK', () => {
    expect(
      validateHelloPayload({
        name: 'Intersección Central',
        zone: 'Intersección Central',
        nodeId: 'N_INT_CENTRAL',
        firmwareVersion: '2.4.1-MVTS',
        color: 'GREEN',
        controlMode: 'AUTO'
      }).nodeId
    ).toBe('N_INT_CENTRAL');
    expect(() => validateHelloPayload({ name: 'X', color: 'BLUE' })).toThrow(/HELLO inválido/);

    expect(
      validateStateReportPayload({
        color: 'RED',
        controlMode: 'MANUAL',
        queuedVehiclesSensor: 2,
        reason: 'Cola detectada'
      }).queuedVehiclesSensor
    ).toBe(2);
    expect(() =>
      validateStateReportPayload({
        color: 'RED',
        controlMode: 'MANUAL',
        queuedVehiclesSensor: -1,
        reason: 'Inválido'
      })
    ).toThrow(/STATE_REPORT inválido/);

    expect(
      validateSetStatePayload({
        commandId: 'cmd-1',
        targetColor: 'RED',
        controlMode: 'MANUAL',
        requestedBy: 'operator',
        reason: 'Despeje'
      }).targetColor
    ).toBe('RED');
    expect(() =>
      validateSetStatePayload({
        commandId: '',
        targetColor: 'PURPLE',
        controlMode: 'MANUAL',
        requestedBy: 'operator',
        reason: 'Bad'
      })
    ).toThrow(/SET_STATE inválido/);

    expect(
      validateSetModePayload({
        commandId: 'cmd-2',
        controlMode: 'AUTO',
        requestedBy: 'operator',
        reason: 'Restaurar'
      }).controlMode
    ).toBe('AUTO');
    expect(() =>
      validateSetModePayload({
        commandId: 'cmd-2',
        controlMode: 'SEMI',
        requestedBy: 'operator',
        reason: 'Bad'
      })
    ).toThrow(/SET_MODE inválido/);

    expect(
      validateCommandAckPayload({
        commandId: 'cmd-1',
        accepted: true,
        currentColor: 'RED',
        controlMode: 'MANUAL',
        message: 'OK'
      }).accepted
    ).toBe(true);
    expect(() =>
      validateCommandAckPayload({
        commandId: 'cmd-1',
        accepted: 'yes',
        currentColor: 'RED',
        controlMode: 'MANUAL',
        message: 'Bad'
      })
    ).toThrow(/COMMAND_ACK inválido/);
  });
});
