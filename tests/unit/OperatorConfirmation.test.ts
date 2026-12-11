import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

interface FakeElement {
  dataset: { cmd?: string };
  textContent: string;
  returnValue: string;
  value: string;
  listeners: Map<string, Array<() => void>>;
  addEventListener: (type: string, handler: () => void) => void;
  showModal: () => void;
  close: (value: string) => void;
  closest: () => FakeElement;
  appendChild: () => void;
  replaceChildren: () => void;
}

function operatorPage() {
  const script = fs.readFileSync(path.resolve(__dirname, '../../web/control-center/app.js'), 'utf8');
  const maps: Array<Map<string, unknown>> = [];
  class TrackedMap<K, V> extends Map<K, V> {
    constructor() {
      super();
      maps.push(this as unknown as Map<string, unknown>);
    }
  }
  const makeElement = (): FakeElement => ({
    dataset: {},
    textContent: '',
    returnValue: '',
    value: '',
    listeners: new Map(),
    addEventListener(type, handler) {
      const handlers = this.listeners.get(type) || [];
      handlers.push(handler);
      this.listeners.set(type, handlers);
    },
    showModal() {},
    close(value) {
      this.returnValue = value;
      for (const handler of this.listeners.get('close') || []) handler();
      this.listeners.delete('close');
    },
    closest() { return this; },
    appendChild() {},
    replaceChildren() {}
  });
  const elements = new Map<string, FakeElement>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, makeElement());
    return elements.get(id)!;
  };
  const document = {
    getElementById: get,
    querySelectorAll: () => [],
    addEventListener: (type: string, handler: (event: { target: FakeElement }) => void) => {
      if (type === 'click') clickHandler = handler;
    },
    createElement: () => ({ className: '', textContent: '', remove() {} })
  };
  let clickHandler: (event: { target: FakeElement }) => void = () => {};
  const requests: string[] = [];
  const context = {
    window: {
      MVTS_CONFIG: { managerialViewerUrl: 'https://localhost:4200', trafficLightApiBase: 'https://localhost:3002' },
      addEventListener: () => {}
    },
    document,
    Map: TrackedMap,
    Element: Object,
    MVTSAuth: {
      ready: new Promise(() => {}),
      fetch: async (url: string) => {
        requests.push(url);
        return { ok: true, json: async () => ({ message: 'Orden confirmada' }) };
      }
    },
    setTimeout: () => {},
    WebSocket: { OPEN: 1 }
  };
  vm.runInNewContext(script, context);
  maps[1].set('SEM-02', { id: 'SEM-02', zone: 'Intersección Central', color: 'RED', connected: true });
  get('command-channel').value = 'REST';
  const click = (cmd: string) => {
    const target = makeElement();
    target.dataset.cmd = cmd;
    clickHandler({ target });
  };
  return { get, click, requests, lights: maps[1] };
}

describe('confirmación de órdenes desde el Centro de Control', () => {
  it('cancelar una orden no llama a la API', async () => {
    const page = operatorPage();
    page.click('SEM-02|GREEN|MANUAL');
    expect(page.get('confirm-light-detail').textContent).toContain('cambiar a verde');
    expect(page.requests).toHaveLength(0);
    page.get('confirm-light-dialog').close('cancel');
    await new Promise((resolve) => setImmediate(resolve));
    expect(page.requests).toHaveLength(0);
  });

  it('envía únicamente tras confirmar y diferencia el ciclo automático', async () => {
    const page = operatorPage();
    page.click('SEM-02|RED|AUTO');
    expect(page.get('confirm-light-detail').textContent).toContain('restablecer el ciclo automático');
    page.get('confirm-light-dialog').close('confirm');
    await new Promise((resolve) => setImmediate(resolve));
    expect(page.requests).toEqual(['https://localhost:3002/api/traffic-lights/SEM-02/mode']);
  });

  it('rechaza la orden cuando el controlador se desconecta antes de confirmar', async () => {
    const page = operatorPage();
    page.click('SEM-02|GREEN|MANUAL');
    page.lights.set('SEM-02', { id: 'SEM-02', zone: 'Intersección Central', color: 'RED', connected: false });
    page.get('confirm-light-dialog').close('confirm');
    await new Promise((resolve) => setImmediate(resolve));
    expect(page.requests).toHaveLength(0);
  });
});
