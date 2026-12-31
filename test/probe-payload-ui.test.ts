import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import type { SharedRun } from '../src/session/shared-state';
import type { Script } from '../src/types/step';
import { recoveryServer } from './helpers/online-recovery-server';

const image = (color: string) => 'data:image/png;base64,' +
  readFileSync(new URL('./fixtures/independent-png/' + color + '-2x1-stored.png', import.meta.url)).toString('base64');
const shots = { open: image('red'), receipt: image('blue') };
const draft = (value = '待核验'): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: '回单' }, shots,
  steps: [
    { id: 'open', type: 'click', source: 'agent', locator: { testId: 'open' } },
    { id: 'receipt', type: 'waitUntil', source: 'agent', params: { assertion: { kind: 'textContains', value } } },
  ],
});
const main = { id: 'main', type: 'page', title: '订单' };
const detail = { id: 'detail', type: 'webview', title: '回单 731' };
const initial = { sessionId: 'orders', connectedPort: 9123, connected: true, targets: [main] };
const typed = '  尚未保存的回单 731  ';
const reason = '试查 731 无记录';
// This single-step probe happens to have the same ID as the edited step.
const running: SharedRun = { id: 'probe-731', kind: 'probe', status: 'running', steps: { receipt: 'running' } };
const failed: SharedRun = { ...running, status: 'failed', steps: { receipt: 'fail' }, error: reason,
  result: { ok: false, failedStepId: 'receipt', error: reason },
  failure: { stepId: 'receipt', target: 'detail', pngBase64: shots.open.split(',')[1] } };
const delta = (revision: number, run: SharedRun) => ({
  ...initial, revision, scriptUnchanged: true, targets: [main, detail], run,
  mode: run.status === 'running' ? 'running' : 'idle',
});

async function editing() {
  const initialRevision = 10;
  const ui = await recoveryServer({ ...initial, revision: initialRevision, mode: 'idle', script: draft() });
  const { doc } = ui;
  const card = () => doc.querySelector<HTMLElement>('[data-cfg-node="receipt"]')!;
  const field = () => doc.querySelector<HTMLInputElement>('[data-edit-field="assertion.value"]');
  const notice = () => doc.querySelector('[data-run-notice]')?.textContent ?? '';
  const details = () => doc.querySelector('[data-target-select] option[value="detail"]')?.textContent;
  await vi.waitFor(() => {
    expect(card()).toBeTruthy();
    expect(ui.button('run-all')?.disabled).toBe(false);
    expect(ui.deliveries.some(request => request.method === 'listTargets')).toBe(true);
  });
  await ui.flush();
  // Each successful connect publishes a new full snapshot before the probe.
  const connectedRevision = initialRevision + ui.deliveries.filter(request => request.method === 'connect').length;
  const startRevision = connectedRevision + 1;
  card().click();
  ui.click('edit');
  const input = field()!;
  input.value = typed;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
  function checkEditor() {
    expect.soft(field() === input, '保留用户正在输入的控件').toBe(true);
    expect.soft(doc.activeElement === input).toBe(true);
    expect.soft(field()?.value).toBe(typed);
    expect.soft(card()?.dataset.cfgStatus).toBe('pending');
    expect.soft(doc.querySelector('[data-stage][data-preview-step="receipt"] img')?.getAttribute('src')).toBe(shots.receipt);
  }
  checkEditor();
  return { ...ui, checkEditor, card, details, notice, startRevision };
}

it('试跑中更新目标和忙闲，失败可见且不把进度或现场套到同名步骤，仍可保存原输入', async () => {
  const ui = await editing();
  ui.emit('session-state', delta(ui.startRevision, running));
  ui.emit('step-progress', { runId: running.id, stepId: 'receipt', status: 'running', shot: shots.open.split(',')[1] });
  await ui.flush();
  expect.soft(ui.details()).toContain(detail.title);
  expect.soft(ui.button('run-all')?.disabled).toBe(true);
  expect.soft(ui.button('toggle-record')?.disabled).toBe(true);
  ui.checkEditor();
  ui.emit('step-progress', { runId: running.id, stepId: 'receipt', status: 'fail' });
  ui.emit('session-state', delta(ui.startRevision + 1, failed));
  await ui.flush();
  expect.soft(ui.notice()).toContain(reason);
  expect.soft(ui.button('run-all')?.disabled).toBe(false);
  expect.soft(ui.button('toggle-record')?.disabled).toBe(false);
  ui.checkEditor();
  expect(await ui.exported()).toEqual(draft());
  ui.click('save-edit');
  const saved = await ui.exported();
  expect(saved.steps).toEqual(draft(typed).steps);
  expect(saved.shots?.open).toBe(shots.open);
  expect(ui.deliveries.filter(request => request.method === 'playback')).toEqual([]);
}, 15_000);

it('网页已保存到本地稿的改动在试跑前后保持，与工作台服务上的原稿分开', async () => {
  const ui = await editing();
  ui.click('save-edit');
  const local = await ui.exported();
  expect(local.steps).toEqual(draft(typed).steps);
  expect(local.shots?.open).toBe(shots.open);
  ui.emit('session-state', delta(ui.startRevision, running));
  await ui.flush();
  expect(ui.button('run-all')?.disabled).toBe(true);
  ui.emit('session-state', delta(ui.startRevision + 1, failed));
  await ui.flush();
  expect(ui.notice()).toContain(reason);
  expect(await ui.exported()).toEqual(local);
  expect(ui.deliveries.filter(request => request.method === 'playback')).toEqual([]);
}, 15_000);

it.each(['较旧版本', '另一工作台'])('%s的试跑不能把目标、失败或忙碌状态绑定到原稿', async source => {
  const ui = await editing();
  const other = (run: SharedRun, revision: number) => source === '较旧版本'
    ? delta(revision - 10, run) : { ...delta(revision, run), sessionId: 'other-workbench' };
  ui.emit('session-state', other(running, ui.startRevision));
  await ui.flush();
  expect.soft(ui.details()).toBeUndefined();
  expect.soft(ui.button('run-all')?.disabled).toBe(false);
  ui.emit('session-state', other(failed, ui.startRevision + 1));
  await ui.flush();
  expect.soft(ui.notice()).not.toContain(reason);
  expect.soft(ui.details()).toBeUndefined();
  ui.checkEditor();
  expect(await ui.exported()).toEqual(draft());
  expect(ui.deliveries.filter(request => request.method === 'playback')).toEqual([]);
}, 15_000);

it.each([
  { issue: '同版冲突', missing: [] as string[] },
  { issue: '缺少运行标识', missing: ['id'] },
  { issue: '缺少运行状态', missing: ['status'] },
  { issue: '同时缺少运行标识和状态', missing: ['id', 'status'] },
])('$issue 的试跑增量不能改变忙闲、目标或草稿，也不占用下一合法版本', async ({ missing }) => {
  const ui = await editing();
  function invalid(revision: number, run: SharedRun) {
    if (!missing.length) return delta(revision - 1, run);
    const fields = Object.entries(run).filter(([key]) => !missing.includes(key));
    return { ...delta(revision, run), run: Object.fromEntries(fields) };
  }
  function checkBusy(busy: boolean) {
    expect.soft(ui.button('run-all')?.disabled).toBe(busy);
    expect.soft(ui.button('toggle-record')?.disabled).toBe(busy);
    ui.checkEditor();
  }
  ui.emit('session-state', invalid(ui.startRevision, running));
  await ui.flush();
  expect.soft(ui.details()).toBeUndefined();
  checkBusy(false);

  ui.emit('session-state', delta(ui.startRevision, running));
  await ui.flush();
  expect.soft(ui.details()).toContain(detail.title);
  checkBusy(true);

  ui.emit('session-state', {
    ...invalid(ui.startRevision + 1, failed), targets: [main, { ...detail, title: '错误的目标名称' }],
  });
  await ui.flush();
  expect.soft(ui.notice()).not.toContain(reason);
  expect.soft(ui.details()).toContain(detail.title);
  checkBusy(true);

  ui.emit('session-state', delta(ui.startRevision + 1, failed));
  await ui.flush();
  expect.soft(ui.notice()).toContain(reason);
  expect.soft(ui.details()).toContain(detail.title);
  checkBusy(false);
  expect(await ui.exported()).toEqual(draft());
  expect(ui.deliveries.filter(request => request.method === 'playback')).toEqual([]);
}, 15_000);

it('试跑结束后接受同会话后续完整稿和整稿结果', async () => {
  const ui = await editing();
  ui.emit('session-state', delta(ui.startRevision, running));
  ui.emit('session-state', delta(ui.startRevision + 1, failed));
  await ui.flush();
  const next = draft('新回单已核验');
  ui.publish({ revision: ui.startRevision + 2, script: next });
  await ui.flush();
  expect(await ui.exported()).toEqual(next);
  ui.emit('session-state', delta(ui.startRevision + 1, failed));
  await ui.flush();
  expect(ui.notice()).not.toContain(reason);
  expect(ui.details()).toBeUndefined();
  expect(await ui.exported()).toEqual(next);
  const run: SharedRun = { id: 'full', kind: 'script', status: 'running', steps: { open: 'pass', receipt: 'running' } };
  ui.publish({ mode: 'running', run });
  await ui.flush();
  expect(ui.card().dataset.cfgStatus).toBe('running');
  expect(ui.button('run-all')?.disabled).toBe(true);
  const finished = { ...next, shots: { open: shots.receipt, receipt: shots.open } };
  ui.publish({ mode: 'idle', script: finished,
    run: { ...run, status: 'passed', steps: { open: 'pass', receipt: 'pass' }, result: { ok: true } } });
  await ui.flush();
  expect(ui.card().dataset.cfgStatus).toBe('pass');
  expect(ui.button('run-all')?.disabled).toBe(false);
  expect(ui.notice()).not.toContain(reason);
  expect(await ui.exported()).toEqual(finished);
  expect(ui.deliveries.filter(request => request.method === 'playback')).toEqual([]);
}, 15_000);
