import { createServer, type AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { RECORD_DRAIN } from '../src/recorder/inject';
import type { InteractionEvent } from '../src/recorder/recorder';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

async function connectedRecorder(target: { evaluate(source: string): Promise<unknown> }) {
  const server = createServer(socket => socket.destroy());
  const adapter = new PlaywrightCdpAdapter();
  onTestFinished(async () => {
    try { await adapter.disconnect(); }
    finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      vi.restoreAllMocks();
    }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  prepareTransportConnection();
  vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('Unexpected CDP connection'));
  const discover = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) => input === `http://127.0.0.1:${port}/json`
    ? discover('http://127.0.0.1:9222/json', init) : Promise.resolve(Response.json({})));
  await adapter.connect({ port });
  // Replace just the connected target's renderer with the existing controlled drain queue.
  const internal = adapter as any;
  internal.targets[0].target = target;
  vi.spyOn(internal, 'startTargetWatch').mockImplementation(() => {});
  vi.spyOn(internal, 'injectRecorderIntoTargets').mockImplementation(() => {});
  return adapter;
}

describe('adapter recording history handoff', () => {
  it('stop waits for a drain already in flight and preserves event order', async () => {
    let entered = false;
    let release!: (events: InteractionEvent[]) => void;
    const first = new Promise<InteractionEvent[]>(resolve => { release = resolve; });
    const click: InteractionEvent = { type: 'click', locator: { testId: 'first' } };
    const tail: InteractionEvent = { type: 'click', locator: { testId: 'second' } };
    const remaining = [structuredClone(tail)];
    let ready = false;
    const target = { evaluate: vi.fn(async (source: string) => {
      if (source !== RECORD_DRAIN) return true;
      if (!ready) { ready = true; return []; }
      if (!entered) { entered = true; return first; }
      return remaining.splice(0);
    }) };
    const adapter = await connectedRecorder(target);
    let stopped = false;
    let stopping: Promise<InteractionEvent[]>;
    try {
      adapter.startRecording(() => {});
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 2500 });
      stopping = adapter.stopRecording().finally(() => { stopped = true; });
      // Keep an early rejection observed while checking the turn before release.
      void stopping.catch(() => {});
      await new Promise<void>(resolve => setImmediate(resolve));
      expect.soft(stopped).toBe(false);
    } finally { release([structuredClone(click)]); }
    const history = await stopping;
    expect(history.map(event => event.locator?.testId)).toEqual(['first', 'second']);
    expect(history).toMatchObject([{ ...click, target: 'main' }, { ...tail, target: 'main' }]);
  });
  it('stop returns already pushed history plus the final undrained tail exactly once', async () => {
    let buffer: InteractionEvent[] = [];
    let ready = false;
    const target = { evaluate: vi.fn(async (source: string) => {
      if (source !== RECORD_DRAIN) return true;
      ready = true;
      const events = buffer; buffer = []; return events;
    }) };
    const adapter = await connectedRecorder(target);
    const pushes: InteractionEvent[] = [];
    adapter.startRecording(event => pushes.push(event));
    await vi.waitFor(() => expect(ready).toBe(true), { timeout: 2500 });
    const click: InteractionEvent = { type: 'click', locator: { testId: 'submit' } };
    buffer = [structuredClone(click), structuredClone(click)];
    await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 2500 });
    expect(pushes).toMatchObject([click, click]);
    const fill: InteractionEvent = { type: 'fill', locator: { testId: 'input' }, params: { value: 'final' } };
    buffer = [structuredClone(fill)];
    const history = await adapter.stopRecording();
    expect(history.map(event => event.type)).toEqual(['click', 'click', 'fill']);
    expect(history).toMatchObject([click, click, fill]);
    expect(history.every(event => event.target === 'main')).toBe(true);
    expect(pushes).toHaveLength(2);
  });
});
