import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import type { SessionSnapshot } from '../src/session/shared-state';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

const selected = { targetId: 'main', locator: { testId: 'private-choice', css: '#invoice-731', name: 'Billing-Q92' } };
const stale = { testId: 'obsolete-choice', css: '#retired-A89' };
const refused = /SESSION|点选|发起|占用|owner|busy|pick/i;

async function setup() {
  const adapter = new PlaywrightCdpAdapter();
  const picker: Pick<KernelAdapter, 'startPick' | 'cancelPick'> = adapter;
  prepareTransportConnection();
  const install = vi.fn((): void | Promise<void> => {});
  const cancel = vi.spyOn(picker, 'cancelPick').mockImplementation(() => {});
  // 保存已撤销的监听，模拟旧页面排队中的通知。
  const start = vi.spyOn(picker, 'startPick').mockImplementation(() => install());
  const http = createServer();
  const bridge = attachKernelBridge(http, 9222, adapter);
  const clients: RpcClient[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(async () => {
    release();
    for (const rpc of clients) rpc.close();
    try { await bridge.close(); }
    finally {
      if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
      vi.restoreAllMocks();
    }
  });
  await once(http.listen(0, '127.0.0.1'), 'listening');
  function open() {
    const frames: string[] = [], hits: unknown[] = [], modes: string[] = [];
    const rpc = new RpcClient('ws://127.0.0.1:' + (http.address() as AddressInfo).port + '/kernel-ws', {
      createSocket: address => {
        const socket = new WebSocket(address);
        socket.on('message', frame => frames.push(frame.toString()));
        return socket as unknown as RpcSocket;
      },
      requestTimeoutMs: 4000,
    });
    clients.push(rpc);
    rpc.on('pick', value => hits.push(value));
    rpc.on('session-state', value => modes.push((value as SessionSnapshot).mode));
    // 各自读回，确保该连接先前的推送都已到达。
    async function check(mode: string, connected = true) {
      expect(await rpc.call('session.state')).toMatchObject({ mode, connected });
      expect(modes.at(-1)).toBe(mode);
      for (const marker of Object.values(stale)) expect(frames.join('')).not.toContain(marker);
    }
    return { rpc, frames, hits, modes, check };
  }
  const a = open(), b = open();
  await a.rpc.call('connect', [{ port: 9222 }]);
  await b.check('idle');
  async function finish(owner: typeof a, watcher?: typeof a) {
    const [pick] = start.mock.calls.at(-1)!;
    pick(selected.locator, selected.targetId);
    pick(stale, 'main');
    await owner.check('idle');
    expect(owner.hits).toMatchObject([selected]);
    if (watcher) {
      await watcher.check('idle');
      expect.soft(watcher.hits).toEqual([]);
      // 即使没有发 pick 事件，也不能把部分定位线索夹在其它消息中。
      const wire = watcher.frames.join('');
      expect.soft(Object.values(selected.locator).filter(marker => wire.includes(marker))).toEqual([]);
    }
  }
  return { a, b, adapter, start, install, cancel, held, release, finish };
}

it('仅发起页收到首个命中，两页收到忙闲，空闲取消不触碰监听', async () => {
  const { a, b, cancel, finish } = await setup();
  await a.rpc.call('startPick');
  await a.check('picking');
  await b.check('picking');
  await finish(a, b);
  const count = cancel.mock.calls.length;
  await a.rpc.call('cancelPick');
  expect(cancel).toHaveBeenCalledTimes(count);
});

it('准备时广播占用，拒绝旁观页抢占和取消', async () => {
  const { a, b, install, start, cancel, held, release, finish } = await setup();
  install.mockImplementationOnce(() => held);
  const first = a.rpc.call('startPick').then(() => '', error => String(error));
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(await b.rpc.call('session.state')).toMatchObject({ mode: 'picking' });
  expect.soft(b.modes.at(-1)).toBe('picking');
  await expect.soft(b.rpc.call('startPick')).rejects.toThrow(refused);
  await expect.soft(b.rpc.call('cancelPick')).rejects.toThrow(refused);
  expect(cancel).not.toHaveBeenCalled();
  expect(start).toHaveBeenCalledOnce();
  release();
  expect(await first).toBe('');
  await finish(a, b);
});

it.each(['成功', '失败'])('发起页取消后重开，旧准备%s和通知无效', async outcome => {
  const { a, b, install, start, cancel, held, release, finish } = await setup();
  install.mockImplementationOnce(async () => {
    await held;
    if (outcome === '失败') throw new Error('上一轮准备失败');
  });
  const first = a.rpc.call('startPick').catch(error => String(error));
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  await a.rpc.call('cancelPick');
  expect(cancel).toHaveBeenCalledOnce();
  await b.check('idle');
  await a.rpc.call('startPick');
  await b.check('picking');
  const old = start.mock.calls[0];
  release();
  expect(String(await first)).not.toMatch(/timeout|超时/i);
  old[0](stale, 'main');
  old[1]?.();
  await b.check('picking');
  expect(cancel).toHaveBeenCalledOnce();
  await finish(a, b);
});

it('取消回执晚于软件重连和新一轮点选时不终止新监听', async () => {
  const { a, b, adapter, cancel, held, release, finish } = await setup();
  await a.rpc.call('startPick');
  cancel.mockImplementationOnce(() => held);
  const first = a.rpc.call('cancelPick').catch(error => String(error));
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  await adapter.disconnect();
  await b.check('idle', false);
  prepareTransportConnection();
  await b.rpc.call('connect', [{ port: 9222 }]);
  await b.rpc.call('startPick');
  await a.check('picking');
  const count = cancel.mock.calls.length;
  release();
  expect(String(await first)).not.toMatch(/timeout|超时/i);
  await b.check('picking');
  expect(cancel).toHaveBeenCalledTimes(count);
  await finish(b, a);
});

it('监听失效后另一页发起点选，旧页迟到的取消和命中不得中止新点选', async () => {
  const { a, b, start, cancel, finish } = await setup();
  await a.rpc.call('startPick');
  const [pick, unavailable] = start.mock.calls[0];
  expect(unavailable).toBeTypeOf('function');
  unavailable!();
  await b.check('idle');
  await b.rpc.call('startPick');
  const count = cancel.mock.calls.length;
  await expect(a.rpc.call('cancelPick')).rejects.toThrow(refused);
  pick(stale, 'main');
  unavailable!();
  await a.check('picking');
  expect(cancel).toHaveBeenCalledTimes(count);
  await finish(b, a);
});

it.each(['发起页退出', '软件断开'])('%s释放监听，旧命中不能交给接手的网页', async cause => {
  const { a, b, adapter, start, cancel, finish } = await setup();
  await a.rpc.call('startPick');
  await b.check('picking');
  const closed = cause === '发起页退出';
  if (closed) a.rpc.close();
  else await adapter.disconnect();
  await vi.waitFor(() => expect(b.modes.at(-1)).toBe('idle'));
  await b.check('idle', closed);
  expect(cancel).toHaveBeenCalled();
  if (!closed) {
    prepareTransportConnection();
    await b.rpc.call('connect', [{ port: 9222 }]);
  }
  await b.rpc.call('startPick');
  start.mock.calls[0][0](stale, 'main');
  await b.check('picking');
  await finish(b, closed ? undefined : a);
});
