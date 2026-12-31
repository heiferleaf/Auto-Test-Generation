import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import type { CdpConnectionState } from '../src/cdp/adapter';
import type { InteractionEvent } from '../src/recorder/recorder';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import type { SessionSnapshot } from '../src/session/shared-state';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { attachKernelBridge } from '../src/ui/bridge-server';

const click: InteractionEvent = { type: 'click', target: 'main', locator: { testId: 'recorded-add' } };
const fill = (value: string): InteractionEvent => ({
  type: 'fill', target: 'main', locator: { testId: 'recorded-note' }, params: { value },
});
const draft = { schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps: [
  { id: 'saved', source: 'agent', type: 'click', locator: { testId: 'existing' } },
] };

function observe(rpc: RpcClient) {
  const previews: { id: unknown; phase: string; events: unknown[] }[] = [];
  const events: unknown[] = [], states: SessionSnapshot[] = [], order: string[] = [];
  rpc.on('recording-preview', value => {
    const preview = value as typeof previews[number];
    previews.push(preview);
    order.push(preview.phase);
  });
  rpc.on('recording', value => { events.push(value); order.push('event'); });
  rpc.on('session-state', value => {
    const state = value as SessionSnapshot;
    states.push(state);
    if (state.mode === 'idle' && order.at(-1) !== 'idle') order.push('idle');
  });
  // 同一连接的只读回执排在先前的推送之后。每条连接分别核对，不能用发起方的回执替代。
  async function check(mode: 'idle' | 'recording', connected = true) {
    const current = await rpc.call<SessionSnapshot>('session.state');
    expect(current).toMatchObject({ mode, connected, script: draft });
    expect(JSON.stringify([...states, current])).not.toMatch(/recorded-add|recorded-note/);
  }
  function liveId() {
    const id = previews[0]?.id;
    expect(typeof id === 'string' ? id.trim().length > 0 : typeof id === 'number').toBe(true);
    return id;
  }
  return { rpc, previews, events, states, order, check, liveId };
}

async function setup() {
  let connection: CdpConnectionState = { connected: false };
  const listeners = new Set<(state: CdpConnectionState) => void>();
  function publish(state: CdpConnectionState) {
    connection = state;
    for (const notify of listeners) notify(state);
  }
  // 保留每轮回调，允许停录、失败或断线后再投递旧事件。最终排空单独控制。
  const callbacks: ((event: InteractionEvent) => void)[] = [];
  const install = vi.fn((): void | Promise<void> => {});
  const stop = vi.fn(async (): Promise<InteractionEvent[]> => []);
  const lose = () => publish({ connected: false });
  const changes: (number | 'disconnect')[] = [];
  const adapter: KernelAdapter = {
    connect: async options => {
      const port = options?.port ?? 9244;
      if (connection.connected && connection.connectedPort === port) return;
      changes.push(port);
      publish({ connected: true, connectedPort: port });
    },
    disconnect: async () => { changes.push('disconnect'); lose(); },
    getConnectionState: () => connection,
    onConnectionChanged: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    listTargets: () => connection.connected ? [{ id: 'main', type: 'page', title: '订单' }] : [],
    startRecording: listener => {
      if (!listener) throw new Error('未订阅操作');
      callbacks.push(listener);
      return install();
    },
    stopRecording: stop, startPick() {}, cancelPick() {},
    selectTarget() {}, click: async () => {}, fill: async () => {}, select: async () => {},
    hover: async () => {}, wait: async () => {}, eval: async () => undefined,
    snapshot: async () => [], query: async () => undefined, screenshot: async () => Buffer.alloc(0),
    locateVisual: async () => ({ x: 0, y: 0, width: 1, height: 1, visible: true, inViewport: true }),
    playback: async () => ({ ok: true }),
  };
  const server = createServer();
  const bridge = attachKernelBridge(server, 9244, adapter);
  const clients: RpcClient[] = [];
  onTestFinished(async () => {
    for (const rpc of clients) rpc.close();
    try { await bridge.close(); }
    finally { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/kernel-ws`;
  function join() {
    const rpc = new RpcClient(url, {
      createSocket: address => new WebSocket(address) as unknown as RpcSocket, requestTimeoutMs: 2000,
    });
    clients.push(rpc);
    return observe(rpc);
  }
  const owner = join(), watcher = join();
  await owner.rpc.call('connect', [{ port: 9244 }]);
  await owner.rpc.call('loadScript', [draft]);
  await watcher.check('idle');
  watcher.order.length = 0;
  return { owner, watcher, join, callbacks, install, stop, lose, changes };
}

it('已有和中途加入的连接分别收到一次快照、后续增量及含末次输入的终稿，发起方只收增量', async () => {
  const { owner, watcher, join, callbacks, stop } = await setup();
  await owner.rpc.call('startRecording');
  await watcher.check('recording');
  const id = watcher.liveId();
  expect(watcher.previews).toEqual([{ id, phase: 'live', events: [] }]);
  const prefix = [click, click, fill('草')];
  for (const event of prefix) callbacks[0](event);
  await watcher.check('recording');
  expect(watcher.events).toEqual(prefix);
  const late = join();
  const live = { id, phase: 'live', events: prefix };
  await vi.waitFor(() => expect(late.previews).toEqual([live]));
  await late.check('recording');
  expect(late.events).toEqual([]);
  callbacks[0](fill('草稿'));
  await late.check('recording');
  expect(late.events).toEqual([fill('草稿')]);
  const final = [click, click, fill('定稿')];
  stop.mockResolvedValue(final);
  expect(await owner.rpc.call('stopRecording')).toEqual(final);
  await owner.check('idle');
  expect(owner.previews).toEqual([]);
  expect(owner.events).toEqual([...prefix, fill('草稿')]);
  for (const client of [watcher, late]) {
    await client.check('idle');
    const snapshot = client === late ? live : { ...live, events: [] };
    const events = client === late ? [fill('草稿')] : owner.events;
    expect(client.previews).toEqual([snapshot, { id, phase: 'complete', events: final }]);
    expect(client.events).toEqual(events);
    expect(client.order).toEqual(['live', ...events.map(() => 'event'), 'complete', 'idle']);
  }
  const after = join();
  await after.check('idle');
  expect(after.previews).toEqual([]);
  expect(after.events).toEqual([]);
});

it('旁观者不能接管或停录，退出旁观后发起方仍可继续，空闲后不能借停录取得历史', async () => {
  const { owner, watcher, callbacks, stop, install, join } = await setup();
  await owner.rpc.call('startRecording');
  callbacks[0](click);
  stop.mockResolvedValue([click]);
  await expect(watcher.rpc.call('startRecording')).rejects.toThrow(/SESSION_BUSY|录制|忙/);
  await expect(watcher.rpc.call('stopRecording')).rejects.toThrow(/SESSION|录制|发起|owner/i);
  await watcher.check('recording');
  expect(install).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
  watcher.rpc.close();
  const witness = join();
  await witness.check('recording');
  callbacks[0](fill('确认'));
  const final = [click, fill('确认')];
  stop.mockResolvedValue(final);
  expect(await owner.rpc.call('stopRecording')).toEqual(final);
  expect(owner.events).toEqual(final);
  await witness.check('idle');
  expect(witness.previews.map(item => item.phase)).toEqual(['live', 'complete']);
  await expect(witness.rpc.call('stopRecording')).rejects.toThrow(/SESSION|录制|发起|owner/i);
  expect(stop).toHaveBeenCalledOnce();
});

it.each(['准备', '录制', '收尾'])('%s期间旁观者不能断开或切换目标，同端口复用不影响原录制', async phase => {
  const { owner, watcher, callbacks, install, stop, changes } = await setup();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const pause = vi.fn(() => held);
  const final = [click, fill('排空时的最终输入')];
  stop.mockResolvedValue(final);
  if (phase === '准备') install.mockImplementationOnce(pause);
  if (phase === '收尾') stop.mockImplementationOnce(async () => { await pause(); return final; });
  const recording = (async () => {
    await owner.rpc.call('startRecording');
    callbacks[0](click);
    if (phase === '录制') await pause();
    callbacks[0](fill('草稿'));
    return owner.rpc.call('stopRecording');
  })();
  void recording.catch(() => {});
  try {
    await vi.waitFor(() => expect(pause).toHaveBeenCalledOnce());
    const busy = /SESSION_BUSY|录制|发起|占用|owner|recording/i;
    await expect(watcher.rpc.call('disconnect')).rejects.toThrow(busy);
    await expect(watcher.rpc.call('connect', [{ port: 9355 }])).rejects.toThrow(busy);
    await watcher.rpc.call('connect', [{ port: 9244 }]);
    expect(await watcher.rpc.call('session.state')).toMatchObject({ connected: true, connectedPort: 9244, script: draft });
    expect(changes).toEqual([9244]);
    expect(stop).toHaveBeenCalledTimes(phase === '收尾' ? 1 : 0);
    expect(watcher.previews.map(item => item.phase)).toEqual(phase === '准备' ? [] : ['live']);
  } finally {
    release();
    await recording;
  }
  expect(await recording).toEqual(final);
  await watcher.check('idle');
  const id = watcher.liveId();
  expect(watcher.previews).toEqual([{ id, phase: 'live', events: [] }, { id, phase: 'complete', events: final }]);
  expect(watcher.events).toEqual([click, fill('草稿')]);
  expect(owner.events).toEqual(watcher.events);
  expect(install).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
  expect(changes).toEqual([9244]);
});

it('注入失败即释放占用，旧回调在重试期间无效', async () => {
  const { owner, watcher, install, callbacks, stop } = await setup();
  install.mockImplementationOnce(() => { throw new Error('安装未成功'); });
  await expect(owner.rpc.call('startRecording')).rejects.toThrow(/安装未成功/);
  await watcher.check('idle');
  expect(watcher.previews).toEqual([]);
  await owner.rpc.call('startRecording');
  callbacks[0](fill('失效'));
  callbacks[1](click);
  stop.mockResolvedValue([click]);
  expect(await owner.rpc.call('stopRecording')).toEqual([click]);
  await watcher.check('idle');
  expect(watcher.events).toEqual([click]);
  expect(owner.events).toEqual([click]);
  expect(watcher.previews.map(item => item.phase)).toEqual(['live', 'complete']);
});

it.each(['异步注入失败', '注入中断线后才返回成功'])('%s不发布录制，重试只交付新操作', async cause => {
  const { owner, watcher, join, install, callbacks, stop, lose } = await setup();
  let ready!: () => void, fail!: (error: Error) => void;
  const pending = new Promise<void>((resolve, reject) => { ready = resolve; fail = reject; });
  // 即使旧桥忽略了安装 Promise，也应以 RPC 实际回执判定失败，避免未处理的拒绝干扰其他用例。
  void pending.catch(() => {});
  install.mockImplementationOnce(() => pending);
  const result = owner.rpc.call('startRecording').then(() => '', error => String(error));
  const lost = cause === '注入中断线后才返回成功';
  try {
    await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
    callbacks[0](fill('尚未就绪'));
    const during = join();
    await during.rpc.call('session.state');
    expect.soft(during.previews).toEqual([]);
    expect.soft(during.events).toEqual([]);
    if (lost) {
      lose();
      await watcher.check('idle', false);
      ready();
    } else fail(new Error('异步安装失败'));
    const error = await result;
    expect(error).toMatch(lost ? /\S/ : /异步安装失败/);
    expect(error).not.toMatch(/超时|timeout|timed out/i);
    await watcher.check('idle', !lost);
    await during.check('idle', !lost);
    for (const observer of [watcher, during]) {
      expect(observer.states.some(state => state.mode === 'recording')).toBe(false);
      expect(observer.previews).toEqual([]);
      expect(observer.events).toEqual([]);
    }
    if (lost) await owner.rpc.call('connect', [{ port: 9244 }]);
    await owner.rpc.call('startRecording');
    callbacks[0](fill('旧注入迟到'));
    callbacks[1](click);
    stop.mockResolvedValue([click]);
    expect(await owner.rpc.call('stopRecording')).toEqual([click]);
    expect(owner.events).toEqual([click]);
    for (const observer of [watcher, during]) {
      await observer.check('idle');
      const id = watcher.liveId();
      expect(observer.events).toEqual([click]);
      expect(observer.previews).toEqual([
        { id, phase: 'live', events: [] },
        { id, phase: 'complete', events: [click] },
      ]);
    }
  } finally { ready(); }
});

it.each(['正常停录', '控制连接丢失', '发起方退出', '排空失败'])('%s后隔离历史与迟到回调，下一轮可换人发起', async cause => {
  const { owner, watcher, join, callbacks, stop, lose } = await setup();
  await owner.rpc.call('startRecording');
  const partial = fill('第一轮');
  callbacks[0](partial);
  await watcher.check('recording');
  expect(watcher.events).toEqual([partial]);
  stop.mockResolvedValue([partial]);
  if (cause === '控制连接丢失') lose();
  else if (cause === '发起方退出') owner.rpc.close();
  else if (cause === '排空失败') {
    stop.mockRejectedValueOnce(new Error('无法排空'));
    await expect(owner.rpc.call('stopRecording')).rejects.toThrow(/无法排空/);
  } else expect(await owner.rpc.call('stopRecording')).toEqual([partial]);
  await vi.waitFor(() => expect(watcher.order).toContain('idle'));
  const first = watcher.liveId();
  const completed = cause === '正常停录';
  const phase = completed ? 'complete' : 'interrupted';
  expect(watcher.previews).toEqual([
    { id: first, phase: 'live', events: [] },
    { id: first, phase, events: completed ? [partial] : [] },
  ]);
  expect(watcher.order).toEqual(['live', 'event', phase, 'idle']);
  await watcher.check('idle', cause !== '控制连接丢失');
  callbacks[0](fill('轮次之间'));
  if (cause === '控制连接丢失') await watcher.rpc.call('connect', [{ port: 9244 }]);
  const next = join();
  await next.check('idle');
  expect(next.previews).toEqual([]);
  await watcher.rpc.call('startRecording');
  callbacks[0](fill('上轮迟到'));
  callbacks[1](click);
  await next.check('recording');
  const second = next.liveId();
  expect(second).not.toEqual(first);
  const late = join();
  await late.check('recording');
  expect(late.previews).toEqual([{ id: second, phase: 'live', events: [click] }]);
  stop.mockResolvedValue([click]);
  expect(await watcher.rpc.call('stopRecording')).toEqual([click]);
  await watcher.check('idle');
  await next.check('idle');
  expect(next.events).toEqual([click]);
  expect(next.previews).toEqual([
    { id: second, phase: 'live', events: [] },
    { id: second, phase: 'complete', events: [click] },
  ]);
  expect(watcher.events).toEqual([partial, click]);
  expect(watcher.previews).toHaveLength(2);
});

it('软件退出后只有上轮发起方能取得一次中断说明，迟到停录不能影响他人新开的录制', async () => {
  const { owner, watcher, callbacks, stop, lose } = await setup();
  await owner.rpc.call('startRecording');
  const partial = fill('发起端已收到的前缀');
  callbacks[0](partial);
  await owner.check('recording');
  expect(owner.events).toEqual([partial]);
  lose();
  await watcher.check('idle', false);
  const first = watcher.liveId();
  expect(watcher.previews).toEqual([
    { id: first, phase: 'live', events: [] }, { id: first, phase: 'interrupted', events: [] },
  ]);
  async function rejectNonOwner(client: RpcClient) {
    const refusal = await client.call('stopRecording').then(() => '', error => String(error));
    expect(refusal).toMatch(/SESSION|发起|所有者|owner/i);
    expect(refusal).not.toContain('RECORDING_INCOMPLETE');
  }
  await rejectNonOwner(watcher.rpc);
  await watcher.rpc.call('connect', [{ port: 9244 }]);
  await watcher.rpc.call('startRecording');
  callbacks[1](click);
  await owner.check('recording');
  const before = stop.mock.calls.length;
  await expect(owner.rpc.call('stopRecording')).rejects.toThrow(/^RECORDING_INCOMPLETE\b/);
  await rejectNonOwner(owner.rpc);
  await watcher.check('recording');
  expect(stop).toHaveBeenCalledTimes(before);
  callbacks[0](fill('上轮迟到'));
  const final = [click, fill('下轮继续输入')];
  callbacks[1](final[1]);
  stop.mockResolvedValue(final);
  expect(await watcher.rpc.call('stopRecording')).toEqual(final);
  expect(stop).toHaveBeenCalledTimes(before + 1);
  await owner.check('idle');
  expect(owner.events).toEqual([partial, ...final]);
  expect(watcher.events).toEqual([partial, ...final]);
  const second = owner.liveId();
  expect(second).not.toEqual(first);
  expect(owner.previews).toEqual([
    { id: second, phase: 'live', events: [] }, { id: second, phase: 'complete', events: final },
  ]);
});

it('同一发起方在软件重连后直接开新轮，成功停录只交付新操作且不遗留旧中断说明', async () => {
  const { owner, watcher, callbacks, stop, lose } = await setup();
  await owner.rpc.call('startRecording');
  const partial = fill('旧输入');
  callbacks[0](partial);
  await owner.check('recording');
  expect(owner.events).toEqual([partial]);
  lose();
  await owner.check('idle', false);
  await owner.rpc.call('connect', [{ port: 9244 }]);
  await owner.rpc.call('startRecording');
  callbacks[0](fill('旧回调'));
  callbacks[1](click);
  const before = stop.mock.calls.length;
  stop.mockResolvedValue([click]);
  expect(await owner.rpc.call('stopRecording')).toEqual([click]);
  const refusal = await owner.rpc.call('stopRecording').then(() => '', error => String(error));
  expect(refusal).toMatch(/SESSION|发起|所有者|owner/i);
  expect(refusal).not.toContain('RECORDING_INCOMPLETE');
  expect(stop).toHaveBeenCalledTimes(before + 1);
  await watcher.check('idle');
  expect(owner.events).toEqual([partial, click]);
  expect(watcher.events).toEqual([partial, click]);
  const first = watcher.liveId(), second = watcher.previews[2]?.id;
  expect(second).toBeDefined();
  expect(second).not.toEqual(first);
  expect(watcher.previews).toEqual([
    { id: first, phase: 'live', events: [] }, { id: first, phase: 'interrupted', events: [] },
    { id: second, phase: 'live', events: [] }, { id: second, phase: 'complete', events: [click] },
  ]);
});
