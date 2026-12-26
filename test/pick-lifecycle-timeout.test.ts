import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { JSDOM } from './helpers/dom';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

const draft = {
  schema: 'electron-auto-test/step/v2', app: { name: '订单' },
  steps: [{ id: 'save', type: 'click', source: 'agent', locator: { testId: 'save' } }],
};

it.each(['安装', '取消', '就绪后读回', '尚未命中时轮询'])('点选%s无回执时能恢复空闲，旧回执不打断下一轮点选', async phase => {
  const polling = phase === '就绪后读回' || phase === '尚未命中时轮询';
  const { window } = new JSDOM('<button data-testid="save">保存</button>', { runScripts: 'outside-only' });
  const button = window.document.querySelector('button')!;
  button.getBoundingClientRect = () => new window.DOMRect(20, 20, 120, 36);
  const save = vi.fn();
  button.addEventListener('click', save);
  const added = vi.spyOn(window.document, 'addEventListener');
  const removed = vi.spyOn(window.document, 'removeEventListener');
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let waiting = false, delivered = false, stallReads = false;
  const adapter = new PlaywrightCdpAdapter();
  const server = createServer();
  const bridge = attachKernelBridge(server, 9222, adapter);
  let rpc: RpcClient | undefined;
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    rpc = new RpcClient(`ws://127.0.0.1:${port}/kernel-ws`, {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket, requestTimeoutMs: 120_000,
    });
    const hits: unknown[] = [];
    const states: unknown[] = [];
    rpc.on('pick', event => hits.push(event));
    rpc.on('session-state', event => states.push(event));
    function prepare(stall: boolean) {
      prepareTransportConnection(async expression => {
        // 真实执行页面代码，只扣住旧连接的回执。通过 DOM 操作识别阶段。
        const result = await window.eval(expression);
        const changed = phase === '安装' ? added : removed;
        if (stall && (polling ? stallReads : changed.mock.calls.some(([name]) => name === 'click'))) {
          waiting = true;
          await held;
          delivered = true;
        }
        return result;
      });
      vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('Unexpected CDP connection'));
      const discover = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation((input, init) => input === `http://127.0.0.1:${port}/json`
        ? discover('http://127.0.0.1:9222/json', init) : Promise.resolve(Response.json({})));
    }
    prepare(true);
    await rpc.call('connect', [{ port }]);
    await rpc.call('loadScript', [draft]);
    // 推进产品时钟，外层 RPC 超时故意更长，不能拿客户端超时冒充服务端收尾。
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    if (window.Date !== Date) vi.spyOn(window.Date, 'now').mockImplementation(() => Date.now());
    if (phase !== '安装') {
      await rpc.call('startPick');
      expect(added.mock.calls.some(([name]) => name === 'click')).toBe(true);
    }
    let reply = 'pending';
    if (polling) {
      expect(states.at(-1)).toMatchObject({ connected: true, mode: 'picking' });
      stallReads = true;
      // 同时覆盖已发生命中和完全没有输入两条路径。后者不能靠单次命中自动解除拦截。
      if (phase === '就绪后读回') {
        const obsolete = window.document.createElement('button');
        obsolete.dataset.testid = 'obsolete';
        obsolete.textContent = '上一轮';
        obsolete.getBoundingClientRect = () => new window.DOMRect(180, 20, 120, 36);
        window.document.body.append(obsolete);
        const business = vi.fn();
        obsolete.addEventListener('click', business);
        obsolete.click();
        expect(business).not.toHaveBeenCalled();
      }
    } else {
      void rpc.call(phase === '安装' ? 'startPick' : 'cancelPick')
        .then(() => { reply = 'success'; }, error => { reply = String(error); });
    }
    await vi.waitFor(() => expect(waiting).toBe(true));
    await vi.advanceTimersByTimeAsync(30_000);
    if (polling) {
      // 不主动取消或断开，工作台必须收到结束通知，才能撤掉操作邀请。
      await vi.waitFor(() => expect(states.at(-1)).toMatchObject({ connected: true, mode: 'idle' }));
    } else await vi.waitFor(() => expect(reply).not.toBe('pending'));
    if (phase === '安装') expect(reply).toMatch(/超时|失败|无响应|未就绪|timeout|timed out|fail/i);
    expect(bridge.getState()).toMatchObject({ mode: 'idle', script: draft });
    // 断开或下一次安装本身也可能清除旧监听，先验证当前页面的第一次业务点击。
    expect(delivered).toBe(false);
    button.click();
    expect(save).toHaveBeenCalledOnce();
    expect(hits).toEqual([]);
    if (polling) {
      stallReads = false;
      vi.useRealTimers();
    } else {
      const disconnect = vi.spyOn(adapter, 'disconnect');
      let disconnected = 'pending';
      void rpc.call('disconnect').then(() => { disconnected = 'success'; }, error => { disconnected = String(error); });
      await vi.waitFor(() => expect(disconnect).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(disconnected).toBe('success'));
      expect(bridge.getState()).toMatchObject({ connected: false, mode: 'idle', targets: [], script: draft });
      vi.useRealTimers();
      prepare(false);
      await rpc.call('connect', [{ port }]);
    }
    await rpc.call('startPick');
    expect(delivered).toBe(false);
    release();
    await vi.waitFor(() => expect(delivered).toBe(true));
    expect(await rpc.call('session.state')).toMatchObject({ connected: true, mode: 'picking', script: draft });
    expect(hits).toEqual([]);
    button.click();
    await vi.waitFor(() => expect(hits).toMatchObject([{ targetId: 'main', locator: { testId: 'save' } }]));
    expect(save).toHaveBeenCalledOnce();
    await rpc.call('cancelPick');
    expect(await rpc.call('session.state')).toMatchObject({ mode: 'idle', script: draft });
    button.click();
    expect(save).toHaveBeenCalledTimes(2);
    expect(hits).toHaveLength(1);
  } finally {
    release();
    vi.useRealTimers();
    rpc?.close();
    try { await bridge.close(); await adapter.disconnect(); }
    finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      window.close();
      vi.restoreAllMocks();
    }
  }
}, 15_000);
