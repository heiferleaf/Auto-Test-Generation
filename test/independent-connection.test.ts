import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { chromium, type Browser } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { WorkbenchAdapter } from '../src/mcp/workbench-adapter';
import { dispatchTool, type McpDeps } from '../src/mcp/dispatch';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { Script } from '../src/types/step';
import type { SessionSnapshot } from '../src/session/shared-state';
import { independentDom } from './helpers/independent-dom';

type WireState = SessionSnapshot & { connectedPort?: number };
type BrowserFixture = { browser: Browser; events: EventEmitter; close: ReturnType<typeof vi.fn<[], Promise<void>>>; up: boolean; pagesExist: boolean };

// Only the external Browser transport is controlled; production adapter and real WS bridge run unchanged.
function browserFixture(name: string, pagesExist = true): BrowserFixture {
  const events = new EventEmitter();
  const fixture = { events, up: true, pagesExist } as BrowserFixture;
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
const pendingCalls = new Set<Promise<unknown>>();
const closePages: (() => void)[] = [];
const releaseWaits: (() => void)[] = [];

function pauseTransport() {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  releaseWaits.push(release);
  return { gate, release };
}

function tracked<T>(request: Promise<T>): Promise<T> {
  pendingCalls.add(request);
  void request.then(() => pendingCalls.delete(request), () => pendingCalls.delete(request));
  return request;
}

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
    return { ok: Boolean(fixture?.up), json: async () => fixture?.up && fixture.pagesExist ? [{ id: `target-${port}`, type: 'page', title: `app-${port}`, url: `https://fixture.invalid/app-${port}`, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/fixture` }] : [] };
  }));
});

afterEach(async () => {
  // Hold the renderer and transport fixtures until the last in-flight request has settled.
  for (const release of releaseWaits.splice(0)) release();
  await Promise.allSettled([...pendingCalls]);
  const cleanup = [
    ...clients.map(client => () => client.close()),
    () => bridge?.close(),
    () => server?.listening && new Promise<void>(resolve => server!.close(() => resolve())),
    () => adapter.disconnect(),
    ...closePages.splice(0),
  ];
  const failures: unknown[] = [];
  for (const close of cleanup) {
    try { await close(); } catch (error) { failures.push(error); }
  }
  server = undefined; bridge = undefined;
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  if (failures.length) throw new AggregateError(failures, 'Connection fixture cleanup failed');
});

async function start() {
  server = createServer(); bridge = attachKernelBridge(server, 9222, adapter);
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/kernel-ws`;
  const open = () => {
    let socket!: WebSocket;
    const rpc = new RpcClient(url, {
      createSocket: address => { socket = new WebSocket(address); return socket as unknown as RpcSocket; },
      requestTimeoutMs: 1500,
    });
    const states: WireState[] = []; rpc.on('session-state', value => states.push(value as WireState)); clients.push(rpc);
    return { rpc, states, get socket() { return socket; }, state: () => rpc.call<WireState>('session.state') };
  };
  return { first: open(), second: open() };
}

// A pong confirms frame delivery independently of whether the application queues the RPC.
async function compete<T>(client: Awaited<ReturnType<typeof start>>['second'], action: () => Promise<T>) {
  const sent = vi.spyOn(client.socket, 'send');
  let finished = false;
  const result = tracked(action().then(value => ({ value, reason: '' }), error => ({ value: undefined, reason: String(error) }))
    .finally(() => { finished = true; }));
  await vi.waitFor(() => expect(sent).toHaveBeenCalled());
  await new Promise<void>(resolve => {
    client.socket.once('pong', () => resolve());
    client.socket.ping();
  });
  sent.mockRestore();
  return { result, finished };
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
    const { first, second } = await start();
    await second.state();
    await first.rpc.call('connect', [{ port: 9244 }]);
    await vi.waitFor(() => {
      for (const client of [first, second]) expect(client.states.at(-1)).toMatchObject({ connected: true, connectedPort: 9244 });
    });
    const probes = vi.mocked(fetch).mock.calls.length;
    a.up = false; a.events.emit('disconnected');
    await vi.waitFor(() => {
      for (const client of [first, second]) expect(client.states.at(-1)).toMatchObject({ connected: false, targets: [] });
    }, { timeout: 700 });
    for (const client of [first, second]) {
      const state = await client.state(); expect(state.connectedPort).toBeUndefined(); expect(state.targets).toEqual([]);
    }
    expect(attempts).toEqual([9244]);
    expect(fetch).toHaveBeenCalledTimes(probes);
  });

  it('keeps an in-flight run unresolved after CDP loss and calls the playback adapter once', async () => {
    const a = browserFixture('app-9244'); fixtures.set(9244, a);
    let finish!: (value: { ok: boolean; failedStepId: string; error: string }) => void;
    const terminal = new Promise<Parameters<typeof finish>[0]>(resolve => { finish = resolve; });
    const complete = () => finish({ ok: false, failedStepId: 'submit-once', error: 'CDP closed after dispatch; result unavailable' });
    releaseWaits.push(complete);
    let progressPublished = false;
    const playback = vi.spyOn(adapter, 'playback').mockImplementation(async (_script, progress) => {
      await progress?.('submit-once', 'running');
      progressPublished = true;
      return terminal;
    });
    const { first, second } = await start(); await first.rpc.call('connect', [{ port: 9244 }]);
    let settled = false;
    const running = tracked(first.rpc.call('playback', [script]).finally(() => { settled = true; }));
    try {
      await vi.waitFor(() => expect(progressPublished).toBe(true));
      a.up = false; a.events.emit('disconnected');
      for (const client of [first, second]) {
        const state = await client.state();
        expect(state).toMatchObject({ connected: false, targets: [], mode: 'running', run: { status: 'running', steps: { 'submit-once': 'running' } } });
        expect(state.run?.result).toBeUndefined();
      }
      expect(settled).toBe(false); expect(playback).toHaveBeenCalledOnce(); expect(attempts).toEqual([9244]);
    } finally {
      complete();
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

describe('共享连接的断开与回收', () => {
  const submit: Script = {
    schema: 'electron-auto-test/step/v2', app: { name: 'controlled' },
    steps: [{ id: 'save', type: 'eval', source: 'agent', params: { code: 'document.querySelector("#save").click()' } }],
  };

  function application(port: number, name: string, submissions: string[]) {
    const fixture = browserFixture(`app-${port}`);
    const { window } = independentDom('<button id="save" data-testid="save">提交</button>');
    closePages.push(() => window.close());
    const button = window.document.querySelector('#save');
    button.addEventListener('click', () => submissions.push(name));
    const listeners = vi.spyOn(window.document as Document, 'addEventListener');
    const page = fixture.browser.contexts()[0].pages()[0];
    Object.assign(fixture.browser, {
      newBrowserCDPSession: async () => ({
        send: async (method: string) => {
          if (method !== 'Target.getTargets') throw new Error(`Unexpected Browser probe ${method}`);
          return { targetInfos: [{ targetId: `target-${port}`, type: 'page', title: await page.title(), url: page.url() }] };
        },
        detach: async () => {},
      }),
    });
    Object.assign(page, {
      evaluate: async (expression: string) => window.eval(expression),
      screenshot: async () => Buffer.from('controlled scene'),
    });
    const interactions = () => listeners.mock.calls.filter(([event]) => /^(?:click|mousedown|pointerdown|input|change)$/.test(event));
    return { fixture, interactions, press: () => button.click() };
  }

  it.each(['同端口连接', '异端口连接', '再次断开', '运行', '录制', '点选',
    '关闭回执丢失', '关闭失败且旧连接存活', '正常断开后录制', '正常断开后点选'])(
    '关闭尚未结束时的%s不会误操作，恢复后只有新页面收到下一次提交', async operation => {
      const submissions: string[] = [];
      const port = operation === '同端口连接' ? 9244 : 9255;
      const a = application(9244, '旧页面', submissions);
      const b = application(port, '新页面', submissions);
      fixtures.set(9244, a.fixture);
      const { gate: closing, release } = pauseTransport();
      const stillAlive = operation === '关闭失败且旧连接存活';
      const failed = stillAlive || operation === '关闭回执丢失';
      a.fixture.close.mockImplementationOnce(async () => {
        await closing;
        if (stillAlive) throw new Error('CDP transport still open');
        a.fixture.up = false;
        // The transport's first disconnected notification arrives after the next connection.
        if (failed) throw new Error('CDP close acknowledgement lost');
      });
      try {
        const { first, second } = await start();
        await first.rpc.call('connect', [{ port: 9244 }]);
        expect(await second.rpc.call('playback', [submit])).toEqual({ ok: true });
        expect(submissions).toEqual(['旧页面']);
        submissions.length = 0;
        const before = await second.state();
        const origins: unknown[] = [];
        second.rpc.on('playback-origin', event => origins.push(event));
        const initialListeners = a.interactions().length;
        const disconnect = tracked(first.rpc.call('disconnect').then(() => '', error => String(error)));
        await vi.waitFor(() => expect(a.fixture.close).toHaveBeenCalledOnce());
        fixtures.set(port, b.fixture);
        const connecting = operation.endsWith('连接') || stillAlive;
        const sent = vi.spyOn(second.socket, 'send');
        const request = connecting ? second.rpc.call('connect', [{ port }])
          : operation === '运行' || operation === '关闭回执丢失' ? second.rpc.call('playback', [submit])
          : operation === '录制' ? second.rpc.call('startRecording')
          : operation === '点选' ? second.rpc.call('startPick')
          : operation === '再次断开' ? second.rpc.call('disconnect') : undefined;
        let acknowledged = false;
        const response = request && tracked(request.then(() => { acknowledged = true; return ''; }, error => String(error)));
        // A WebSocket pong follows the sent frame without requiring the application to process
        // another RPC. A server that queues all RPCs during close can still complete this fence.
        if (request) {
          await vi.waitFor(() => expect(sent).toHaveBeenCalled());
          await new Promise<void>(resolve => {
            second.socket.once('pong', () => resolve());
            second.socket.ping();
          });
        }
        const interim = bridge!.getState();
        expect.soft(acknowledged).toBe(false);
        expect.soft(interim.mode).toBe('idle');
        expect.soft(interim.run).toEqual(before.run);
        expect.soft(attempts).toEqual([9244]);
        expect.soft(a.fixture.close).toHaveBeenCalledOnce();
        expect.soft(submissions).toEqual([]);
        expect.soft(a.interactions()).toHaveLength(initialListeners);
        release();
        const reason = await disconnect;
        if (!failed) expect.soft(reason).toBe('');
        else if (reason) expect(reason).toMatch(/close|transport|关闭|断开/i);
        const reply = await response;
        if (reply) expect.soft(reply).toMatch(/SESSION_BUSY|忙|占用|断开中|正在断开|未连接|请先连接|not[_ ]connected|disconnected/i);
        if (request && !connecting && operation !== '再次断开') expect.soft(reply).toBeTruthy();
        expect.soft(submissions).toEqual([]);
        expect.soft(origins).toEqual([]);
        expect.soft(a.interactions()).toHaveLength(initialListeners);
        expect.soft((await second.state()).run).toEqual(before.run);
        if (stillAlive && a.fixture.up) expect.soft(reason).not.toBe('');
        if (operation.startsWith('正常断开后')) {
          const capture = operation.endsWith('录制') ? 'startRecording' : 'startPick';
          const refusal = await second.rpc.call(capture).then(() => '', error => String(error));
          expect(refusal).toMatch(/未连接|尚未连接|请先连接|没有连接|not[_ ]connected|disconnected|connect first/i);
          expect(a.interactions()).toHaveLength(initialListeners);
          expect(b.interactions()).toHaveLength(0);
          expect(attempts).toEqual([9244]);
        }
        if (!connecting || reply) {
          if (!stillAlive || !a.fixture.up) {
            for (const client of [first, second]) {
              expect.soft(await client.state()).toMatchObject({ connected: false, mode: 'idle', targets: [] });
            }
          }
          // Even after a close failure the next explicit connect must recover by itself.
          await second.rpc.call('connect', [{ port }]);
        }
        const expected = { connected: true, connectedPort: port, mode: 'idle', targets: [{ id: `target-${port}` }] };
        for (const client of [first, second]) expect(await client.state()).toMatchObject(expected);
        first.states.length = 0; second.states.length = 0;
        a.fixture.events.emit('disconnected');
        for (const client of [first, second]) {
          expect(await client.state()).toMatchObject(expected);
          for (const state of client.states) expect(state).toMatchObject(expected);
        }
        expect(await first.rpc.call('playback', [submit])).toEqual({ ok: true });
        expect(submissions).toEqual(['新页面']);
        expect(attempts).toEqual([9244, port]);
        expect(a.fixture.up).toBe(false);
        if (!stillAlive) expect(a.fixture.close).toHaveBeenCalledOnce();
        expect(b.fixture.close).not.toHaveBeenCalled();
        if (operation.endsWith('录制') || operation.endsWith('点选')) {
          const recording = operation.endsWith('录制');
          const picks: unknown[] = [];
          second.rpc.on('pick', event => picks.push(event));
          await second.rpc.call(recording ? 'startRecording' : 'startPick');
          await vi.waitFor(() => expect(b.interactions().some(([name]) => name === 'click')).toBe(true));
          b.press();
          if (recording) {
            expect(await second.rpc.call('stopRecording')).toMatchObject([
              { type: 'click', target: 'target-9255', locator: { testId: 'save' } },
            ]);
            expect(submissions).toEqual(['新页面', '新页面']);
          } else {
            await vi.waitFor(() => expect(picks).toMatchObject([{ targetId: 'target-9255', locator: { testId: 'save' } }]));
            expect(submissions).toEqual(['新页面']);
          }
          expect(await first.state()).toMatchObject(expected);
        }
        await second.rpc.call('disconnect');
        expect(b.fixture.close).toHaveBeenCalledOnce();
        expect(await first.state()).toMatchObject({ connected: false, mode: 'idle', targets: [] });
      } finally {
        release();
      }
    },
  );
});

describe('同端口重新连接时补查已经丢失的最后一个页面', () => {
  function surface(id: string) {
    const { window } = independentDom(`<title>${id}</title>`, `https://owned.invalid/${id}`);
    closePages.push(() => window.close());
    const target = { id, type: 'page', title: id, url: window.location.href };
    const page = {
      title: async () => window.document.title, url: () => target.url,
      isClosed: () => false, evaluate: async (expression: string) => window.eval(expression),
      frames: () => [], mainFrame: () => undefined,
    };
    return { page, target };
  }

  function endpoint(port: number) {
    const pages: ReturnType<typeof surface>[] = [];
    const fixture = browserFixture(`app-${port}`, false);
    const context = {
      pages: () => pages.map(item => item.page),
      newCDPSession: async (page: unknown) => ({
        send: async (method: string) => {
          const target = pages.find(item => item.page === page)?.target;
          if (!target || method !== 'Target.getTargetInfo') throw new Error('Unknown controlled page');
          return { targetInfo: { ...target, targetId: target.id } };
        },
        detach: async () => {},
      }),
    };
    Object.assign(fixture.browser, {
      contexts: () => [context],
      newBrowserCDPSession: async () => ({
        send: async (method: string) => {
          if (method !== 'Target.getTargets') throw new Error('Unexpected Browser probe');
          return { targetInfos: pages.map(({ target }) => ({ ...target, targetId: target.id })) };
        },
        detach: async () => {},
      }),
    });
    fixtures.set(port, fixture);
    return { fixture, pages, attach(item: ReturnType<typeof surface>) {
      Object.assign(item.page, { context: () => context });
      pages.push(item);
    } };
  }

  function mcpClient(rpc: RpcClient): McpDeps {
    const unexpected = (): never => { throw new Error('Unexpected application launch or workbench action'); };
    return {
      adapter: new WorkbenchAdapter(async () => rpc, () => 9333),
      launchTarget: unexpected, stopTarget: unexpected, startWorkbench: unexpected,
      stopWorkbench: unexpected, loadScript: unexpected,
    };
  }

  it.each(['WS 刷新列表', 'MCP 省略端口'])('%s等待已有页面列表时同一连接改选详情，迟到结果不能切回首页', async origin => {
    const a = endpoint(9244);
    a.attach(surface('home')); a.attach(surface('details'));
    let hold = false, waiting = false;
    const { gate, release } = pauseTransport();
    vi.mocked(fetch).mockImplementation(async input => {
      if (new URL(String(input)).port !== '9244') throw new Error('Unexpected discovery endpoint');
      const targets = a.pages.map(item => item.target);
      if (hold) { hold = false; waiting = true; await gate; }
      return Response.json(targets);
    });
    try {
      const { first, second } = await start();
      await first.rpc.call('connect', [{ port: 9244 }]);
      expect((await second.state()).targets.map(item => item.id).sort()).toEqual(['details', 'home']);
      expect(await adapter.eval('document.title')).toBe('home');
      hold = true;
      const listing = tracked(origin === 'WS 刷新列表'
        ? first.rpc.call('refreshTargets').then(() => '', error => String(error))
        : dispatchTool('app.connect', {}, mcpClient(first.rpc)).then(reply => reply.ok ? '' : reply.error));
      await vi.waitFor(() => expect(waiting).toBe(true));
      const select = await compete(second, () => second.rpc.call('selectTarget', ['details']));
      if (!select.finished) release();
      const { reason } = await select.result;
      if (reason) {
        expect(reason).toMatch(/SESSION_BUSY|忙|占用|连接中|正在连接/);
        release();
        await listing;
        await second.rpc.call('selectTarget', ['details']);
      }
      expect(await adapter.eval('document.title')).toBe('details');
      release();
      const listError = await listing;
      if (listError) expect(listError).not.toMatch(/超时|timed? ?out/i);
      expect(await adapter.eval('document.title')).toBe('details');
      expect(attempts).toEqual([9244]);
      expect(a.fixture.close).not.toHaveBeenCalled();
    } finally { release(); }
  });

  it.each(['WS 指定原端口', 'MCP 省略端口'])('%s补查期间新增详情页，第二个客户端可刷新并改选', async origin => {
    const a = endpoint(9244);
    const original = surface('original'), home = surface('home'), details = surface('details');
    a.attach(original);
    let deferNext = false, waiting = false;
    const { gate, release } = pauseTransport();
    vi.mocked(fetch).mockImplementation(async input => {
      if (new URL(String(input)).port !== '9244') throw new Error('Unexpected discovery endpoint');
      const targets = a.pages.map(item => item.target);
      if (deferNext) {
        deferNext = false;
        waiting = true;
        await gate;
      }
      return Response.json(targets);
    });
    try {
      const { first, second } = await start();
      const mcp = mcpClient(first.rpc);
      await first.rpc.call('connect', [{ port: 9244 }]);
      original.page.isClosed = () => true;
      a.pages.length = 0;
      expect(await second.rpc.call('refreshTargets')).toEqual([]);
      a.attach(home);
      deferNext = true;
      const reconnect = tracked(origin === 'WS 指定原端口'
        ? first.rpc.call('connect', [{ port: 9244 }]).then(() => '', error => String(error))
        : dispatchTool('app.connect', {}, mcp).then(reply => reply.ok ? '' : reply.error));
      await vi.waitFor(() => expect(waiting).toBe(true));
      // Only the second enumeration has the newly opened details page.
      a.attach(details);
      const listing = await compete(second, () => second.rpc.call('refreshTargets'));
      if (!listing.finished && !adapter.listTargets().some(item => item.id === 'details')) release();
      const { reason: listError } = await listing.result;
      if (listError) {
        expect(listError).toMatch(/SESSION_BUSY|忙|占用|连接中|正在连接/);
        release();
        await reconnect;
        await second.rpc.call('refreshTargets');
      }
      expect(adapter.listTargets().map(item => item.id)).toContain('details');
      const selection = await compete(second, () => second.rpc.call('selectTarget', ['details']));
      if (!selection.finished) release();
      const { reason: selectionError } = await selection.result;
      if (selectionError) {
        expect(selectionError).toMatch(/SESSION_BUSY|忙|占用|连接中|正在连接/);
        release();
        await reconnect;
        await second.rpc.call('selectTarget', ['details']);
      }
      expect(await adapter.eval('document.title')).toBe('details');
      release();
      const reason = await reconnect;
      if (reason) expect(reason).not.toMatch(/超时|timed? ?out/i);
      expect.soft(await adapter.eval('document.title')).toBe('details');
      expect(adapter.listTargets().map(item => item.id).sort()).toEqual(['details', 'home']);
      expect(attempts).toEqual([9244]);
      expect(a.fixture.close).not.toHaveBeenCalled();
    } finally { release(); }
  });

  it.each(['正常恢复', '无状态广播', '仅断开', '同端口换实例', '异端口换实例'] as const)(
    'MCP 省略端口补查期间%s，原请求只能确认原连接', async scenario => {
      const original = surface('original'), returned = surface('returned');
      const home = surface('home'), details = surface('details');
      const a = endpoint(9244);
      a.attach(original);
      let hold = false, waiting = false;
      const { gate, release } = pauseTransport();
      const current = new Map([[9244, a]]);
      vi.mocked(fetch).mockImplementation(async input => {
        const peer = current.get(Number(new URL(String(input)).port));
        if (!peer) throw new Error('Unexpected discovery endpoint');
        const targets = peer.pages.map(item => item.target);
        if (peer === a && hold) { waiting = true; await gate; }
        return Response.json(targets);
      });
      try {
        const { first, second } = await start();
        const deps = mcpClient(first.rpc);
        const connected = { ok: true, data: { connected: true, port: 9244 } };
        expect(await dispatchTool('app.connect', { port: 9244 }, deps)).toMatchObject(connected);
        expect(await second.state()).toMatchObject({ connectedPort: 9244, targets: [{ id: 'original' }] });
        original.page.isClosed = () => true;
        a.pages.length = 0;
        expect(await second.rpc.call('refreshTargets')).toEqual([]);
        expect(adapter.listTargets()).toEqual([]);
        const pushed = first.states.length;
        if (scenario === '无状态广播') {
          // Suppress only unsolicited events on the MCP socket. Both clients still
          // exchange their actual requests and replies with the loopback bridge.
          const emit = first.socket.emit.bind(first.socket);
          vi.spyOn(first.socket, 'emit').mockImplementation((event, ...args) => {
            if (event === 'message' && JSON.parse(String(args[0])).event === 'session-state') return true;
            return emit(event, ...args);
          });
        }
        a.attach(returned);
        hold = true;
        let validAtReply: boolean | undefined;
        const reconnect = tracked(dispatchTool('app.connect', {}, deps).then(result => {
          validAtReply = a.fixture.up;
          return result;
        }));
        await vi.waitFor(() => expect(waiting).toBe(true));
        expect(validAtReply).toBeUndefined();
        const assertOriginal = async () => {
          release();
          expect(await reconnect).toMatchObject(connected);
          expect(await adapter.eval('document.title')).toBe('returned');
          expect(await second.state()).toMatchObject({ connectedPort: 9244, targets: [{ id: 'returned' }] });
          expect(attempts).toEqual([9244]);
        };
        if (scenario === '正常恢复' || scenario === '无状态广播') {
          await assertOriginal();
          if (scenario === '无状态广播') expect(first.states).toHaveLength(pushed);
          return;
        }
        const disconnect = await compete(second, () => second.rpc.call('disconnect'));
        // Allow a serialized implementation to drain the first call. The eventual
        // verdict below uses the connection at reply time, not this scheduling hint.
        if (a.fixture.up) release();
        const { reason: refusal } = await disconnect.result;
        if (refusal) {
          expect(refusal).toMatch(/SESSION_BUSY|忙|占用|连接中|正在连接/);
          expect(a.fixture.close).not.toHaveBeenCalled();
          await assertOriginal();
          await second.rpc.call('disconnect');
        }
        expect(await second.state()).toMatchObject({ connected: false, targets: [] });
        const replace = scenario !== '仅断开';
        const port = scenario === '同端口换实例' ? 9244 : 9255;
        if (replace) {
          const b = endpoint(port);
          b.attach(home); b.attach(details);
          current.set(port, b);
          await second.rpc.call('connect', [{ port }]);
          expect(await adapter.eval('document.title')).toBe('home');
          await second.rpc.call('selectTarget', ['details']);
          expect(await adapter.eval('document.title')).toBe('details');
        }
        const homeOperations = vi.spyOn(home.page, 'evaluate');
        const detailOperations = vi.spyOn(details.page, 'evaluate');
        release();
        const result = await reconnect;
        if (result.ok) {
          expect.soft(validAtReply, JSON.stringify(result)).toBe(true);
          expect.soft(result).toMatchObject(connected);
        } else {
          expect.soft(result.error).toMatch(/\S/);
          expect.soft(result.error).not.toMatch(/超时|timed? ?out/i);
        }
        expect(homeOperations).not.toHaveBeenCalled();
        expect(detailOperations).not.toHaveBeenCalled();
        if (replace) {
          expect(await adapter.eval('document.title')).toBe('details');
          expect(await second.state()).toMatchObject({ connected: true, connectedPort: port });
          expect(attempts).toEqual([9244, port]);
        } else {
          expect(await second.state()).toMatchObject({ connected: false, targets: [] });
          expect(attempts).toEqual([9244]);
        }
      } finally {
        release();
      }
    },
  );

  it.each(['正常恢复', '补查中外部掉线', '另一客户端断开并换到新应用'] as const)('%s，迟到的页面列表不覆盖后来的选择', async scenario => {
    const original = surface('original'), returned = surface('returned');
    const home = surface('home'), details = surface('details');
    const a = endpoint(9244), b = endpoint(9255);
    a.attach(original);
    b.attach(home); b.attach(details);
    let hold = false, waiting = false;
    const { gate, release } = pauseTransport();
    vi.mocked(fetch).mockImplementation(async input => {
      const port = Number(new URL(String(input)).port);
      const endpoint = port === 9244 ? a : port === 9255 ? b : undefined;
      if (!endpoint) throw new Error('Unexpected discovery endpoint');
      const targets = endpoint.pages.map(item => item.target);
      if (endpoint === a && hold) { waiting = true; await gate; }
      return Response.json(targets);
    });
    const title = () => adapter.eval('document.title');
    try {
      const { first, second } = await start();
      await first.rpc.call('connect', [{ port: 9244 }]);
      expect(await second.state()).toMatchObject({ connectedPort: 9244, targets: [{ id: 'original' }] });
      expect(await title()).toBe('original');
      original.page.isClosed = () => true;
      a.pages.length = 0;
      expect(await adapter.refreshTargets()).toEqual([]);
      expect(adapter.listTargets()).toEqual([]);
      a.attach(returned);
      hold = true;
      let validAtReply: boolean | undefined;
      const reconnect = tracked(first.rpc.call('connect', [{ port: 9244 }]).then(() => '', error => String(error))
        .then(reason => { validAtReply = a.fixture.up; return reason; }));
      await vi.waitFor(() => expect(waiting).toBe(true));
      expect(validAtReply).toBeUndefined();
      const expectInvalidated = async () => {
        const reason = await reconnect;
        expect.soft(reason).toMatch(/连接|断开|失效|过期|connect|closed|lost|stale/i);
        expect.soft(reason).not.toMatch(/超时|timed? ?out/i);
      };
      const restore = async () => {
        await second.rpc.call('connect', [{ port: 9255 }]);
        expect(await title()).toBe('home');
        await second.rpc.call('selectTarget', ['details']);
        expect(await title()).toBe('details');
      };
      if (scenario === '正常恢复') {
        release();
        expect(await reconnect).toBe('');
        expect(await title()).toBe('returned');
        expect(await second.state()).toMatchObject({ connected: true, connectedPort: 9244, targets: [{ id: 'returned' }] });
        expect(attempts).toEqual([9244]);
        return;
      }
      if (scenario === '补查中外部掉线') {
        a.fixture.up = false;
        a.fixture.events.emit('disconnected');
        release();
        await expectInvalidated();
        expect.soft(await second.state()).toMatchObject({ connected: false, targets: [] });
        await restore();
      } else {
        const disconnect = await compete(second, () => second.rpc.call('disconnect'));
        // A serialized disconnect may be queued behind the pending list. Release it only
        // if the original connection is still alive when the request reaches the server.
        const queuedOrBusy = a.fixture.up;
        if (queuedOrBusy) release();
        const { reason: refusal } = await disconnect.result;
        if (refusal) {
          expect(refusal).toMatch(/SESSION_BUSY|忙|占用|连接中|正在连接/);
          expect(a.fixture.close).not.toHaveBeenCalled();
          release();
          expect(await reconnect).toBe('');
          expect(await title()).toBe('returned');
          await second.rpc.call('disconnect');
          await restore();
        } else {
          if (!queuedOrBusy) {
            await restore();
            release();
          }
          const reason = await reconnect;
          if (reason) await expectInvalidated();
          else expect.soft(validAtReply).toBe(true);
          if (queuedOrBusy) await restore();
        }
      }
      // Read through the adapter's current target without re-selecting or refreshing it.
      expect.soft(await title()).toBe('details');
      for (const client of [first, second]) {
        const state = await client.state();
        expect(state).toMatchObject({ connected: true, connectedPort: 9255 });
        expect(state.targets.map(item => item.id).sort()).toEqual(['details', 'home']);
      }
      expect(b.fixture.close).not.toHaveBeenCalled();
      expect(attempts).toEqual([9244, 9255]);
    } finally {
      release();
    }
  });
});
