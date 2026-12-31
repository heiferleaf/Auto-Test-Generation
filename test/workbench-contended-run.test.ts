import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { runCli } from '../src/cli';
import type { Script } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { WsKernel } from '../src/ui/ws-kernel';
import { contractDom, testRoot } from './helpers/independent-ui-contract';

const picture = (color: string) => 'data:image/png;base64,' +
  readFileSync(join(testRoot, `test/fixtures/independent-png/${color}-2x1-stored.png`)).toString('base64');
const draft = (name: string): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: '订单' },
  steps: [
    { id: 'open', type: 'click', source: 'agent', locator: { role: 'button', name } },
    { id: 'receipt', type: 'waitUntil', source: 'agent', params: {
      assertion: { kind: 'textContains', value: '订单已打开' }, timeoutMs: 5000,
    } },
  ],
});

const local = { ...draft('查看乙单'), shots: { open: picture('red') } };
const other = draft('查看甲单');
const foreign = picture('blue');
const claimed = /已通过|本[轮次](?:运行|执行|回放)配图(?:$|\s|·)/;
const imported = /导入|随稿|文件/;
const misattributed = /已通过|执行成功|运行成功|(?:本轮|本次|上轮|上次|历史|昨日|昨天)(?:运行|执行|回放)(?:截图|配图|成功)/;
const states = (doc: Document) => Array.from(doc.querySelectorAll('[data-cfg-node]'), n => n.getAttribute('data-cfg-status'));
const notice = (doc: Document) => Array.from(doc.querySelectorAll('[data-run-notice], [role="alert"], [data-banner], [aria-live]'))
  .filter(n => !n.closest('[hidden], [aria-hidden="true"]')).map(n => n.textContent).join(' ');
const busy = /SESSION_BUSY|正忙|被占用|已有.{0,8}(?:执行|运行)|(?:运行|执行|请求).{0,6}(?:被拒|未获准|未接纳|冲突)/;

function watchDraft(app: Awaited<ReturnType<typeof contractDom>>) {
  const doc = app.document;
  const leaks = new Set<string>();
  const observer = new app.dom.window.MutationObserver((records: MutationRecord[]) => {
    // 同一轮渲染先套用外部进度、随即撤销时，也要能从旧值发现这次变化。
    if (states(doc).some(s => s !== 'pending') || records.some(r =>
      r.attributeName === 'data-cfg-status' && r.oldValue && r.oldValue !== 'pending')) leaks.add('外部进度');
    if (doc.querySelector('[data-stage] img')?.getAttribute('src') === foreign ||
      records.some(r => r.attributeName === 'src' && r.oldValue === foreign)) leaks.add('外部配图');
    if (doc.querySelector('[data-cfg-node="open"]')?.textContent?.includes('查看甲单')) leaks.add('甲单替换本地稿');
    if (misattributed.test(doc.querySelector('.ui-shell-stage-wrap')?.textContent ?? '')) leaks.add('外部运行证据');
  });
  observer.observe(doc.getElementById('app')!, {
    subtree: true, childList: true, characterData: true, attributeOldValue: true, attributeFilter: ['data-cfg-status', 'src'],
  });
  onTestFinished(() => observer.disconnect());
  return leaks;
}

async function workbench() {
  const app = await contractDom(1);
  onTestFinished(async () => {
    try { await app.close(); } finally { vi.unstubAllGlobals(); vi.restoreAllMocks(); }
  });
  await vi.waitFor(() => expect(app.requests.some(r => r.method === 'listTargets')).toBe(true));
  const card = () => app.document.querySelector<HTMLElement>('[data-cfg-node="open"]');
  const preview = () => app.document.querySelector('[data-stage] img')?.getAttribute('src');
  const caption = () => app.document.querySelector('.ui-shell-stage-wrap')?.textContent ?? '';
  const playbacks = () => app.requests.filter(r => r.method === 'playback');
  let revision = 1;
  async function publish(phase: 'started' | 'pictured' | 'passed' | 'failed') {
    const title = '订单窗口-' + ++revision;
    const done = phase === 'passed' || phase === 'failed';
    app.emit('session-state', {
      sessionId: 'owned-ui-contract', connected: true, connectedPort: 9123, revision,
      mode: done ? 'idle' : 'running', targets: [{ id: 'main', type: 'page', title }],
      script: phase === 'started' ? other : { ...other, shots: { open: foreign } },
      run: { id: 'order-A', kind: 'script', status: done ? phase : 'running',
        steps: phase === 'started' ? { open: 'running' } : { open: 'pass', receipt: !done ? 'running' : phase === 'failed' ? 'fail' : 'pass' },
        ...(phase === 'passed' && { result: { ok: true } }),
        ...(phase === 'failed' && { result: { ok: false, failedStepId: 'receipt', error: '甲单回执超时' } }) },
    });
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.getAttribute('title')).toContain(title));
  }
  async function previousRun() {
    await publish('passed');
    expect(card()?.dataset.cfgStatus).toBe('pass');
    card()!.click();
    expect(preview()).toBe(foreign);
    expect(caption()).toMatch(claimed);
  }
  return { app, card, preview, caption, playbacks, publish, previousRun };
}

it.each([
  { reason: 'SESSION_BUSY', outcome: 'passed' },
  { reason: 'SESSION_BUSY', outcome: 'failed' },
  { reason: 'CDP_NOT_CONNECTED', outcome: 'passed' },
] as const)('乙稿运行被 $reason 拒绝，同编号甲稿的 $outcome 不能写进乙稿', async ({ reason, outcome }) => {
  const { app, card, preview, caption, playbacks, publish, previousRun } = await workbench();
  const competing = reason === 'SESSION_BUSY';
  if (!competing) await previousRun();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  app.setPlaybackHandler(async () => { await held; throw new Error(reason); });
  const denial = competing ? busy : /CDP_NOT_CONNECTED|未连接|连接.{0,5}(?:断开|中断|失效)/;
  try {
    app.import(local);
    await vi.waitFor(() => expect(card()?.textContent).toContain('查看乙单'));
    card()!.click();
    expect(preview()).toBe(local.shots.open);
    expect(caption()).toMatch(imported);
    expect(caption()).not.toMatch(misattributed);
    const leaks = watchDraft(app);
    app.click('run-all');
    await vi.waitFor(() => expect(playbacks()).toHaveLength(1));
    expect(playbacks()[0].args[0].steps).toEqual(local.steps);
    if (competing) {
      await publish('started');
      app.emit('step-progress', { runId: 'order-A', stepId: 'open', status: 'running' });
      app.emit('step-progress', { runId: 'order-A', stepId: 'open', status: 'pass' });
      app.emit('step-progress', { runId: 'order-A', stepId: 'receipt', status: 'running' });
      await publish('pictured');
      expect.soft(card()?.textContent).toContain('查看乙单');
      expect.soft(preview()).not.toBe(foreign);
      expect.soft(caption()).not.toMatch(claimed);
    }
    release();
    await vi.waitFor(() => expect(notice(app.document)).toMatch(denial));
    if (competing) app.emit('step-progress', { runId: 'order-A', stepId: 'receipt', status: outcome === 'passed' ? 'pass' : 'fail' });
    await publish(outcome);
    expect.soft(notice(app.document)).toMatch(denial);
    expect.soft(notice(app.document)).not.toContain('甲单回执超时');
    expect.soft([...leaks]).toEqual([]);
    expect.soft(states(app.document)).toEqual(['pending', 'pending']);
    card()!.click();
    expect.soft(preview()).toBe(local.shots.open);
    expect.soft(caption()).toMatch(imported);
    expect.soft(caption()).not.toMatch(misattributed);
    expect.soft(await app.exported()).toMatchObject(local);
    expect(playbacks()).toHaveLength(1);
  } finally {
    release();
  }
}, 15_000);

it('甲稿改成乙稿再改回甲稿，旧运行终态重发也不能恢复本轮执行证据', async () => {
  const { app, card, preview, caption, playbacks, publish, previousRun } = await workbench();
  await previousRun();
  for (const name of ['查看乙单', '查看甲单']) {
    card()!.click();
    app.click('edit');
    app.set('locator.name', name);
    app.click('save-edit');
    app.click('close-inspector');
    expect((await app.exported()).steps).toEqual(draft(name).steps);
  }
  expect(app.requests.filter(r => r.method === 'captureStepShot').map(r => r.args[0].highlight))
    .toEqual([local.steps[0].locator, other.steps[0].locator]);
  expect(app.requests.filter(r => r.method === 'screenshot' && r.args[0]?.highlight)).toEqual([]);
  const restored = { ...other, shots: { open: picture('red') } };
  async function checkDraft() {
    card()!.click();
    expect.soft(states(app.document)).toEqual(['pending', 'pending']);
    expect.soft(caption()).not.toMatch(claimed);
    expect.soft(caption()).toMatch(/补拍|补图|当前(?:页面|界面|画面|观察)/);
    expect.soft(preview()).toBe(restored.shots.open);
    expect.soft(await app.exported()).toEqual(restored);
  }
  await checkDraft();
  await publish('passed');
  await checkDraft();
  expect(playbacks()).toHaveLength(0);
}, 15_000);

it.each([
  { origin: '首步', start: undefined }, { origin: '第二步', start: 'open' },
])('两个客户端运行相同正文，外部从$origin开始，拒绝本地请求后不能认领外部结果', async ({ start }) => {
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const clicks: string[] = [];
  const unexpected = () => { throw new Error('意外操作'); };
  const capture = async () => Buffer.from(foreign.split(',')[1], 'base64');
  const adapter: BridgeAdapter = {
    connect: async () => {}, disconnect: async () => {},
    listTargets: () => [{ id: 'main', type: 'page', title: '订单' }], selectTarget() {},
    click: async locator => { clicks.push(locator.name!); await held; },
    wait: async () => {}, captureClickScene: capture, screenshot: capture,
    query: unexpected, locateVisual: unexpected,
    playback: (script, onStep, fromStepId) => runCli({ adapter, script, onStep, fromStepId }),
    fill: unexpected, select: unexpected, hover: unexpected, snapshot: unexpected, eval: unexpected,
    startRecording: unexpected, stopRecording: unexpected, startPick: unexpected, cancelPick: unexpected,
  };
  const http = createServer();
  const bridge = attachKernelBridge(http, 9123, adapter);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/kernel-ws`;
  const remote = new WsKernel(url, { createSocket: address => new WebSocket(address) });
  const queued: Array<() => void> = [];
  let socket: WebSocket | undefined;
  let remoteStatus: string | undefined;
  let opening = false;
  let submitted: { id: number; args: [Script, string?] } | undefined;
  let rejected: string | undefined;
  // 只延迟本地运行请求出站。另一客户端的进度、拒绝回执及终态全部由真实桥接服务产生。
  class Delayed extends WebSocket {
    constructor() {
      super(url);
      socket = this;
      const send = this.send.bind(this);
      this.send = (data: unknown) => {
        const request = JSON.parse(String(data));
        if (request.method === 'playback') {
          submitted = request;
          queued.push(() => send(String(data)));
        }
        else send(String(data));
      };
      this.on('message', raw => {
        const msg = JSON.parse(raw.toString());
        if (msg.event === 'session-state') remoteStatus = msg.data.run?.status;
        if (msg.event === 'step-progress' && msg.data.stepId === 'open' && msg.data.status === 'running') opening = true;
        if (submitted && msg.id === submitted.id && !msg.ok) rejected = msg.error;
      });
    }
  }
  onTestFinished(async () => {
    finish();
    socket?.close();
    remote.close();
    await bridge.close();
    await new Promise<void>(resolve => http.close(() => resolve()));
    vi.unstubAllGlobals();
  });
  const app = await contractDom(1, undefined, { socket: Delayed });
  onTestFinished(app.close);
  const script: Script = { ...local, steps: [
    { id: 'pause', type: 'wait', source: 'agent', params: { durationMs: 1 } }, local.steps[0],
  ] };
  await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
  app.import(script);
  const card = () => app.document.querySelector<HTMLElement>('[data-cfg-node="open"]');
  await vi.waitFor(() => expect(card()?.textContent).toContain('查看乙单'));
  card()!.click();
  expect(await app.exported()).toEqual(script);
  const leaks = watchDraft(app);
  app.click('run-all');
  await vi.waitFor(() => expect(queued).toHaveLength(1));
  expect(submitted?.args[0]).toMatchObject({ app: script.app, steps: script.steps });
  expect(submitted?.args[1] ?? undefined).toBeUndefined();
  const running = remote.playback({ ...script, shots: undefined }, start);
  try {
    await vi.waitFor(() => {
      expect(remoteStatus).toBe('running');
      expect(opening).toBe(true);
      expect(clicks).toEqual(['查看乙单']);
    });
    expect.soft([...leaks], '本地请求仍未发往服务端').toEqual([]);
    expect.soft(states(app.document)).toEqual(['pending', 'pending']);
    queued[0]();
    await vi.waitFor(() => expect(rejected).toContain('SESSION_BUSY'));
    expect.soft(notice(app.document)).toMatch(busy);
    expect.soft(states(app.document)).toEqual(['pending', 'pending']);
  } finally {
    finish();
    expect(await running).toEqual({ ok: true });
  }
  await vi.waitFor(() => expect(remoteStatus).toBe('passed'));
  expect(bridge.getState().run?.steps).toEqual(start ? { open: 'pass' } : { pause: 'pass', open: 'pass' });
  expect(bridge.getState().script?.shots?.open).toBe(foreign);
  expect.soft(notice(app.document)).toMatch(busy);
  expect.soft([...leaks], '收到外部终态后').toEqual([]);
  expect.soft(states(app.document)).toEqual(['pending', 'pending']);
  card()!.click();
  expect.soft(app.document.querySelector('[data-stage] img')?.getAttribute('src')).toBe(local.shots.open);
  const caption = app.document.querySelector('.ui-shell-stage-wrap')?.textContent;
  expect.soft(caption).toMatch(imported);
  expect.soft(caption).not.toMatch(misattributed);
  expect.soft(await app.exported()).toEqual(script);
  expect(clicks).toEqual(['查看乙单']);
  expect(queued).toHaveLength(1);
}, 15_000);
