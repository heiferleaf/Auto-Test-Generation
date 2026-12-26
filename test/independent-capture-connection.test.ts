import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { JSDOM } from './helpers/dom';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

const disconnected = /未连接|尚未连接|请先连接|没有连接|not[_ ]connected|disconnected|connect first/i;
const capture = [
  { start: 'startRecording', mode: 'recording' },
  { start: 'startPick', mode: 'picking' },
] as const;
const click = (testId: string) => ({ type: 'click', target: 'main', locator: { testId } });

async function target(getSessionId?: () => string | undefined) {
  const adapter = new PlaywrightCdpAdapter();
  const { window } = new JSDOM(
    '<button data-testid="archive">Archive</button><button data-testid="publish">Publish</button>',
    { runScripts: 'outside-only' },
  );
  const effects: string[] = [];
  for (const [index, button] of window.document.querySelectorAll('button').entries()) {
    // The picker needs a visible, nonzero box. JSDOM does not compute layout.
    button.getBoundingClientRect = () => new window.DOMRect(20 + index * 160, 20, 120, 36);
    button.addEventListener('click', () => effects.push(button.dataset.testid!));
  }
  const server = createServer((req, res) => {
    if (req.url !== '/health') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: getSessionId?.() }));
  });
  const listeners = vi.spyOn(window.document, 'addEventListener');
  let port: number;
  function prepare() {
    prepareTransportConnection(async expression => window.eval(expression));
    // The helper queues one owned browser. Extra connection attempts must never reach a real local port.
    vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('Unexpected CDP connection'));
    const discover = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => input === `http://127.0.0.1:${port}/json`
      ? discover('http://127.0.0.1:9222/json', init) : Promise.resolve(Response.json({})));
  }
  async function close() {
    try { await adapter.disconnect(); }
    finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      window.close();
      vi.restoreAllMocks();
    }
  }
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    prepare();
  } catch (error) { await close(); throw error; }
  return {
    adapter, effects, prepare, server, port, close,
    async press(id: string, mode: 'recording' | 'picking') {
      await vi.waitFor(() => {
        if (mode === 'recording') expect(window.eval('window.__recActive')).toBe(true);
        else expect(listeners.mock.calls.some(([name]) => name === 'click')).toBe(true);
      });
      window.document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click();
    },
  };
}

async function workbench(legacy = false) {
  let bridge: ReturnType<typeof attachKernelBridge>;
  const page = await target(() => bridge?.getState().sessionId);
  // A legacy client can connect and list targets without reporting connection identity or changes.
  const adapter: BridgeAdapter = legacy ? new Proxy(page.adapter, {
    get(target, key) {
      if (key === 'getConnectionState' || key === 'onConnectionChanged') return undefined;
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) : page.adapter;
  try { bridge = attachKernelBridge(page.server, page.port, adapter); }
  catch (error) { await page.close(); throw error; }
  const clients: RpcClient[] = [];
  async function close() {
    for (const client of clients) client.close();
    try { await bridge.close(); }
    finally { await page.close(); }
  }
  function open() {
    const client = new RpcClient(`ws://127.0.0.1:${page.port}/kernel-ws`, {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket, requestTimeoutMs: 2000,
    });
    clients.push(client);
    return client;
  }
  return { ...page, open, close };
}

it.each(capture)('适配器未连接时同步拒绝 $start，无轮询，随后可连接并完成捕获', async ({ start, mode }) => {
  const page = await target();
  const { adapter } = page;
  try {
    const poll = vi.spyOn(globalThis, 'setInterval');
    const rejected = vi.fn();
    expect.soft(() => adapter[start](rejected)).toThrow(disconnected);
    expect.soft(poll).not.toHaveBeenCalled();
    expect.soft(fetch).not.toHaveBeenCalled();
    expect.soft(chromium.connectOverCDP).not.toHaveBeenCalled();
    await adapter.connect({ port: page.port });
    expect(adapter.listTargets()).toMatchObject([{ id: 'main' }]);
    const accepted = vi.fn();
    adapter[start](accepted);
    await page.press('publish', mode);
    if (start === 'startRecording') {
      expect(await adapter.stopRecording()).toMatchObject([click('publish')]);
      expect(page.effects).toEqual(['publish']);
    } else {
      await vi.waitFor(() => expect(accepted.mock.calls).toMatchObject([[{ testId: 'publish' }, 'main']]));
      expect(page.effects).toEqual([]);
    }
    expect(rejected).not.toHaveBeenCalled();
  } finally { await page.close(); }
});

it.each(capture.flatMap(row => ['原连接', '新连接', '无可选连接状态接口的新连接'].map(owner => ({ ...row, owner }))))(
  'WS 未连接时拒绝 $start，保留原稿，$owner 可直接连接并完成捕获', async ({ start, mode, owner }) => {
    const legacy = owner === '无可选连接状态接口的新连接';
    const h = await workbench(legacy);
    try {
      const first = h.open();
      const draft = { schema: 'electron-auto-test/step/v2', app: { name: 'Editor' }, steps: [
        { id: 'saved', type: 'click', source: 'agent', locator: { testId: 'archive' } },
      ] };
      await first.call('loadScript', [draft]);
      const idle = { connected: false, mode: 'idle', targets: [], script: draft };
      expect(await first.call('session.state')).toMatchObject(idle);
      const pushed: string[] = [];
      first.on('session-state', event => pushed.push((event as { mode: string }).mode));
      const dispatched = vi.spyOn(h.adapter, start);
      const refusal = await first.call(start).then(() => '', error => String(error));
      expect.soft(refusal).toMatch(disconnected);
      expect.soft(await first.call('session.state')).toMatchObject(idle);
      expect.soft(pushed.filter(value => value !== 'idle')).toEqual([]);
      // A legacy adapter itself must reject the request when the bridge has no identity API.
      if (!legacy) expect.soft(dispatched).not.toHaveBeenCalled();
      expect.soft(fetch).not.toHaveBeenCalled();
      expect.soft(chromium.connectOverCDP).not.toHaveBeenCalled();

      // Keep the rejected socket alive. Closing it or sending stop could conceal a leaked owner.
      const next = owner === '原连接' ? first : h.open();
      await next.call('connect', [{ port: h.port }]);
      expect(await next.call('session.state')).toMatchObject({ connected: true, mode: 'idle', targets: [{ id: 'main' }], script: draft });
      const selected: unknown[] = [];
      next.on('pick', event => selected.push(event));
      await next.call(start);
      expect(await first.call('session.state')).toMatchObject({ connected: true, mode });
      await h.press('publish', mode);
      if (start === 'startRecording') {
        expect(await next.call('stopRecording')).toMatchObject([click('publish')]);
        expect(h.effects).toEqual(['publish']);
      } else {
        await vi.waitFor(() => expect(selected).toMatchObject([{ targetId: 'main', locator: { testId: 'publish' } }]));
        expect(h.effects).toEqual([]);
      }
      expect(await next.call('session.state')).toMatchObject({ connected: true, mode: 'idle' });
    } finally { await h.close(); }
  },
);

it('公开 stdio MCP 断开后拒绝开录，保留已完成录制，重新连接后只收到新操作', async () => {
  const h = await workbench();
  const client = new Client({ name: 'capture-connection', version: '1' });
  async function call(name: string, args = {}) {
    const reply = await client.callTool({ name, arguments: args });
    const text = (reply.content as { type: string; text?: string }[]).find(item => item.type === 'text')?.text;
    if (!text || reply.isError) throw new Error(text ?? 'Missing MCP response');
    return JSON.parse(text);
  }
  try {
    const observer = h.open();
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'], stderr: 'pipe',
    }));
    expect(await call('workbench.start', { port: h.port, cdpPort: h.port })).toMatchObject({ reused: true });
    async function record(id: string) {
      await call('app.connect', { port: h.port });
      await call('record.start');
      expect(await observer.call('session.state')).toMatchObject({ connected: true, mode: 'recording' });
      await h.press(id, 'recording');
      expect(await call('record.stop')).toMatchObject({ events: [click(id)] });
      expect(await observer.call('session.state')).toMatchObject({ connected: true, mode: 'idle' });
      const result = await call('record.get_steps');
      expect(result).toMatchObject({ steps: [{ type: 'click', locator: { testId: id } }] });
      return result;
    }
    const archived = await record('archive');
    await call('app.disconnect');
    const idle = { connected: false, mode: 'idle', targets: [] };
    expect(await observer.call('session.state')).toMatchObject(idle);
    h.prepare();
    vi.mocked(chromium.connectOverCDP).mockClear();
    vi.mocked(fetch).mockClear();
    const dispatched = vi.spyOn(h.adapter, 'startRecording');
    await expect.soft(call('record.start')).rejects.toThrow(disconnected);
    expect.soft(dispatched).not.toHaveBeenCalled();
    expect.soft(chromium.connectOverCDP).not.toHaveBeenCalled();
    expect.soft(fetch).not.toHaveBeenCalled();
    expect.soft(await observer.call('session.state')).toMatchObject(idle);
    expect.soft(await call('record.get_steps')).toEqual(archived);
    await record('publish');
    expect(h.effects).toEqual(['archive', 'publish']);
  } finally {
    try { await client.close(); }
    finally { await h.close(); }
  }
}, 30_000);
