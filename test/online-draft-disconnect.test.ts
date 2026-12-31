import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import type { Script } from '../src/types/step';
import { contractDom, testRoot } from './helpers/independent-ui-contract';

const image = (name: string) => 'data:image/png;base64,' +
  readFileSync(join(testRoot, `test/fixtures/independent-png/${name}.png`)).toString('base64');
const shots = { open: image('red-2x1-stored'), receipt: image('blue-2x1-stored') };
const failureScene = image('red-1x2-stored');
const typed = '  本地待审核  ';
const script = (value = '已受理'): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: '订单' }, shots,
  steps: [
    { id: 'open', type: 'click', source: 'agent', locator: { testId: 'open' } },
    { id: 'receipt', type: 'waitUntil', source: 'agent', params: { timeoutMs: 5000,
      assertion: { kind: 'textContains', locator: { testId: 'result' }, value } } },
  ],
});
const passed = { id: 'order', kind: 'script', status: 'passed', steps: { open: 'pass', receipt: 'pass' }, result: { ok: true } };
const error = '订单 731 回执超时';
const failed = { ...passed, status: 'failed', steps: { open: 'pass', receipt: 'fail' }, error,
  result: { ok: false, failedStepId: 'receipt', error },
  failure: { stepId: 'receipt', pngBase64: failureScene.split(',')[1],
    rect: { x: 0, y: 1, width: 1, height: 1, visible: true, inViewport: true, viewportWidth: 1, viewportHeight: 2 } } };
const unknown = /(?:结果|回执|执行|运行).{0,10}(?:未确认|不确定|未知|无法确认|待核实|待确认|尚未收到)|(?:无法确认|未收到).{0,6}(?:结果|回执)/;
const offline = /未连接|未连上|断开|断线|失联|掉线|连接.{0,5}(?:失败|中断|不可用)|请.{0,6}连接|先连接/;
const state = { sessionId: 'owned-ui-contract', connected: true, connectedPort: 9123, mode: 'idle',
  targets: [{ id: 'nested', type: 'webview', title: '订单核对' }], script: script() };

async function workbench() {
  const operations: string[] = [];
  let revision = 0;
  let wire!: WebSocket;
  class ObservedSocket extends WebSocket {
    constructor(url: string) {
      super(url);
      wire ??= this;
      // 夹具服务也会在启动和开录时发布状态。下一条测试通知接着实际收到的版本编号。
      this.on('message', raw => {
        const frame = JSON.parse(String(raw));
        if (frame.event === 'session-state' && frame.data.sessionId === state.sessionId) {
          revision = Math.max(revision, frame.data.revision);
        }
      });
      const send = this.send.bind(this);
      // 即使服务已收不到消息，也检查网页有没有尝试发送或取消操作。
      this.send = (data: unknown) => {
        const { method } = JSON.parse(String(data));
        if (['playback', 'startRecording', 'stopRecording', 'startPick', 'cancelPick', 'disconnect'].includes(method)) {
          operations.push(method);
        }
        send(String(data));
      };
    }
  }
  const app = await contractDom(1, undefined, { socket: ObservedSocket });
  onTestFinished(async () => {
    try {
      // 运行回包被暂扣时，即使前置断言失败也先让网页收到断线，再释放 DOM。
      if (wire.readyState === WebSocket.OPEN) {
        const closed = once(wire, 'close');
        wire.terminate();
        await closed;
        await setImmediate();
      }
    } finally {
      try { await app.close(); } finally { vi.unstubAllGlobals(); vi.restoreAllMocks(); }
    }
  });
  const doc = app.document;
  const button = (action: string) => doc.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
  const card = (id: string) => doc.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`);
  const connection = () => doc.querySelector<HTMLElement>('[data-conn-status]');
  const notice = () => doc.querySelector('[data-run-notice]')?.textContent ?? '';
  const preview = (condition = '') => doc.querySelector(`[data-stage][data-preview-step="receipt"]${condition} img`)?.getAttribute('src');
  const selected = () => Array.from(doc.querySelectorAll('[data-cfg-node][data-cfg-selected="true"]'), n => n.getAttribute('data-cfg-node'));
  const field = (path: string) => doc.querySelector<HTMLInputElement>(`[data-edit-field="${path}"]`)?.value;
  await vi.waitFor(() => {
    expect(app.requests.some(r => r.method === 'listTargets')).toBe(true);
    expect(connection()?.textContent).toBe('已连接');
  });
  function publish(patch: object) {
    app.emit('session-state', { ...state, ...patch, revision: ++revision });
  }
  async function disconnect(cause: '网页失联' | '软件掉线', patch: object = {}) {
    if (cause === '网页失联') wire.terminate();
    else publish({ ...patch, connected: false, connectedPort: undefined, targets: [] });
    await vi.waitFor(() => expect(connection()?.textContent).toMatch(offline));
  }
  const deliverLate = (frame: object) => wire.emit('message', Buffer.from(JSON.stringify(frame)), false);
  const late = (event: string, data: unknown) => deliverLate({ type: 'event', event, data });
  function selectReceipt() {
    if (!selected().includes('receipt')) card('receipt')!.click();
    expect(selected()).toEqual(['receipt']);
  }
  function edit() {
    selectReceipt();
    app.click('edit');
    app.set('assertion.value', typed);
    app.set('params.timeoutMs', '7234');
  }
  function checkEditor() {
    expect(selected()).toEqual(['receipt']);
    expect(field('assertion.value')).toBe(typed);
    expect(field('params.timeoutMs')).toBe('7234');
  }
  async function save(expectedOperations: string[] = []) {
    app.click('save-edit');
    const exported = await app.exported();
    const revised = script(typed);
    revised.steps[1].params!.timeoutMs = 7234;
    expect(exported).toMatchObject({ schema: revised.schema, app: revised.app, shots: { open: shots.open } });
    expect(exported.steps).toEqual(revised.steps);
    expect(card('receipt')?.dataset.cfgStatus).toBe('pending');
    expect(operations).toEqual(expectedOperations);
  }
  return { app, button, card, connection, notice, preview, selected, selectReceipt, publish, disconnect, late,
    deliverLate, edit, checkEditor, save, operations };
}

it.each(['网页失联', '软件掉线'] as const)('%s保留已通过步骤、对应配图、选中项及未应用的两个输入', async cause => {
  const ui = await workbench();
  ui.publish({ run: passed });
  await vi.waitFor(() => expect(ui.card('receipt')?.dataset.cfgStatus).toBe('pass'));
  ui.edit();
  ui.checkEditor();
  expect(ui.preview()).toBe(shots.receipt);
  expect(ui.button('pick')?.disabled).toBe(false);
  expect(await ui.app.exported()).toEqual(script());
  await ui.disconnect(cause, { run: passed });
  ui.checkEditor();
  expect(ui.preview()).toBe(shots.receipt);
  expect(ui.card('open')?.dataset.cfgStatus).toBe('pass');
  expect(ui.card('receipt')?.dataset.cfgStatus).toBe('pass');
  expect(ui.notice()).not.toMatch(unknown);
  expect(ui.notice()).not.toMatch(/(?:步骤|运行|执行|回放)(?:已|以)?失败/);
  expect(await ui.app.exported()).toEqual(script());
  await ui.save();
});

it.each(['网页失联', '软件掉线'] as const)('空闲时%s不报运行未确认，保留与服务端同编号的本地稿', async cause => {
  const ui = await workbench();
  const remote = { script: { ...script('服务端旧稿'), shots: { open: shots.receipt, receipt: shots.open } } };
  ui.publish(remote);
  await vi.waitFor(() => expect(ui.card('receipt')).toBeTruthy());
  expect(await ui.app.exported()).toEqual(remote.script);
  ui.app.import(script());
  await vi.waitFor(async () => expect(await ui.app.exported()).toEqual(script()));
  ui.edit();
  ui.checkEditor();
  expect(ui.preview()).toBe(shots.receipt);
  await ui.disconnect(cause, remote);
  expect(ui.notice()).not.toMatch(unknown);
  expect(ui.card('receipt')?.dataset.cfgStatus).toBe('pending');
  ui.checkEditor();
  expect(ui.preview()).toBe(shots.receipt);
  expect(await ui.app.exported()).toEqual(script());
  await ui.save();
});

it.each(['网页失联', '软件掉线'] as const)('%s后点击运行只提示连接，仍可继续编辑和导出本地导入稿', async cause => {
  const ui = await workbench();
  await ui.disconnect(cause, { script: undefined });
  ui.app.import(script());
  await vi.waitFor(() => expect(ui.card('receipt')).toBeTruthy());
  ui.edit();
  ui.checkEditor();
  expect(ui.preview()).toBe(shots.receipt);
  for (const action of ['toggle-record', 'pick']) {
    expect(ui.button(action)?.disabled).toBe(true);
    ui.button(action)!.click();
  }
  ui.app.click('run-all');
  await vi.waitFor(() => expect(ui.notice()).toMatch(offline));
  expect(ui.notice()).not.toMatch(unknown);
  ui.checkEditor();
  expect(ui.preview()).toBe(shots.receipt);
  expect(await ui.app.exported()).toEqual(script());
  await ui.save();
});

it.each(['网页失联', '软件掉线'] as const)('已确认失败后%s仍显示原原因与失败现场', async cause => {
  const ui = await workbench();
  ui.publish({ run: failed });
  await vi.waitFor(() => expect(ui.card('receipt')?.dataset.cfgStatus).toBe('fail'));
  ui.selectReceipt();
  const check = () => {
    expect(ui.card('receipt')?.dataset.cfgStatus).toBe('fail');
    expect(ui.notice()).toContain(error);
    expect(ui.notice()).not.toMatch(unknown);
    expect(ui.selected()).toEqual(['receipt']);
    expect(ui.preview('[data-failure-capture="ready"]')).toBe(failureScene);
  };
  await vi.waitFor(check);
  await ui.disconnect(cause, { run: failed });
  check();
  if (cause === '网页失联') {
    ui.late('step-progress', { runId: failed.id, stepId: 'receipt', status: 'pass' });
    ui.late('session-state', { ...state, revision: 99, script: script('迟到稿'), run: { ...passed, id: 'later' } });
    await setImmediate();
    check();
  }
  expect(ui.connection()?.textContent).toMatch(offline);
  expect(await ui.app.exported()).toEqual(script());
  expect(ui.operations).toEqual([]);
});

it.each(['running', 'picking', 'recording'] as const)('旁观 %s 时网页断线，释放本地编辑且不替另一端停止操作', async mode => {
  const ui = await workbench();
  const run = mode === 'running' ? { id: 'order', kind: 'script', status: 'running',
    steps: { open: 'pass', receipt: 'running' } } : undefined;
  ui.publish({});
  await vi.waitFor(() => expect(ui.card('receipt')).toBeTruthy());
  for (const action of ['run-all', 'insert', 'toggle-record']) expect(ui.button(action)?.disabled).toBe(false);
  ui.publish({ mode, run });
  await vi.waitFor(() => {
    expect(ui.button('toggle-record')?.disabled).toBe(true);
    expect(ui.button('run-all')?.disabled).toBe(true);
    if (mode !== 'recording') expect(ui.button('insert')?.disabled).toBe(true);
    if (run) expect(ui.card('receipt')?.dataset.cfgStatus).toBe('running');
  });
  ui.selectReceipt();
  await ui.disconnect('网页失联');
  expect(ui.selected()).toEqual(['receipt']);
  expect(ui.button('insert')?.disabled).toBe(false);
  if (run) {
    expect(ui.notice()).toMatch(unknown);
    expect(ui.card('open')?.dataset.cfgStatus).toBe('pass');
    expect(ui.card('receipt')?.dataset.cfgStatus).not.toMatch(/pass|fail|running/);
  } else expect(ui.notice()).not.toMatch(unknown);
  expect(await ui.app.exported()).toEqual(script());
  ui.edit();
  ui.late('load-script', script('迟到的另一稿'));
  ui.late('pick', { targetId: 'nested', locator: { testId: 'other' } });
  await setImmediate();
  ui.checkEditor();
  expect(await ui.app.exported()).toEqual(script());
  await ui.save();
});

async function dispatchedRun() {
  const ui = await workbench();
  ui.app.import(script());
  await vi.waitFor(() => expect(ui.card('receipt')).toBeTruthy());
  expect(await ui.app.exported()).toEqual(script());
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => release());
  const received: Script[] = [];
  ui.app.setPlaybackHandler(async submitted => {
    received.push(submitted);
    await held;
    return { ok: true };
  });
  ui.app.click('run-all');
  await vi.waitFor(() => expect(received.map(s => s.steps)).toEqual([script().steps]));
  expect(ui.button('insert')?.disabled).toBe(true);
  expect(ui.notice()).not.toMatch(unknown);
  const id = ui.app.requests.find(r => r.method === 'playback')!.id;
  const progress = (stepId: string, status: string, shot?: string) =>
    ui.app.emit('step-progress', { runId: passed.id, stepId, status, shot: shot?.split(',')[1] });
  async function loseReply() {
    await ui.disconnect('网页失联');
    release();
    ui.deliverLate({ id, ok: false, error: '旧调用应答丢失' });
    await setImmediate();
    expect(ui.operations).toEqual(['playback']);
    expect(ui.notice()).not.toContain('旧调用应答丢失');
  }
  return { ...ui, progress, loseReply };
}

it('本端点击运行，服务已收到但网页在回执前失联，只报未确认且不重发', async () => {
  const ui = await dispatchedRun();
  await ui.loseReply();
  expect(ui.notice()).toMatch(unknown);
  expect(ui.notice()).not.toMatch(/(?:运行|执行|回放)(?:已)?(?:失败|成功)/);
  for (const id of ['open', 'receipt']) {
    expect(ui.card(id)?.dataset.cfgStatus).not.toMatch(/pass|fail|running/);
  }
  expect(await ui.app.exported()).toEqual(script());
  expect(ui.operations).toEqual(['playback']);
});

it('本端运行只收到预拍图就失联，导出保留原步骤图，不能把预拍图当成已完成的结果', async () => {
  const ui = await dispatchedRun();
  ui.publish({ mode: 'running', run: { id: passed.id, kind: 'script', status: 'running', steps: {} } });
  ui.progress('open', 'running', image('red-half-alpha-2x1'));
  await vi.waitFor(() => expect(ui.card('open')?.dataset.cfgStatus).toBe('running'));
  await ui.loseReply();
  expect(ui.notice()).toMatch(unknown);
  expect(ui.card('open')?.dataset.cfgStatus).not.toMatch(/pass|fail|running/);
  expect(await ui.app.exported()).toEqual(script());
});

it('首步已确认新图、第二步仅预拍时断线，保留首步新图和第二步原图，提示结果未确认', async () => {
  const ui = await dispatchedRun();
  const run = { id: passed.id, kind: 'script', status: 'running' };
  const confirmed = { ...script(), shots: { ...shots, open: image('red-half-alpha-2x1') } };
  ui.publish({ mode: 'running', run: { ...run, steps: {} } });
  ui.progress('open', 'running');
  ui.progress('open', 'pass');
  // 首步的新图只来自共享稿。第二步的预拍图仅随运行进度到达。
  const title = '首步配图已更新';
  ui.publish({ mode: 'running', script: confirmed, run: { ...run, steps: { open: 'pass' } },
    targets: [{ ...state.targets[0], title }] });
  await vi.waitFor(() => expect(ui.connection()?.title).toContain(title));
  ui.progress('receipt', 'running', image('red-1x2-stored'));
  await vi.waitFor(() => {
    expect(ui.card('open')?.dataset.cfgStatus).toBe('pass');
    expect(ui.card('receipt')?.dataset.cfgStatus).toBe('running');
  });
  await ui.loseReply();
  expect(ui.notice()).toMatch(unknown);
  expect(ui.card('open')?.dataset.cfgStatus).toBe('pass');
  expect(ui.card('receipt')?.dataset.cfgStatus).not.toMatch(/pass|fail|running/);
  ui.selectReceipt();
  expect.soft(ui.preview()).toBe(shots.receipt);
  ui.card('open')!.click();
  const shown = ui.app.document.querySelector('[data-stage][data-preview-step="open"] img');
  expect.soft(shown?.getAttribute('src')).toBe(confirmed.shots.open);
  expect(await ui.app.exported()).toEqual(confirmed);
});

it.each(['成功', '失败'] as const)('本端已收到同轮%s终态，调用应答前失联仍保留结果与该轮证据', async outcome => {
  const ui = await dispatchedRun();
  const success = outcome === '成功';
  const run = success ? passed : failed;
  const current = image('red-half-alpha-2x1');
  // 成功后提供本轮新图。失败时最终稿明确撤掉第二步的旧图，失败现场仅用于预览。
  const final = { ...script(), shots: { open: shots.receipt, ...(success && { receipt: current }) } };
  ui.publish({ mode: 'running', run: { id: run.id, kind: 'script', status: 'running', steps: {} } });
  ui.progress('open', 'running', shots.receipt);
  ui.progress('open', 'pass');
  ui.progress('receipt', 'running', current);
  await vi.waitFor(() => {
    expect(ui.card('open')?.dataset.cfgStatus).toBe('pass');
    expect(ui.card('receipt')?.dataset.cfgStatus).toBe('running');
  });
  ui.progress('receipt', run.steps.receipt);
  const title = '订单核对-' + run.status;
  ui.publish({ script: final, run, targets: [{ ...state.targets[0], title }] });
  await vi.waitFor(() => {
    // 标题只随终态快照更新，避免仅凭 step-progress 就切断连接。
    expect(ui.connection()?.title).toContain(title);
    expect(ui.card('receipt')?.dataset.cfgStatus).toBe(run.steps.receipt);
    if (!success) expect(ui.notice()).toContain(error);
  });
  ui.selectReceipt();
  await ui.loseReply();
  expect.soft(ui.card('open')?.dataset.cfgStatus).toBe('pass');
  expect.soft(ui.card('receipt')?.dataset.cfgStatus).toBe(run.steps.receipt);
  expect.soft(ui.selected()).toEqual(['receipt']);
  expect.soft(ui.notice()).not.toMatch(unknown);
  if (success) {
    expect.soft(ui.notice()).not.toMatch(/执行失败|运行失败|回放失败/);
    expect.soft(ui.preview()).toBe(current);
  } else {
    expect.soft(ui.notice()).toContain(error);
    expect.soft(ui.preview('[data-failure-capture="ready"]')).toBe(failureScene);
    const box = ui.app.document.querySelector<HTMLElement>('[data-stage] [data-highlight-step="receipt"].is-fail');
    expect.soft(box?.style).toMatchObject({ left: '0px', top: '1px', width: '1px', height: '1px' });
  }
  const visuals = ['screenshot', 'captureStepShot', 'locateVisual', 'locateHighlight'];
  expect.soft(ui.app.requests.filter(r => visuals.includes(r.method))).toEqual([]);
  expect(await ui.app.exported()).toEqual(final);
});

it.each(['网页失联', '软件掉线'] as const)('本端录制中%s，退出录制并保留未应用的表单原文与焦点', async cause => {
  const ui = await workbench();
  const { document: doc } = ui.app;
  ui.app.import(script());
  await vi.waitFor(() => expect(ui.card('receipt')).toBeTruthy());
  ui.app.click('toggle-record');
  const record = () => ui.button('toggle-record');
  await vi.waitFor(() => {
    expect(record()?.dataset.recording).toBe('true');
    expect(record()?.disabled).toBe(false);
    expect(doc.querySelector('[data-recording-banner]')).toBeTruthy();
  });
  expect(ui.app.requests.filter(r => r.method === 'startRecording')).toHaveLength(1);
  ui.edit();
  ui.checkEditor();
  const input = doc.querySelector<HTMLInputElement>('[data-edit-field="assertion.value"]')!;
  expect(input.matches(':disabled, [readonly]')).toBe(false);
  input.focus();
  input.setSelectionRange(2, 5);
  expect(doc.activeElement).toBe(input);
  await ui.disconnect(cause, { script: undefined });
  expect(record()?.dataset.recording).toBe('false');
  expect(record()?.disabled).toBe(true);
  expect(doc.querySelector('[data-recording-banner]')).toBeNull();
  for (const area of ['.ui-shell-header', '.ui-shell-stage-wrap']) {
    const text = doc.querySelector(area)!.cloneNode(true) as HTMLElement;
    text.querySelectorAll('button, [hidden], [aria-hidden="true"]').forEach(node => node.remove());
    expect.soft(text.textContent, area).not.toMatch(/录制中(?!断|途)|正在录制|录制进行中|仍在录制|已开始录制|录制期间/);
  }
  expect(doc.body.textContent).toMatch(/录制.{0,30}(?:不完整|未完整|中断|未完成|未取回|尾部)|(?:不完整|未完整|中断|未完成|未取回|尾部).{0,16}录制/);
  expect(ui.notice()).not.toMatch(unknown);
  expect.soft(doc.activeElement === input, '断线时焦点仍在原编辑框').toBe(true);
  expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5]);
  ui.checkEditor();
  expect(ui.preview()).toBe(shots.receipt);
  expect(await ui.app.exported()).toEqual(script());
  await ui.save(['startRecording']);
});
