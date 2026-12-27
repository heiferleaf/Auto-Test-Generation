import { createServer, type AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import type { InteractionEvent } from '../src/recorder/recorder';
import { JSDOM } from './helpers/dom';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

async function connectedRecorder(onBatch?: () => Promise<void>) {
  const server = createServer(socket => socket.destroy());
  const adapter = new PlaywrightCdpAdapter();
  const { window } = new JSDOM('<input data-testid="input">' + ['first', 'second', 'submit']
    .map(id => `<button data-testid="${id}">${id}</button>`).join(''), { runScripts: 'outside-only' });
  onTestFinished(async () => {
    try { await adapter.disconnect(); }
    finally {
      window.close();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      vi.restoreAllMocks();
    }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  prepareTransportConnection(async source => {
    const value = await window.eval(source);
    // 文档已交出这一批，只扣住返回给适配器的回执，下一次操作仍可进入文档缓冲。
    if (source.includes('/*atg-record-drain*/') && Array.isArray(value) && value.length) await onBatch?.();
    return value;
  });
  vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('Unexpected CDP connection'));
  const discover = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) => input === `http://127.0.0.1:${port}/json`
    ? discover('http://127.0.0.1:9222/json', init) : Promise.resolve(Response.json({})));
  await adapter.connect({ port });
  const pushes: InteractionEvent[] = [];
  adapter.startRecording(event => pushes.push(event));
  await vi.waitFor(() => expect(window.eval('window.__recActive && window.__recInstalled')).toBe(true), { timeout: 2500 });
  const press = (id: string) => window.document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click();
  return { adapter, pushes, press, window };
}

describe('adapter recording history handoff', () => {
  it('stop waits for a drain already in flight and preserves event order', async () => {
    let entered = false;
    let release!: () => void;
    const first = new Promise<void>(resolve => { release = resolve; });
    const click: InteractionEvent = { type: 'click', locator: { testId: 'first' } };
    const tail: InteractionEvent = { type: 'click', locator: { testId: 'second' } };
    const { adapter, press } = await connectedRecorder(async () => {
      if (!entered) { entered = true; await first; }
    });
    let stopped = false;
    let stopping: Promise<InteractionEvent[]>;
    try {
      press('first');
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 2500 });
      press('second');
      stopping = adapter.stopRecording().finally(() => { stopped = true; });
      // Keep an early rejection observed while checking the turn before release.
      void stopping.catch(() => {});
      await new Promise<void>(resolve => setImmediate(resolve));
      expect.soft(stopped).toBe(false);
    } finally { release(); }
    const history = await stopping;
    expect(history.map(event => event.locator?.testId)).toEqual(['first', 'second']);
    expect(history).toMatchObject([{ ...click, target: 'main' }, { ...tail, target: 'main' }]);
  });
  it('stop returns already pushed history plus the final undrained tail exactly once', async () => {
    const { adapter, pushes, press, window } = await connectedRecorder();
    const click: InteractionEvent = { type: 'click', locator: { testId: 'submit' } };
    press('submit');
    press('submit');
    await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 2500 });
    expect(pushes).toMatchObject([click, click]);
    const fill: InteractionEvent = { type: 'fill', locator: { testId: 'input' }, params: { value: 'final' } };
    const input = window.document.querySelector('input')!;
    input.focus();
    input.value = 'final';
    input.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
    input.blur();
    const history = await adapter.stopRecording();
    expect(history.map(event => event.type)).toEqual(['click', 'click', 'fill']);
    expect(history).toMatchObject([click, click, fill]);
    expect(history.every(event => event.target === 'main')).toBe(true);
    expect(pushes).toHaveLength(2);
  });
});
