import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import type { CdpConnectionState } from '../src/cdp/adapter';
import type { Script } from '../src/types/step';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { exposeIndependentDom, independentDom } from './helpers/independent-dom';

const a = 39441, b = 39442;
const png = readFileSync(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url));
const draft: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: '订单' },
  steps: [{ id: 'receipt', type: 'waitUntil', source: 'agent', params: {
    timeoutMs: 5000, assertion: { kind: 'textContains', locator: { testId: 'result' }, value: '订单 731 已完成' },
  } }],
  shots: { receipt: 'data:image/png;base64,' + png.toString('base64') },
};
const controls = { playback: 'run-all', startPick: 'pick', startRecording: 'toggle-record' };
const otherDraft: Script = { ...draft, app: { name: '另一份业务稿' } };
type Action = keyof typeof controls;
const actions = Object.keys(controls) as Action[];
type Request = { id: number; method: string; args?: unknown[]; expectedPort?: number };
type Reply = { id: number; ok: boolean; error?: string };
type State = { connected: boolean; connectedPort?: number; mode: string; script?: Script; run?: unknown };

// 两个软件故意使用完全相同的窗口和业务稿。只由适配器记录真正收到动作的端口。
async function service(initial: number, refuseA = false, observation: 'events' | 'legacy' | 'reported' = 'events') {
  let connection: CdpConnectionState = observation === 'events' ? { connected: true, connectedPort: initial } : { connected: false };
  const listeners = new Set<(state: CdpConnectionState) => void>();
  const effects: Array<{ method: Action; port?: number }> = [];
  const applications: Array<number | undefined> = [];
  let rejectAttempt!: () => void;
  const attempting = new Promise<void>(resolve => { rejectAttempt = resolve; });
  const publish = (next: CdpConnectionState) => {
    connection = next;
    for (const listener of listeners) listener(next);
  };
  const effect = (method: Action) => {
    effects.push({ method, port: connection.connected ? connection.connectedPort : undefined });
  };
  const unexpected = () => { throw new Error('意外的应用操作'); };
  const adapter: BridgeAdapter = {
    ...(observation === 'legacy' ? {} : { getConnectionState: () => connection }),
    ...(observation === 'events' ? {
      onConnectionChanged(listener: (state: CdpConnectionState) => void) {
        listeners.add(listener); return () => { listeners.delete(listener); };
      },
    } : {}),
    async connect(options) {
      applications.push(options?.port);
      if (refuseA && options?.port === a) {
        await attempting;
        throw new Error('指定软件暂时无法接入');
      }
      publish({ connected: true, connectedPort: observation === 'reported' ? initial : options?.port ?? initial });
    },
    async disconnect() { publish({ connected: false }); },
    listTargets: () => connection.connected ? [{ id: 'orders', type: 'page', title: '订单' }] : [],
    selectTarget() {},
    async playback() { effect('playback'); return { ok: true }; },
    startPick() { effect('startPick'); }, cancelPick() {},
    startRecording() { effect('startRecording'); }, async stopRecording() { return []; },
    screenshot: async () => png,
    locateVisual: async () => ({ x: 0, y: 0, width: 2, height: 1, visible: true, inViewport: true }),
    click: unexpected, fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected,
    eval: unexpected, snapshot: unexpected, query: unexpected,
  };
  const http = createServer();
  const bridge = attachKernelBridge(http, undefined, adapter);
  let owner: RpcClient | undefined;
  const sockets = new Set<WebSocket>();
  let dom: ReturnType<typeof independentDom>;
  onTestFinished(async () => {
    try {
      rejectAttempt();
      owner?.close();
      // 保持页面环境至最后一个断开事件处理完毕，避免清理时遗留未完成的回调。
      await Promise.all([...sockets].map(async socket => {
        if (socket.readyState === WebSocket.CLOSED) return;
        const closed = once(socket, 'close');
        if (socket.readyState !== WebSocket.CLOSING) socket.terminate();
        await closed;
      }));
    } finally {
      try { await bridge.close(); }
      finally {
        dom?.window.close();
        vi.unstubAllGlobals();
        if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
      }
    }
  });
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const host = '127.0.0.1:' + (http.address() as AddressInfo).port;
  const url = 'ws://' + host + '/kernel-ws';
  owner = new RpcClient(url, { createSocket(address) {
    const socket = new WebSocket(address);
    sockets.add(socket);
    return socket as unknown as RpcSocket;
  } });
  await owner.call('loadScript', [draft]);
  const state = () => owner!.call<State>('session.state');
  expect(await state()).toMatchObject({ ...connection, mode: 'idle' });

  async function open(explicit?: number) {
    vi.resetModules();
    const query = explicit ? '&cdp=' + explicit : '';
    dom = independentDom('<div id="app"></div>', 'http://' + host + '/?live=1' + query);
    exposeIndependentDom(dom);
    const requests: Request[] = [];
    const replies: Reply[] = [];
    const delayed: State[] = [];
    const delivered: State[] = [];
    let hold = false;
    class PageSocket extends WebSocket {
      constructor(address: string) {
        super(address);
        sockets.add(this);
        const send = this.send.bind(this);
        this.send = (data: unknown) => {
          requests.push(JSON.parse(String(data)));
          send(String(data));
        };
        // 只对网页扣住真实服务发来的切换广播，不能影响 RPC 回包或另一客户端。
        const emit = this.emit.bind(this);
        this.emit = (event: string | symbol, ...args: unknown[]) => {
          if (event === 'message') {
            const frame = JSON.parse(String(args[0]));
            if (frame.event === 'session-state') {
              if (hold) { delayed.push(frame.data); return true; }
              delivered.push(frame.data);
            }
            if (typeof frame.ok === 'boolean') replies.push(frame);
          }
          return Reflect.apply(emit, this, [event, ...args]);
        };
      }
    }
    vi.stubGlobal('WebSocket', PageSocket);
    await import('../src/ui/app');
    const doc: Document = dom.window.document;
    const status = () => doc.querySelector('[data-conn-status]')?.textContent;
    const button = (action: string) => doc.querySelector<HTMLButtonElement>('[data-action="' + action + '"]');
    const ready = async () => {
      await vi.waitFor(() => {
        expect(status()).toBe('已连接');
        expect(button('toggle-record')?.disabled).toBe(false);
        expect(doc.querySelector('[data-cfg-node="receipt"]')).toBeTruthy();
        expect(requests.some(r => r.method === 'listTargets')).toBe(true);
      });
      await setImmediate();
    };
    const prepare = (action: Action) => {
      if (action === 'startPick') {
        doc.querySelector<HTMLElement>('[data-cfg-node="receipt"]')!.click();
        button('edit')!.click();
      }
      expect(button(controls[action])?.disabled).toBe(false);
    };
    const business = () => requests.filter(r => actions.includes(r.method as Action));
    const perform = async (action: Action) => {
      expect(business()).toHaveLength(0);
      const control = button(controls[action]);
      expect(control?.disabled).toBe(false);
      control!.click();
      await vi.waitFor(() => {
        expect(business().map(r => r.method)).toEqual([action]);
        expect(replies.some(r => r.id === business()[0].id)).toBe(true);
      });
      await setImmediate();
      const request = business()[0];
      expect(business()).toHaveLength(1);
      expect.soft(request.expectedPort).toBe(initial);
      if (action === 'playback') expect(request.args?.[0]).toEqual(draft);
      return replies.find(r => r.id === request.id)!;
    };
    const importDraft = async () => {
      button('import')!.click();
      const input = doc.querySelector<HTMLInputElement>('[data-import-file]')!;
      Object.defineProperty(input, 'files', { configurable: true, value: [{ name: 'orders.json', text: async () => JSON.stringify(draft) }] });
      input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      await vi.waitFor(() => expect(doc.querySelector('[data-cfg-node="receipt"]')).toBeTruthy());
    };
    return { requests, replies, status, button, ready, prepare, perform, business, delayed, delivered, importDraft,
      holdBroadcasts() { hold = true; } };
  }

  async function direct(action: Action, expectedPort?: number, script = draft) {
    const socket = new WebSocket(url);
    sockets.add(socket);
    const replies: Reply[] = [];
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw));
      if (frame.id === 731) replies.push(frame);
    });
    await once(socket, 'open');
    socket.send(JSON.stringify({ id: 731, method: action, args: action === 'playback' ? [script] : [], expectedPort }));
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    return replies[0];
  }
  return { open, direct, state, effects, applications, rejectAttempt, drop: () => publish({ connected: false }),
    disconnect: () => owner!.call('disconnect'),
    switchTo: (port: number) => owner!.call('connect', [{ port }]) };
}

it.each(actions)('已明确端口的网页在切换广播到达前点击 %s，服务不得把动作交给新软件', async action => {
  const h = await service(a);
  const page = await h.open(a);
  await page.ready();
  page.prepare(action);
  page.holdBroadcasts();
  await h.switchTo(b);
  expect(await h.state()).toMatchObject({ connected: true, connectedPort: b });
  await vi.waitFor(() => expect(page.delayed.some(s => s.connectedPort === b)).toBe(true));
  expect(page.delivered.at(-1)?.connectedPort).toBe(a);
  expect(page.status()).toBe('已连接');
  const reply = await page.perform(action);
  expect.soft(reply).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) });
  expect.soft(h.effects).toEqual([]);
  expect(await h.state()).toMatchObject({ mode: 'idle', connected: true, connectedPort: b });
});

for (const explicit of [true, false]) {
  const mode = explicit ? '网页指定端口' : '网页未指定，使用服务实际确认的非默认端口';
  it.each(actions)(mode + '时只派发 %s 一次', async action => {
    const port = explicit ? a : b;
    const h = await service(port);
    const page = await h.open(explicit ? port : undefined);
    await page.ready();
    expect(await h.state()).toMatchObject({ connected: true, connectedPort: port });
    page.prepare(action);
    expect(await page.perform(action)).toMatchObject({ ok: true });
    expect(h.effects).toEqual([{ method: action, port }]);
  });
}

it.each(actions)('真实服务验证 %s 的顶层端口，错误端口及离线均拒绝，正确端口仍可用', async action => {
  const h = await service(b);
  const before = await h.state();
  expect(before.script).toEqual(draft);
  expect.soft(await h.direct(action, a, otherDraft)).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) });
  expect.soft(h.effects).toEqual([]);
  const after = await h.state();
  expect(after).toMatchObject({ script: draft, mode: 'idle', connectedPort: b });
  expect(after.run).toEqual(before.run);
  h.drop();
  expect(await h.state()).toMatchObject({ connected: false });
  expect.soft(await h.direct(action, b, otherDraft)).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) });
  expect.soft(h.effects).toEqual([]);
  await h.switchTo(b);
  expect(await h.direct(action, b)).toMatchObject({ ok: true });
  expect(h.effects).toEqual([{ method: action, port: b }]);
});

it('旧适配器无连接状态接口时，显式接入成功后绑定该端口，断开撤销，切换后只允许新端口', async () => {
  const h = await service(a, false, 'legacy');
  await h.switchTo(a);
  expect(h.applications).toEqual([a]);
  expect.soft(await h.state()).toMatchObject({ connected: true, connectedPort: a });
  expect.soft(await h.direct('playback', a)).toMatchObject({ ok: true });
  expect.soft(h.effects).toEqual([{ method: 'playback', port: a }]);
  await h.disconnect();
  expect(await h.state()).toMatchObject({ connected: false });
  expect(await h.direct('playback', a, otherDraft)).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) });
  await h.switchTo(b);
  expect(h.applications).toEqual([a, b]);
  expect.soft(await h.state()).toMatchObject({ connected: true, connectedPort: b });
  expect(await h.direct('playback', a, otherDraft)).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) });
  expect((await h.state()).script).toEqual(draft);
  expect.soft(await h.direct('playback', b)).toMatchObject({ ok: true });
  expect(h.effects).toEqual([{ method: 'playback', port: a }, { method: 'playback', port: b }]);
});

it('适配器能回报实际端口时，不能用接入请求的端口覆盖其它软件的真实回报', async () => {
  const h = await service(b, false, 'reported');
  await h.switchTo(a);
  expect(h.applications).toEqual([a]);
  expect(await h.state()).toMatchObject({ connected: true, connectedPort: b });
  expect(await h.direct('playback', a, otherDraft)).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) });
  expect(h.effects).toEqual([]);
  expect((await h.state()).script).toEqual(draft);
  expect(await h.direct('playback', b)).toMatchObject({ ok: true });
  expect(h.effects).toEqual([{ method: 'playback', port: b }]);
});

it('已有调用省略顶层端口仍能在当前软件运行一次', async () => {
  const h = await service(a);
  expect(await h.direct('playback')).toMatchObject({ ok: true });
  expect(h.effects).toEqual([{ method: 'playback', port: a }]);
});

it('连接直接切换后原网页不能跟随新端口解锁，点击运行不得派发', async () => {
  const h = await service(a);
  const page = await h.open(a);
  await page.ready();
  await h.switchTo(b);
  await vi.waitFor(() => expect(page.delivered.some(s => s.connectedPort === b)).toBe(true));
  await setImmediate();
  expect.soft(page.status()).not.toBe('已连接');
  expect.soft(page.button('toggle-record')?.disabled).toBe(true);
  page.button('run-all')!.click();
  await setImmediate();
  expect(page.business()).toEqual([]);
  expect(h.effects).toEqual([]);
  expect(await h.state()).toMatchObject({ connectedPort: b, mode: 'idle' });
});

it('网页首次指定的软件接入失败，已有另一软件的问候和后续状态均不能解锁运行', async () => {
  const h = await service(b, true);
  const page = await h.open(a);
  await vi.waitFor(() => {
    expect(page.delivered.some(s => s.connectedPort === b)).toBe(true);
    expect(h.applications).toContain(a);
  });
  await setImmediate();
  expect.soft(page.status()).not.toBe('已连接');
  expect.soft(page.button('toggle-record')?.disabled).not.toBe(false);
  page.button('run-all')?.click();
  await setImmediate();
  expect.soft(page.business()).toEqual([]);
  h.rejectAttempt();
  await vi.waitFor(() => {
    const attempt = page.requests.find(r => r.method === 'connect');
    expect(attempt?.args?.[0]).toMatchObject({ port: a });
    expect(page.replies.find(r => r.id === attempt?.id)?.ok).toBe(false);
  });
  await page.importDraft();
  h.drop();
  await h.switchTo(b);
  await setImmediate();
  expect.soft(page.status()).not.toBe('已连接');
  expect.soft(page.button('toggle-record')?.disabled).toBe(true);
  page.button('run-all')!.click();
  await setImmediate();
  expect(page.business()).toEqual([]);
  expect(h.effects).toEqual([]);
  expect(await h.state()).toMatchObject({ connectedPort: b, mode: 'idle' });
});
