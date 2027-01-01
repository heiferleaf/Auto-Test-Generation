// @vitest-environment jsdom
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { Step } from '../src/types/step';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { bootAppFixture } from './helpers/boot-app-fixture';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function legacy(step: Step) {
  const app = await bootAppFixture();
  app.state.scopedPickSupported = false;
  await app.load({ schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps: [step] });
  document.querySelector<HTMLElement>('[data-cfg-node="review"]')!.click();
  app.click('edit');
  const starts = () => app.requests.filter(r => ['startPick', 'startScopedPick'].includes(r.method))
    .map(({ method, args }) => ({ method, args }));
  return { ...app, starts };
}

const receipt: Step = {
  id: 'review', type: 'assert', source: 'agent', target: 'main',
  params: { assertion: { kind: 'textContains', value: '已审核', locator: { css: '#old' } } },
};
const memo: Step = {
  id: 'review', type: 'fill', source: 'agent', target: 'main', locator: { css: '#old' }, params: { value: '备注' },
};

it.each([
  { step: memo, scope: { action: 'fill' }, path: 'params.value' },
  { step: { ...receipt, target: { frameText: '订单 517' } }, scope: { frameText: '订单 517' }, path: 'assertion.value' },
])('旧服务不支持 $scope 时提醒重启，保留未确认修改且不回退到普通点选', async ({ step, scope, path }) => {
  const app = await legacy(step);
  const field = () => document.querySelector<HTMLInputElement>('[data-edit-field="' + path + '"]')!;
  field().value = '未确认的修改';
  field().dispatchEvent(new Event('input', { bubbles: true }));
  app.click('pick');
  await vi.waitFor(() => {
    expect(app.starts()).toStrictEqual([{ method: 'startScopedPick', args: [scope] }]);
    expect(document.querySelector('[data-pick-mode]')).toBeNull();
    const notices = document.querySelectorAll('[role="alert"], [role="status"], [aria-live], [data-banner], [data-edit-error]');
    expect(Array.from(notices).some(node => !node.closest('[hidden],[aria-hidden="true"]') &&
      /重启|重新启动/.test(node.textContent ?? ''))).toBe(true);
  });
  app.pick({ targetId: 'main', locator: { css: '#late' } });
  expect(field().value).toBe('未确认的修改');
  expect(document.querySelector<HTMLInputElement>('[data-edit-field="' +
    (step.type === 'fill' ? 'locator.css' : 'assertion.locator.css') + '"]')?.value).toBe('#old');
  expect(app.requests.filter(r => ['playback', 'startRecording', 'startPick'].includes(r.method))).toEqual([]);
});

it('旧服务的普通观察仍可无参数点选，保存后提交原样的观察对象', async () => {
  const app = await legacy(receipt);
  app.click('pick');
  await vi.waitFor(() => expect(app.starts()).toStrictEqual([{ method: 'startPick', args: [] }]));
  const locator = { css: '#new > span', text: '已审核' };
  app.pick({ targetId: 'main', locator });
  app.click('save-edit');
  expect(app.requests.filter(r => r.method === 'playback')).toEqual([]);
  expect((await app.runPayload()).steps).toEqual([{ ...receipt, params: {
    assertion: { ...receipt.params!.assertion!, locator },
  } }]);
});

it('桥接层拒绝无效范围且不启动监听，之后仍可分别发起限定和普通点选', async () => {
  prepareTransportConnection();
  const adapter = new PlaywrightCdpAdapter();
  const start = vi.spyOn(adapter, 'startPick').mockResolvedValue();
  vi.spyOn(adapter, 'cancelPick').mockResolvedValue();
  const server = createServer();
  const bridge = attachKernelBridge(server, 9222, adapter);
  let rpc: RpcClient | undefined;
  try {
    await once(server.listen(0, '127.0.0.1'), 'listening');
    rpc = new RpcClient('ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/kernel-ws', {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket, requestTimeoutMs: 4000,
    });
    await rpc.call('connect', [{ port: 9222 }]);
    const invalid = [
      [], [null], [[]], [{}], ['click'], [{ action: 'click' }, { frameText: '订单 517' }],
      [{ action: 'assert' }], [{ action: null, frameText: '订单 517' }], [{ action: 'fill', targetId: 'other' }],
      ...[null, 42, '', ' \t ', '订单\r517', '订单\n517', '订单\u2028517', '订单\u2029517']
        .map(frameText => [{ action: 'click', frameText }]),
    ];
    for (const args of invalid) {
      await expect(rpc.call('startScopedPick', args), JSON.stringify(args)).rejects.toThrow();
      expect(start).not.toHaveBeenCalled();
      expect(await rpc.call('session.state')).toMatchObject({ connected: true, mode: 'idle' });
    }
    const frameText = '  订单 517 & <复核>  ';
    const hits: unknown[] = [];
    rpc.on('pick', data => hits.push(data));
    // 交替限定和普通观察，检查新请求没有继承上一次的动作或业务标识。
    const cases = [
      { scope: { action: 'fill', frameText }, css: '#memo', targetId: 'detail-517' },
      { scope: undefined, css: '#receipt > span', targetId: 'main' },
      { scope: { frameText }, css: '#status > span', targetId: 'detail-517' },
      { scope: { action: 'click' }, css: '#submit', targetId: 'main' },
    ];
    for (const [index, { scope, css, targetId }] of cases.entries()) {
      if (scope) await rpc.call('startScopedPick', [scope]);
      else await rpc.call('startPick');
      expect(start).toHaveBeenCalledTimes(index + 1);
      expect(await rpc.call('session.state')).toMatchObject({ mode: 'picking' });
      const call = start.mock.calls[index];
      const options = (call as unknown[]).filter(value => value && typeof value === 'object' &&
        ('action' in value || 'frameText' in value));
      expect(options).toEqual(scope ? [scope] : []);
      if (index > 0) {
        // 即使旧监听迟到的事件来自本轮目标，也不能占用本轮的首次命中。
        const [previousPick] = start.mock.calls[index - 1];
        previousPick({ css: '#previous-round' }, targetId);
        expect(await rpc.call('session.state')).toMatchObject({ mode: 'picking' });
        expect(hits).toEqual([]);
      }
      const locator = { css, name: '对象 ' + index };
      const [pick] = call;
      pick(locator, targetId);
      pick({ css: '#late' }, 'other');
      expect(await rpc.call('session.state')).toMatchObject({ mode: 'idle' });
      expect(hits.splice(0)).toMatchObject([{ locator, targetId }]);
    }
  } finally {
    rpc?.close();
    try { await bridge.close(); }
    finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      await adapter.disconnect();
    }
  }
});
