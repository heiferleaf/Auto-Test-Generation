import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import type { SessionSnapshot } from '../src/session/shared-state';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { bounded, ContextFixture, gate } from './helpers/independent-default-operation-context';

const manage = { css: '#manage' };
const draft = {
  schema: 'electron-auto-test/step/v2', app: { name: '工单' },
  steps: [{ id: 'submit', type: 'click', source: 'agent', target: 'A', locator: manage }],
};
const requests = {
  click: [manage], fill: [{ testId: 'memo' }, '订单 731'], select: [{ testId: 'plan' }, 'basic'],
  hover: [manage], selectTarget: ['B'], playback: [draft], startRecording: [], startPick: [],
};
type Operation = keyof typeof requests;

async function setup() {
  const target = new ContextFixture();
  const http = createServer();
  const clients: RpcClient[] = [];
  const hold = gate();
  let bridge: ReturnType<typeof attachKernelBridge> | undefined;
  onTestFinished(async () => {
    hold.release();
    for (const client of clients) client.close();
    try { await bridge?.close(); }
    finally {
      if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
      try { await target.stop(); }
      finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
    }
  });
  await target.start();
  const adapter = target.adapter;
  bridge = attachKernelBridge(http, 39441, adapter);
  await once(http.listen(0, '127.0.0.1'), 'listening');
  function open() {
    const rpc = new RpcClient('ws://127.0.0.1:' + (http.address() as AddressInfo).port + '/kernel-ws', {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket, requestTimeoutMs: 4000,
    });
    clients.push(rpc);
    return rpc;
  }
  const a = open(), b = open();
  const state = (client: RpcClient) => client.call<SessionSnapshot>('session.state');
  await a.call('connect', [{ port: 39441 }]);
  const initial = await state(a);
  expect(initial.targets.map(item => item.id).sort()).toEqual(['A', 'B']);
  expect(await state(b)).toMatchObject({ sessionId: initial.sessionId, connected: true, mode: 'idle' });

  const selectTarget = adapter.selectTarget.bind(adapter);
  const calls = {
    click: vi.spyOn(adapter, 'click'), playback: vi.spyOn(adapter, 'playback'),
    selectTarget: vi.spyOn(adapter, 'selectTarget'),
    fill: vi.spyOn(adapter, 'fill').mockResolvedValue(),
    hover: vi.spyOn(adapter, 'hover').mockResolvedValue(),
    select: vi.spyOn(adapter, 'select').mockResolvedValue(),
    startRecording: vi.spyOn(adapter, 'startRecording').mockImplementation(() => {}),
    stopRecording: vi.spyOn(adapter, 'stopRecording').mockResolvedValue([]),
    startPick: vi.spyOn(adapter, 'startPick').mockResolvedValue(),
    cancelPick: vi.spyOn(adapter, 'cancelPick').mockResolvedValue(),
  };
  const counts = () => Object.fromEntries(Object.entries(calls).map(([name, spy]) => [name, spy.mock.calls.length]));
  const rejected = new Map<Operation, number>();
  async function refuse(client: RpcClient, operation: Operation, args = requests[operation]) {
    const before = counts();
    const effects = target.counts();
    if (!rejected.has(operation)) rejected.set(operation, calls[operation].mock.calls.length);
    await expect.soft(client.call(operation, args), operation).rejects.toThrow(/SESSION_BUSY|忙碌|占用/);
    expect.soft(counts(), operation).toEqual(before);
    expect.soft(target.counts(), operation).toEqual(effects);
  }
  async function checkReleased(client: RpcClient) {
    expect((await state(client)).mode).toBe('idle');
    // 拒绝也不能变成排队，等原动作结算后再逐项对照冲突前的派发次数。
    for (const [operation, before] of rejected) expect(calls[operation], operation).toHaveBeenCalledTimes(before);
  }
  async function observe(client: RpcClient) {
    expect(await state(client)).toMatchObject({ sessionId: initial.sessionId, connected: true });
    expect(await client.call('query', [manage])).toMatchObject({ text: 'Manage' });
  }
  function begin(client: RpcClient, operation: Operation) {
    const pending = client.call(operation, requests[operation]);
    // 首次请求的失败在释放后单独核对，等待派发时也不产生未处理拒绝。
    void pending.catch(() => {});
    return pending;
  }
  return { target, a, b, begin, state, calls, hold, refuse, observe, checkReleased, selectTarget };
}

it('填写、选择、悬停在空闲时各派发一次，点击占用期间拒绝相同请求且不补发', async () => {
  const { target, a, b, begin, calls, hold, refuse, checkReleased } = await setup();
  const actions = ['fill', 'select', 'hover'] as const;
  for (const action of actions) {
    expect(calls[action]).not.toHaveBeenCalled();
    await b.call(action, requests[action]);
    expect(calls[action]).toHaveBeenCalledOnce();
    expect(calls[action].mock.calls[0].slice(0, requests[action].length)).toEqual(requests[action]);
  }
  target.clickGate = hold;
  const first = begin(a, 'click');
  await bounded(hold.entered, '直接点击');
  for (const action of actions) await refuse(b, action);
  hold.release();
  await first;
  await checkReleased(b);
  for (const action of actions) expect(calls[action]).toHaveBeenCalledOnce();
  expect(calls.click).toHaveBeenCalledOnce();
});

it.each(['playback', 'selectTarget', 'startRecording', 'startPick'] as const)(
  '直接点击已生效但未返回时，另一工作台的 %s 零派发，完成后才可独立操作',
  async operation => {
    const { target, a, b, begin, state, calls, hold, refuse, observe, checkReleased } = await setup();
    target.clickGate = hold;
    const first = begin(a, 'click');
    await bounded(hold.entered, '直接点击');
    expect(target.counts()).toEqual({ A: 1, B: 0 });
    await observe(b);
    await refuse(b, operation);
    for (const action of ['click', 'fill'] as const) await refuse(b, action);
    // 一次冲突不能释放原操作，亦不能允许同一网页重复提交。
    await refuse(a, 'click');
    hold.release();
    await first;
    await checkReleased(b);
    expect(calls.click).toHaveBeenCalledOnce();
    expect(calls[operation]).not.toHaveBeenCalled();
    expect(target.counts()).toEqual({ A: 1, B: 0 });

    const next = await b.call(operation, requests[operation]);
    expect(calls[operation]).toHaveBeenCalledOnce();
    if (operation === 'playback') {
      expect(next).toEqual({ ok: true });
      expect(target.counts()).toEqual({ A: 2, B: 0 });
      expect(await state(a)).toMatchObject({ run: { status: 'passed', steps: { submit: 'pass' } } });
    } else if (operation === 'selectTarget') {
      await b.call('click', [manage]);
      expect(target.counts()).toEqual({ A: 1, B: 1 });
    } else {
      const recording = operation === 'startRecording';
      expect((await state(a)).mode).toBe(recording ? 'recording' : 'picking');
      await b.call(recording ? 'stopRecording' : 'cancelPick');
      expect(target.counts()).toEqual({ A: 1, B: 0 });
    }
    expect((await state(a)).mode).toBe('idle');
  },
);

it.each(['playback', 'selectTarget', 'startRecording', 'startPick'] as const)(
  '%s 先占用时，兼容客户端不能写入或改选，活动结束后点击原定目标一次',
  async operation => {
    const { target, a, b, begin, state, calls, hold, refuse, observe, checkReleased, selectTarget } = await setup();
    if (operation === 'playback') target.clickGate = hold;
    if (operation === 'selectTarget') {
      calls.selectTarget.mockImplementationOnce(async id => { await hold.wait(); selectTarget(id); });
    }
    const first = begin(b, operation);
    const recording = operation === 'startRecording';
    const modal = recording || operation === 'startPick';
    if (modal) await first;
    else await bounded(hold.entered, operation);
    const active = await state(a);
    if (modal) expect(active.mode).toBe(recording ? 'recording' : 'picking');
    if (operation === 'playback') expect(active).toMatchObject({ mode: 'running', run: { status: 'running' } });
    await observe(a);
    for (const action of ['click', 'fill', 'select', 'hover'] as const) await refuse(a, action);
    // 首个请求正切到 B 时，竞争者反向改选 A。其余场景从 A 尝试切到 B。
    await refuse(a, 'selectTarget', [operation === 'selectTarget' ? 'A' : 'B']);
    expect((await state(a)).mode).toBe(active.mode);
    if (modal) await b.call(recording ? 'stopRecording' : 'cancelPick');
    hold.release();
    const result = await first;
    if (operation === 'playback') expect(result).toEqual({ ok: true });
    await checkReleased(a);
    expect(target.counts()).toEqual({ A: Number(operation === 'playback'), B: 0 });
    await a.call('click', [manage]);
    expect(target.counts()).toEqual(operation === 'selectTarget' ? { A: 0, B: 1 } : { A: operation === 'playback' ? 2 : 1, B: 0 });
  },
);

it('直接点击未返回时只提供已有目标列表，不在点击期间或结束后补发刷新', async () => {
  const { target, a, b, begin, state, calls, hold, checkReleased } = await setup();
  const cached = (await state(b)).targets;
  target.clickGate = hold;
  const first = begin(a, 'click');
  await bounded(hold.entered, '直接点击');
  expect(target.counts()).toEqual({ A: 1, B: 0 });
  const refresh = vi.spyOn(target.adapter, 'refreshTargets');
  expect(await b.call('refreshTargets')).toEqual(cached);
  expect.soft(refresh).not.toHaveBeenCalled();
  hold.release();
  await first;
  await checkReleased(b);
  expect(refresh).not.toHaveBeenCalled();
  expect(calls.click).toHaveBeenCalledOnce();
  expect(target.counts()).toEqual({ A: 1, B: 0 });
  const fresh = await b.call<SessionSnapshot['targets']>('refreshTargets');
  expect(refresh).toHaveBeenCalledOnce();
  expect(fresh.map(item => item.id).sort()).toEqual(['A', 'B']);
});

it('实际刷新目标列表期间拒绝另一客户端点击，刷新完成后才可独立点击一次', async () => {
  const { target, a, b, hold, refuse, calls, checkReleased } = await setup();
  const original = target.adapter.refreshTargets.bind(target.adapter);
  const refresh = vi.spyOn(target.adapter, 'refreshTargets').mockImplementationOnce(async () => {
    await hold.wait();
    return original();
  });
  const first = b.call<SessionSnapshot['targets']>('refreshTargets');
  void first.catch(() => {});
  await bounded(hold.entered, '实际刷新目标');
  await refuse(a, 'click');
  expect(calls.click).not.toHaveBeenCalled();
  expect(target.counts()).toEqual({ A: 0, B: 0 });
  hold.release();
  expect((await first).map(item => item.id).sort()).toEqual(['A', 'B']);
  expect(refresh).toHaveBeenCalledOnce();
  await checkReleased(a);
  await a.call('click', [manage]);
  expect(calls.click).toHaveBeenCalledOnce();
  expect(target.counts()).toEqual({ A: 1, B: 0 });
});

it('直接填写派发后明确失败，期间不能插入另一轮写入，随后可独立填写和回放', async () => {
  const { a, b, target, calls, hold, refuse, observe, begin, checkReleased } = await setup();
  calls.fill.mockImplementationOnce(async () => { await hold.wait(); throw new Error('订单 731 已关闭'); });
  const first = begin(a, 'fill');
  await bounded(hold.entered, '填写派发');
  await observe(b);
  await refuse(b, 'click');
  await refuse(b, 'playback');
  hold.release();
  await expect(first).rejects.toThrow(/订单 731 已关闭/);
  expect(calls.fill).toHaveBeenCalledOnce();
  expect(calls.click).not.toHaveBeenCalled();
  expect(calls.playback).not.toHaveBeenCalled();
  await checkReleased(b);
  await b.call('fill', [{ testId: 'memo' }, '订单 852']);
  expect(calls.fill.mock.calls.map(([locator, value]) => [locator, value]))
    .toEqual([requests.fill, [{ testId: 'memo' }, '订单 852']]);
  expect(await b.call('playback', [draft])).toEqual({ ok: true });
  expect(target.counts()).toEqual({ A: 1, B: 0 });
});
