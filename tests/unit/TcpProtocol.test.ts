import { describe, expect, it } from 'vitest';
import { serializeTcpFrame, TcpFrame, TcpFrameDecoder } from '../../src/shared/protocols/TcpProtocol';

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
});
