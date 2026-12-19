import { EventEmitter } from 'node:events';
import { chromium, type Browser } from 'playwright';
import { expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { evidence, sourceModule } from './helpers/independent-default-operation-context';

const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ sourceModule('src/cdp/adapter.ts')) as typeof import('../src/cdp/adapter');
const { KernelSession } = await import(/* @vite-ignore */ sourceModule('src/session/kernel-session.ts')) as typeof import('../src/session/kernel-session');

it('DOC-R1 a Page closed after the first explicit timer fails the second at target binding while another Page keeps the browser connected', async () => {
  const trace: Array<{ object?: string; operation: string; id?: string; status?: string }> = [];
  let connected = true;
  class ControlledPage extends EventEmitter {
    private closed = false;
    constructor(readonly id: string) { super(); }
    url() { return `https://${this.id.toLowerCase()}.fixture.invalid/`; }
    async title() { return this.id; }
    isClosed() { return this.closed; }
    context() { return context; }
    async close() {
      this.closed = true;
      trace.push({ object: this.id, operation: 'Page.close' });
      this.emit('close');
    }
    async evaluate() {
      trace.push({ object: this.id, operation: 'evaluate' });
      if (this.closed) throw new Error(`Page ${this.id} is closed`);
      return undefined;
    }
    async screenshot() {
      trace.push({ object: this.id, operation: 'screenshot' });
      if (this.closed) throw new Error(`Page ${this.id} is closed`);
      return Buffer.from(`synthetic:${this.id}`);
    }
  }
  const a = new ControlledPage('A'), b = new ControlledPage('B');
  const pages = [a, b];
  const openPages = () => pages.filter(page => !page.isClosed());
  const rawTargets = () => openPages().map(page => ({ id: page.id, type: 'page', title: page.id, url: page.url() }));
  const context = {
    pages: openPages,
    newCDPSession: async (page: ControlledPage) => {
      if (!pages.includes(page) || page.isClosed()) throw new Error('Cannot attach to this Page');
      return { send: async (method: string) => {
        if (method !== 'Target.getTargetInfo') throw new Error(`Unexpected Page identity method ${method}`);
        trace.push({ object: page.id, operation: 'native-identity' });
        return { targetInfo: { targetId: page.id, type: 'page' } };
      }, detach: async () => undefined };
    },
  };
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context], isConnected: () => connected,
    newBrowserCDPSession: async () => ({
      send: async (method: string) => {
        if (method !== 'Target.getTargets') throw new Error(`Unexpected Browser method ${method}`);
        return { targetInfos: rawTargets().map(({ id, ...target }) => ({ targetId: id, ...target })) };
      }, detach: async () => undefined,
    }),
    close: async () => { connected = false; browser.emit('disconnected'); },
  });
  vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(rawTargets())));
  const adapter = new PlaywrightCdpAdapter();
  const wait = vi.spyOn(adapter, 'wait');
  const session = new KernelSession(adapter, () => undefined);
  const originalPlayback = adapter.playback.bind(adapter);
  let afterClose: unknown;
  // Close the real captured Page boundary after the public progress callback, without replacing execution.
  vi.spyOn(adapter, 'playback').mockImplementation((input, onStep, fromStepId) => originalPlayback(input, async (id, status) => {
    trace.push({ operation: 'step-progress', id, status });
    await onStep?.(id, status);
    if (id === 'valid-explicit-timer' && status === 'pass') {
      await a.close();
      const inspection = await browser.newBrowserCDPSession();
      try {
        afterClose = {
          originalPageClosed: a.isClosed(), survivingPageClosed: b.isClosed(), browserConnected: browser.isConnected(),
          adapterConnection: adapter.getConnectionState(), nativeTargets: (await inspection.send('Target.getTargets')).targetInfos,
        };
      } finally { await inspection.detach(); }
    }
  }, fromStepId));
  const input: Script = { schema: 'electron-auto-test/step/v1', app: { name: 'Closed explicit timer target' }, steps: [
    { id: 'valid-explicit-timer', type: 'wait', source: 'agent', target: 'A', params: { durationMs: 1 } },
    { id: 'closed-explicit-timer', type: 'wait', source: 'agent', target: 'A', params: { durationMs: 1 } },
  ] };
  try {
    await adapter.connect({ port: 39443 });
    const initialTargets = adapter.listTargets();
    const result = await session.playback(input);
    evidence('DOC-R1', { result, initialTargets, afterClose, waitCalls: wait.mock.calls, failure: session.state.run?.failure, trace,
      boundary: 'real adapter.connect/enumerate/executor/CLI/KernelSession; controlled Browser/Page lifecycle; reviewer separately reproduced premise in owned Chrome' });
    expect.soft(initialTargets.map(target => target.id)).toEqual(['A', 'B']);
    expect.soft(afterClose).toMatchObject({ originalPageClosed: true, survivingPageClosed: false, browserConnected: true, adapterConnection: { connected: true }, nativeTargets: [{ targetId: 'B' }] });
    expect.soft(result).toMatchObject({ ok: false, failedStepId: 'closed-explicit-timer' });
    expect.soft(wait).toHaveBeenCalledTimes(1);
    expect.soft(trace.filter(event => event.operation === 'step-progress').map(({ id, status }) => [id, status])).toEqual([
      ['valid-explicit-timer', 'running'], ['valid-explicit-timer', 'pass'], ['closed-explicit-timer', 'running'], ['closed-explicit-timer', 'fail'],
    ]);
    expect.soft(session.state.run?.failure).toMatchObject({ stepId: 'closed-explicit-timer', target: 'A', error: expect.stringContaining('目标选择失败') });
    expect.soft(session.state.run?.failure?.pngBase64).toBeUndefined();
    expect.soft(trace.filter(event => event.operation === 'screenshot')).toEqual([]);
    expect.soft(trace.filter(event => event.object === 'B' && ['evaluate', 'screenshot'].includes(event.operation))).toEqual([]);
  } finally {
    session.dispose();
    await adapter.disconnect();
    vi.restoreAllMocks();
  }
});
