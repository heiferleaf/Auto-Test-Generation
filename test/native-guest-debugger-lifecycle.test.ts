import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { sourceModule } from './helpers/independent-rd0305-source';

const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ sourceModule('src/cdp/adapter.ts')) as typeof import('../src/cdp/adapter');
const { runAssertion } = await import(/* @vite-ignore */ sourceModule('src/executor/assert.ts')) as typeof import('../src/executor/assert');

const id = 'shipment-panel';
type Route = 'first' | 'second';
async function openDebuggerFixture() {
  const discovery: { route?: Route; status: number; beforeEvaluation?: () => Promise<void> } = { route: 'first', status: 200 };
  const server = createServer((req, res) => {
    const origin = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port;
    const path = req.url?.replace(/\/$/, '');
    if (path === '/json/version') return void res.end(JSON.stringify({ webSocketDebuggerUrl: origin + '/browser' }));
    if (path === '/json' || path === '/json/list') {
      if (discovery.status !== 200) return void res.writeHead(discovery.status).end('Discovery temporarily unavailable');
      const guest = { id, type: 'webview', title: 'Shipment panel', url: 'https://example.invalid/panel', webSocketDebuggerUrl: origin + '/' + discovery.route };
      return void res.end(JSON.stringify(discovery.route ? [guest] : []));
    }
    res.writeHead(404).end();
  });
  const sockets = new WebSocketServer({ server });
  const handshakes = { first: 0, second: 0 };
  const active = { first: new Set<WebSocket>(), second: new Set<WebSocket>() };
  sockets.on('connection', (peer, req) => {
    const channel = req.url?.slice(1);
    if (channel === 'first' || channel === 'second') {
      handshakes[channel]++;
      active[channel].add(peer);
      peer.once('close', () => active[channel].delete(peer));
    }
    peer.on('message', async wire => {
      const { id: requestId, method } = JSON.parse(wire.toString());
      let result: unknown = {};
      if (channel === 'browser') {
        if (method === 'Browser.getVersion') result = { product: 'Chrome/140.0.0.0', userAgent: 'Fixture Chromium/140.0.0.0' };
        if (method === 'Target.getBrowserContexts') result = { browserContextIds: [] };
        if (method === 'Target.getTargetInfo') result = { targetInfo: { targetId: 'browser', type: 'browser' } };
      } else if (method === 'Runtime.enable') {
        peer.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, auxData: { isDefault: true } } } }));
      } else if (method === 'Runtime.evaluate') {
        await discovery.beforeEvaluation?.();
        result = { result: { type: 'string', value: channel } };
      }
      if (peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify({ id: requestId, result }));
    });
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const port = (server.address() as AddressInfo).port;
  const counts = () => [handshakes.first, handshakes.second, active.first.size, active.second.size];
  return { port, discovery, counts, async close() {
    for (const peer of sockets.clients) peer.terminate();
    await new Promise<void>(resolve => sockets.close(() => resolve()));
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  } };
}

it('reuses a native guest debugger on refresh and retires replaced, removed, and disconnected peers', async () => {
  const fixture = await openDebuggerFixture();
  const { port, discovery, counts } = fixture;
  const adapter = new PlaywrightCdpAdapter();
  const phases: Record<string, number[]> = {};
  const observe = async (name: string, expected: number[]) => {
    // A peer may receive a close event after the public call has returned.
    try { await vi.waitFor(() => expect(counts()).toEqual(expected), { interval: 15, timeout: 600 }); } catch { /* Keep later measurements too. */ }
    phases[name] = counts();
  };
  const expected = {
    attached: [1, 0, 1, 0], refreshed: [1, 0, 1, 0], concurrent: [1, 0, 1, 0],
    replaced: [1, 1, 0, 1], removed: [1, 1, 0, 0], returned: [1, 2, 0, 1],
    disconnected: [1, 2, 0, 0], reconnected: [1, 3, 0, 1], finished: [1, 3, 0, 0],
  };
  try {
    await adapter.connect({ port });
    adapter.selectTarget(id);
    expect(await adapter.eval('document.title')).toBe('first');
    await observe('attached', expected.attached);
    for (let i = 0; i < 4; i++) await adapter.refreshTargets();
    expect(await adapter.eval('document.title')).toBe('first');
    await observe('refreshed', expected.refreshed);
    await Promise.all([adapter.refreshTargets(), adapter.refreshTargets(), adapter.refreshTargets()]);
    expect(await adapter.eval('document.title')).toBe('first');
    await observe('concurrent', expected.concurrent);
    discovery.route = 'second';
    await adapter.refreshTargets();
    expect(await adapter.eval('document.title')).toBe('second');
    await observe('replaced', expected.replaced);
    discovery.route = undefined;
    expect((await adapter.refreshTargets()).map(t => t.id)).not.toContain(id);
    await observe('removed', expected.removed);
    discovery.route = 'second';
    await adapter.refreshTargets();
    adapter.selectTarget(id);
    expect(await adapter.eval('document.title')).toBe('second');
    await observe('returned', expected.returned);
    await adapter.disconnect();
    await observe('disconnected', expected.disconnected);
    await adapter.connect({ port });
    adapter.selectTarget(id);
    expect(await adapter.eval('document.title')).toBe('second');
    await observe('reconnected', expected.reconnected);
    await adapter.disconnect();
    await observe('finished', expected.finished);
    expect(phases, 'WS handshakes first/second, then live peers first/second').toEqual(expected);
  } finally {
    await adapter.disconnect();
    await fixture.close();
  }
}, 20_000);

it('reports a 503 during discovery without retiring the healthy guest serving an assertion', async () => {
  const fixture = await openDebuggerFixture();
  const adapter = new PlaywrightCdpAdapter();
  let arrived!: () => void, release!: () => void;
  const received = new Promise<void>(resolve => { arrived = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  try {
    await adapter.connect({ port: fixture.port });
    adapter.selectTarget(id);
    expect(await adapter.eval('document.title')).toBe('first');
    fixture.discovery.beforeEvaluation = async () => { arrived(); await paused; };
    const assertion = runAssertion(adapter, { kind: 'titleIs', value: 'first' }).then(value => value, error => String(error));
    await received;
    fixture.discovery.status = 503;
    const refresh = await adapter.refreshTargets().then(value => ({ value }), error => ({ error: String(error) }));
    expect.soft(refresh, 'the observer must receive a discovery error').toEqual({ error: expect.stringMatching(/503|discov|发现|枚举/i) });
    expect.soft(adapter.listTargets().map(t => t.id)).toContain(id);
    release();
    expect.soft(await assertion, 'the in-flight CDP reply from the original peer').toEqual({ passed: true });
    fixture.discovery.status = 200;
    fixture.discovery.beforeEvaluation = undefined;
    for (let i = 0; i < 3; i++) expect((await adapter.refreshTargets()).map(t => t.id)).toContain(id);
    adapter.selectTarget(id);
    expect(await adapter.eval('document.title')).toBe('first');
    expect(fixture.counts(), 'same debugger address before the outage and after recovery').toEqual([1, 0, 1, 0]);
  } finally {
    release();
    await adapter.disconnect();
    await fixture.close();
  }
}, 10_000);
