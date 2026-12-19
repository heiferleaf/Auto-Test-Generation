import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { chromium, type Browser } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { WorkbenchAdapter } from '../src/mcp/workbench-adapter';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { Script } from '../src/types/step';
import type { SessionSnapshot } from '../src/session/shared-state';

type WireState = SessionSnapshot & { connectedPort?: number };
type BrowserFixture = { browser: Browser; events: EventEmitter; close: ReturnType<typeof vi.fn<[], Promise<void>>>; up: boolean };

// Only the external Browser transport is controlled; production adapter and real WS bridge run unchanged.
function browserFixture(name: string, pagesExist = true): BrowserFixture {
  const events = new EventEmitter();
  const fixture = { events, up: true } as BrowserFixture;
  const page = { url: () => `https://fixture.invalid/${name}`, title: async () => name, frames: () => [], mainFrame: () => undefined, isClosed: () => false };
  // This fixture models the public CDP identity of its Page, independently of URL matching.
  const context = {
    pages: () => pagesExist ? [page] : [],
    newCDPSession: async (selected: unknown) => {
      if (selected !== page) throw new Error('Page belongs to another context');
      return {
        send: async (method: string) => {
          if (method !== 'Target.getTargetInfo') throw new Error(`Unexpected fixture CDP method ${method}`);
          return { targetInfo: { targetId: `target-${name.replace(/^app-/, '')}` } };
        },
        detach: async () => undefined,
      };
    },
  };
  Object.assign(page, { context: () => context });
  fixture.close = vi.fn(async () => { fixture.up = false; events.emit('disconnected'); });
  fixture.browser = Object.assign(events, { contexts: () => [context], close: fixture.close, isConnected: () => fixture.up }) as unknown as Browser;
  return fixture;
}

const script: Script = { schema: 'electron-auto-test/step/v1', app: { name: 'controlled' }, steps: [{ id: 'submit-once', type: 'click', source: 'recorded', locator: { css: '#submit' } }] };
let server: Server | undefined;
let bridge: ReturnType<typeof attachKernelBridge> | undefined;
let adapter: PlaywrightCdpAdapter;
let clients: RpcClient[];
let fixtures: Map<number, BrowserFixture>;
let attempts: number[];

beforeEach(() => {
  clients = []; fixtures = new Map(); attempts = []; adapter = new PlaywrightCdpAdapter();
  vi.spyOn(chromium, 'connectOverCDP').mockImplementation(async endpoint => {
    const port = Number(new URL(endpoint as string).port); attempts.push(port);
    const fixture = fixtures.get(port);
    if (!fixture?.up) throw new Error(`fixture ${port} unavailable`);
    return fixture.browser;
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const port = Number(new URL(url).port); const fixture = fixtures.get(port);
    return { ok: Boolean(fixture?.up), json: async () => fixture?.up ? [{ id: `target-${port}`, type: 'page', title: `app-${port}`, url: `https://fixture.invalid/app-${port}`, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/fixture` }] : [] };
  }));
});

afterEach(async () => {
  for (const client of clients) client.close();
  await bridge?.close(); bridge = undefined;
  if (server) await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined;
  await adapter.disconnect().catch(() => {});
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function start() {
  server = createServer(); bridge = attachKernelBridge(server, 9222, adapter);
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/kernel-ws`;
  const open = () => {
    const rpc = new RpcClient(url, { createSocket: address => new WebSocket(address) as unknown as RpcSocket, requestTimeoutMs: 1500 });
    const states: WireState[] = []; rpc.on('session-state', value => states.push(value as WireState)); clients.push(rpc);
    return { rpc, states, state: () => rpc.call<WireState>('session.state') };
  };
  return { first: open(), second: open() };
}

describe('independent frozen connection identity acceptance', () => {
  it('reports the actual discovered CDP endpoint rather than a default/requested port', async () => {
    fixtures.set(9244, browserFixture('app-9244'));
    const { first, second } = await start();
    await first.rpc.call('connect', []);
    for (const client of [first, second]) expect(await client.state()).toMatchObject({ connected: true, connectedPort: 9244, targets: [{ id: 'target-9244' }] });
  });

  it('retains A when the most recently launched/default port is B and MCP reconnects without a target request', async () => {
    fixtures.set(9244, browserFixture('app-9244')); fixtures.set(9255, browserFixture('app-9255'));
    const { first, second } = await start();
    const mcp = new WorkbenchAdapter(async () => first.rpc, () => 9255);
    await mcp.connect({ port: 9244 });
    await mcp.connect();
    expect(attempts).toEqual([9244]);
    for (const client of [first, second]) expect(await client.state()).toMatchObject({ connected: true, connectedPort: 9244, targets: [{ id: 'target-9244' }] });
  });

  it.each(['unreachable', 'no-target'] as const)('preserves the working connection when the replacement is %s', async failure => {
    const a = browserFixture('app-9244'); fixtures.set(9244, a);
    const b = browserFixture('app-9255', false); if (failure === 'no-target') fixtures.set(9255, b);
    const { first, second } = await start();
    await first.rpc.call('connect', [{ port: 9244 }]);
    await expect(first.rpc.call('connect', [{ port: 9255 }])).rejects.toThrow();
    expect(a.close).not.toHaveBeenCalled();
    if (failure === 'no-target') expect(b.close).toHaveBeenCalledOnce();
    for (const client of [first, second]) expect(await client.state()).toMatchObject({ connected: true, connectedPort: 9244, targets: [{ id: 'target-9244' }] });
    expect(attempts).toEqual([9244, 9255]);
  });

  it('broadcasts actual browser disconnection to every client and never discovers or reconnects another app', async () => {
    const a = browserFixture('app-9244'); fixtures.set(9244, a); fixtures.set(9255, browserFixture('app-9255'));
    const { first, second } = await start(); await first.rpc.call('connect', [{ port: 9244 }]);
    a.up = false; a.events.emit('disconnected');
    await vi.waitFor(() => {
      for (const client of [first, second]) expect(client.states.at(-1)).toMatchObject({ connected: false, targets: [] });
    }, { timeout: 700 });
    for (const client of [first, second]) {
      const state = await client.state(); expect(state.connectedPort).toBeUndefined(); expect(state.targets).toEqual([]);
    }
    expect(attempts).toEqual([9244]);
  });

  it('keeps an in-flight run unresolved after CDP loss and dispatches its action exactly once', async () => {
    const a = browserFixture('app-9244'); fixtures.set(9244, a);
    let finish!: (value: { ok: boolean; failedStepId: string; error: string }) => void;
    const playback = vi.spyOn(adapter, 'playback').mockImplementation(async (_script, progress) => {
      await progress?.('submit-once', 'running');
      return new Promise(resolve => { finish = resolve; });
    });
    const { first, second } = await start(); await first.rpc.call('connect', [{ port: 9244 }]);
    let settled = false;
    const running = first.rpc.call('playback', [script]).finally(() => { settled = true; });
    // A red assertion must still observe transport cleanup instead of creating an unrelated rejection.
    void running.catch(() => {});
    await vi.waitFor(() => expect(playback).toHaveBeenCalledOnce());
    a.up = false; a.events.emit('disconnected');
    try {
      for (const client of [first, second]) {
        const state = await client.state();
        expect(state).toMatchObject({ connected: false, targets: [], mode: 'running', run: { status: 'running', steps: { 'submit-once': 'running' } } });
        expect(state.run?.result).toBeUndefined();
      }
      expect(settled).toBe(false); expect(playback).toHaveBeenCalledOnce(); expect(attempts).toEqual([9244]);
    } finally {
      finish({ ok: false, failedStepId: 'submit-once', error: 'CDP closed after dispatch; result unavailable' });
      await running;
    }
    await expect(running).resolves.toMatchObject({ ok: false, error: 'CDP closed after dispatch; result unavailable' });
    expect(playback).toHaveBeenCalledOnce();
  });

  it('ignores a retired browser disconnection after successfully switching to B', async () => {
    const a = browserFixture('app-9244'); fixtures.set(9244, a); fixtures.set(9255, browserFixture('app-9255'));
    const { first, second } = await start(); await first.rpc.call('connect', [{ port: 9244 }]);
    await first.rpc.call('connect', [{ port: 9255 }]); a.events.emit('disconnected');
    for (const client of [first, second]) expect(await client.state()).toMatchObject({ connected: true, connectedPort: 9255, targets: [{ id: 'target-9255' }] });
    expect(attempts).toEqual([9244, 9255]);
  });

  it('rejects another shared run after actual CDP loss until an explicit connect request restores the session', async () => {
    const a = browserFixture('app-9244'); fixtures.set(9244, a); fixtures.set(9255, browserFixture('app-9255'));
    const playback = vi.spyOn(adapter, 'playback').mockResolvedValue({ ok: true });
    const { first } = await start(); const mcp = new WorkbenchAdapter(async () => first.rpc, () => 9255);
    await mcp.connect({ port: 9244 }); await mcp.execute(script);
    const completed = await first.state();
    a.up = false; a.events.emit('disconnected');
    await expect(mcp.execute(script)).rejects.toThrow(/连接|connect|disconnected/i);
    expect(playback).toHaveBeenCalledOnce(); expect(attempts).toEqual([9244]);
    expect((await first.state()).run).toEqual(completed.run);
    a.up = true; await mcp.connect({ port: 9244 });
    await expect(mcp.execute(script)).resolves.toMatchObject({ ok: true });
    expect(playback).toHaveBeenCalledTimes(2); expect(attempts).toEqual([9244, 9244]);
  });
});
