import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import type { SessionSnapshot } from '../src/session/shared-state';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { JSDOM } from './helpers/dom';
import { bounded, gate } from './helpers/independent-default-operation-context';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

async function withClients(adapter: BridgeAdapter, check: (owner: RpcClient, other: RpcClient) => Promise<void>) {
  const server = createServer();
  const bridge = attachKernelBridge(server, 9222, adapter);
  const clients: RpcClient[] = [];
  try {
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/kernel-ws';
    function join() {
      const rpc = new RpcClient(url, {
        createSocket: address => new WebSocket(address) as unknown as RpcSocket, requestTimeoutMs: 2500,
      });
      clients.push(rpc);
      return rpc;
    }
    const owner = join(), other = join();
    await owner.call('connect', [{ port: 9222 }]);
    expect(await other.call('session.state')).toMatchObject({ connected: true, mode: 'idle' });
    await check(owner, other);
  } finally {
    for (const client of clients) client.close();
    try { await bridge.close(); }
    finally { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); }
  }
}

const busy = /\bSESSION_BUSY\b/;

async function whileBlocked(hold: ReturnType<typeof gate>, change: Promise<unknown>, check: () => Promise<void>) {
  let settled = false;
  void change.then(() => { settled = true; }, () => { settled = true; });
  try {
    await bounded(hold.entered, '连接状态正在切换');
    expect(settled).toBe(false);
    await check();
    expect(settled, '冲突请求必须在连接切换完成前得到明确答复').toBe(false);
  } finally {
    hold.release();
    await change;
  }
}

const action = { testId: 'submit-order-731' };
const draft = {
  schema: 'electron-auto-test/step/v2', app: { name: '签收' },
  steps: [{ id: 'submit', source: 'agent', type: 'click', locator: action }],
};
const conflicts = {
  refreshTargets: [], connect: [{ port: 9444 }], startPick: [], startRecording: [],
  click: [action], playback: [draft],
};

async function rejectWhileClosing(owner: RpcClient, other: RpcClient, hold: ReturnType<typeof gate>,
  oldTarget: string, method: keyof typeof conflicts) {
  const before = await other.call<SessionSnapshot>('session.state');
  await owner.call('session.state');
  const broadcasts: SessionSnapshot[] = [];
  function observe(value: unknown) { broadcasts.push(value as SessionSnapshot); }
  owner.on('session-state', observe);
  other.on('session-state', observe);
  try {
    await whileBlocked(hold, owner.call('disconnect'), async () => {
      await expect.soft(other.call(method, conflicts[method])).rejects.toThrow(busy);
    });
    // 两个连接分别等到此前的推送送达。允许正常清空列表，不能再广播旧目标或进入业务模式。
    for (const client of [owner, other]) {
      const state = await client.call<SessionSnapshot>('session.state');
      expect.soft(state.script).toEqual(before.script);
      expect.soft(state.run).toEqual(before.run);
    }
    expect.soft(broadcasts.filter(state => state.targets.some(target => target.id === oldTarget))).toEqual([]);
    if (before.mode === 'idle') expect.soft(broadcasts.filter(state => state.mode !== 'idle')).toEqual([]);
  } finally {
    owner.off('session-state', observe);
    other.off('session-state', observe);
  }
}

it.each(Object.keys(conflicts) as (keyof typeof conflicts)[])('旧适配器断开待定期间拒绝 %s，不派发或写入，随后可重新接入', async method => {
  const closing = gate(), reopening = gate();
  const oldPage = { id: 'former', type: 'page' as const, title: '上次订单' };
  const newPage = { id: 'current', type: 'page' as const, title: '新订单' };
  let pages: typeof oldPage[] = [];
  const list = () => pages.map(page => ({ ...page }));
  let disconnecting = false;
  const calls: string[] = [], writes: string[] = [];
  const unexpected = (): never => { throw new Error('不应触发业务操作'); };
  const adapter: BridgeAdapter & { refreshTargets(): Promise<typeof pages> } = {
    async connect(options) {
      calls.push('connect:' + options?.port);
      if (options?.port === 9333) { await reopening.wait(); pages = [newPage]; }
      else pages = [oldPage];
    },
    async disconnect() { calls.push('disconnect'); if (disconnecting) await closing.wait(); pages = []; },
    async refreshTargets() { calls.push('refreshTargets'); return list(); },
    listTargets: list, selectTarget: unexpected,
    startPick() { calls.push('startPick'); }, cancelPick() {},
    startRecording() { calls.push('startRecording'); }, async stopRecording() { return []; },
    async click() { calls.push('click'); writes.push('直接提交'); },
    async playback() { calls.push('playback'); writes.push('回放提交'); return { ok: true }; },
    fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected,
    eval: unexpected, snapshot: unexpected, query: unexpected, screenshot: unexpected, locateVisual: unexpected,
  };
  await withClients(adapter, async (owner, other) => {
    expect(await other.call('refreshTargets')).toEqual([oldPage]);
    await owner.call('loadScript', [{ ...draft, steps: [{ ...draft.steps[0], id: 'original' }] }]);
    calls.length = 0;
    disconnecting = true;
    try { await rejectWhileClosing(owner, other, closing, oldPage.id, method); }
    finally { closing.release(); }
    expect(await other.call('session.state')).toMatchObject({ connected: false, mode: 'idle', targets: [] });
    expect(calls).toEqual(['disconnect']);
    expect(writes).toEqual([]);
    expect(await other.call('refreshTargets')).toEqual([]);
    await whileBlocked(reopening, owner.call('connect', [{ port: 9333 }]), async () => {
      await expect.soft(other.call('refreshTargets')).rejects.toThrow(busy);
    });
    expect(await other.call('refreshTargets')).toEqual([newPage]);
    expect(await other.call('session.state')).toMatchObject({ connected: true, targets: [newPage] });
    expect(calls.filter(call => call !== 'refreshTargets')).toEqual(['disconnect', 'connect:9333']);
    expect(writes).toEqual([]);
  });
});

it('真实适配器点选后断开，页面已移除监听但回执未到时刷新须报忙碌', async () => {
  const { window } = new JSDOM('<button>签收</button>', { runScripts: 'outside-only' });
  const adapter = new PlaywrightCdpAdapter();
  const cleanup = gate();
  try {
    const added = vi.spyOn(window.document, 'addEventListener');
    const removed = vi.spyOn(window.document, 'removeEventListener');
    let disconnecting = false;
    prepareTransportConnection(async expression => {
      const result = await window.eval(expression);
      if (disconnecting && removed.mock.calls.some(([type]) => type === 'click')) await cleanup.wait();
      return result;
    });
    vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('意外的第二条 CDP 连接'));
    const discovery = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => String(input) === 'http://127.0.0.1:9222/json'
      ? discovery(input, init) : Promise.resolve(Response.json({})));
    await withClients(adapter, async (owner, other) => {
      await owner.call('startPick');
      expect(added.mock.calls.some(([type]) => type === 'click')).toBe(true);
      expect(await other.call('session.state')).toMatchObject({ mode: 'picking', targets: [{ id: 'main' }] });
      removed.mockClear();
      disconnecting = true;
      try { await rejectWhileClosing(owner, other, cleanup, 'main', 'refreshTargets'); }
      finally { cleanup.release(); }
      expect(await other.call('session.state')).toMatchObject({ connected: false, mode: 'idle', targets: [] });
      expect(await other.call('refreshTargets')).toEqual([]);
      const business = vi.fn();
      const button = window.document.querySelector('button')!;
      button.addEventListener('click', business);
      button.click();
      expect(business).toHaveBeenCalledOnce();
    });
  } finally {
    cleanup.release();
    try { await adapter.disconnect(); }
    finally { window.close(); vi.restoreAllMocks(); }
  }
});
