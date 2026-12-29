import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import * as domFixture from './helpers/independent-dom';
import { recoveryServer } from './helpers/online-recovery-server';

const image = (name: string) => 'data:image/png;base64,' +
  readFileSync(new URL(`./fixtures/independent-png/${name}.png`, import.meta.url)).toString('base64');
const shots = { open: image('red-2x1-stored'), receipt: image('blue-2x1-stored') };
const draft = (value = '待核验', timeoutMs = 5000): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: '订单' }, shots,
  steps: [
    { id: 'open', type: 'click', source: 'agent', locator: { testId: 'open' } },
    { id: 'receipt', type: 'waitUntil', source: 'agent', params: { timeoutMs,
      assertion: { kind: 'textContains', locator: { testId: 'result' }, value } } },
  ],
});
const targets = [{ id: 'orders', type: 'page', title: '受控订单窗口' }];
const original = { sessionId: 'orders-workbench', revision: 20, connected: true, connectedPort: 9137,
  mode: 'idle', targets, script: draft() };
const lostApp = { connected: false, connectedPort: undefined, targets: [] };
const typed = '  核验订单 731  ';
const pending = { id: 'order-731', kind: 'script', status: 'running', steps: { open: 'pass', receipt: 'running' } };
const passed = { ...pending, status: 'passed', steps: { open: 'pass', receipt: 'pass' }, result: { ok: true } };
const error = '订单 731 未产生回执';
const failed = { ...pending, status: 'failed', steps: { open: 'pass', receipt: 'fail' }, error,
  result: { ok: false, failedStepId: 'receipt', error } };
const unknown = /(?:结果|回执|执行|运行).{0,10}(?:未确认|不确定|未知|无法确认|待核实|待确认|尚未收到)|(?:无法确认|未收到).{0,6}(?:结果|回执)/;
const reopen = /(?:重新打开|重新进入|重新选择|重开|再次打开|另行打开|请打开).{0,14}工作台|工作台.{0,14}(?:重新打开|重新进入|重新选择)/;
const mismatch = /(?:稿|脚本).{0,16}(?:差异|不同|不一致|变更|有变化|已变化|不匹配)|(?:不同|不一致|另一份|有差异).{0,10}(?:稿|脚本)/;
const offline = /未连接|断开|失联|掉线|离线|连接.{0,5}(?:失败|中断|不可用)/;

async function boot(mode: 'online' | 'legacy' | 'software-offline' = 'online') {
  const ui = mode === 'software-offline'
    ? await recoveryServer({ ...original, ...lostApp }, { cdpPort: original.connectedPort, connectError: 'ECONNREFUSED' })
    : await recoveryServer(mode === 'legacy' ? { ...original, sessionId: undefined } : original);
  const { doc, click, button, deliveries } = ui;
  const card = (id = 'receipt') => doc.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`);
  const connection = () => doc.querySelector<HTMLElement>('[data-conn-status]')?.textContent;
  const notice = () => doc.querySelector('[data-run-notice]')?.textContent ?? '';
  function messages() {
    const body = doc.body.cloneNode(true) as HTMLElement;
    body.querySelectorAll('script,style,[hidden],[aria-hidden="true"]').forEach(node => node.remove());
    return body.textContent ?? '';
  }
  function checkFailure(cause: '服务' | '软件') {
    // Match an actual message with both a cause and a remedy. A generic banner
    // listing both failures, the page title and nearby buttons cannot suffice.
    const service = /工作台|网页服务|服务端|服务器|WebSocket/i;
    const app = /软件|应用|靶机|调试端口|被测端|CDP/i;
    const failure = /失败|无法|不能|未能|未连|连不上|拒绝|不可用|不可达|断开|中断|掉线|离线|失联|超时|未启动|未运行/;
    const advice = /检查|确认|核实|重试|再试|重开|重启|重新打开|重新启动|启动后|再连接|(?:请|再|点击|可以|尝试|后).{0,8}(?:重连|启动|打开|开启|运行|连接)/;
    const [expected, other] = cause === '服务' ? [service, app] : [app, service];
    const current = Array.from(doc.querySelectorAll<HTMLElement>(
      '[data-run-notice], [data-conn-status], [role="alert"], [role="status"], [aria-live], [data-banner], [data-reconnect-notice], [data-connection-notice]',
    )).filter(node => !node.closest('[hidden], [aria-hidden="true"]') && getComputedStyle(node).display !== 'none')
      .map(node => node.textContent?.trim() ?? '').filter(Boolean);
    const parts = current.flatMap(text => text.split(/[，。；！？\n]/))
      .filter(part => !/(?:尚未|没有|未曾)(?:尝试|检测|探测|检查|核实)|无法(?:判断|确认|确定)/.test(part));
    const reasons = parts.filter(part => failure.test(part));
    expect(reasons.some(part => expected.test(part)), current.join(' / ')).toBe(true);
    expect(reasons.some(part => other.test(part)), current.join(' / ')).toBe(false);
    expect(current.some(text => expected.test(text) && advice.test(text)), current.join(' / ')).toBe(true);
    expect(parts.some(part => other.test(part) && advice.test(part)), current.join(' / ')).toBe(false);
  }
  const field = (key: string) => doc.querySelector<HTMLInputElement>(`[data-edit-field="${key}"]`)!;
  const online = () => vi.waitFor(() => expect(connection()).toBe('已连接'));
  const disconnected = () => vi.waitFor(() => expect(connection()).toMatch(offline));
  const byMethod = (method: string) => deliveries.filter(request => request.method === method);
  if (mode === 'software-offline') {
    await vi.waitFor(() => expect(ui.active()).toBe(1));
    await disconnected();
  } else {
    await online();
    await vi.waitFor(() => expect(byMethod('listTargets').length).toBeGreaterThan(0));
    // A legacy service may not support shared drafts. Exercise a local file in that case.
    if (mode === 'legacy') ui.importDraft(draft());
    await vi.waitFor(() => {
      expect(card()).toBeTruthy();
      expect(button('toggle-record')?.disabled).toBe(false);
    });
  }
  await ui.flush();
  const start = deliveries.length;
  const afterBoot = () => deliveries.slice(start);
  const actions = () => afterBoot().filter(request => ![
    'session.state', 'listTargets', 'refreshTargets', 'screenshot', 'locateVisual',
  ].includes(request.method));
  async function loseWeb() {
    ui.clients[0].terminate();
    await disconnected();
    await vi.waitFor(() => expect(ui.active()).toBe(0));
    expect(ui.clients).toHaveLength(1);
  }
  function editFields() {
    if (card()!.dataset.cfgSelected !== 'true') card()!.click();
    click('edit');
    for (const [key, value] of [['assertion.value', typed], ['params.timeoutMs', '7103']]) {
      field(key).value = value;
      field(key).dispatchEvent(new Event('input', { bubbles: true }));
    }
    field('assertion.value').focus();
    checkFields();
  }
  function checkFields(focused = true) {
    expect(Array.from(doc.querySelectorAll('[data-cfg-selected="true"][data-cfg-node]'), node => node.getAttribute('data-cfg-node'))).toEqual(['receipt']);
    expect(field('assertion.value')?.value).toBe(typed);
    expect(field('params.timeoutMs')?.value).toBe('7103');
    if (focused) expect(doc.activeElement).toBe(field('assertion.value'));
  }
  function checkEditor() {
    checkFields();
    expect(doc.querySelector('[data-stage][data-preview-step="receipt"] img')?.getAttribute('src')).toBe(shots.receipt);
  }
  function edit() { editFields(); checkEditor(); }
  async function applyAndRun(connectionNumber: number) {
    checkEditor();
    click('save-edit');
    const revised = draft(typed, 7103);
    expect((await ui.exported()).steps).toEqual(revised.steps);
    expect(byMethod('playback')).toHaveLength(0);
    click('run-all');
    await vi.waitFor(() => {
      expect(byMethod('playback')).toHaveLength(1);
      expect(button('run-all')?.disabled).toBe(false);
    });
    await ui.flush();
    expect(byMethod('playback').map(r => [r.connection, (r.args?.[0] as Script).steps])).toEqual([[connectionNumber, revised.steps]]);
  }
  return { ...ui, card, connection, notice, messages, checkFailure, online, disconnected, byMethod, afterBoot,
    actions, loseWeb, edit, editFields, checkFields, checkEditor, applyAndRun };
}

it('同一工作台恢复时合并重复点击，核对前不接管，核对后可编辑、运行、导入和导出', async () => {
  const ui = await boot();
  ui.edit();
  await ui.loseWeb();
  ui.checkEditor();
  const release = ui.hold('session.state');
  ui.click('reconnect');
  ui.button('reconnect')?.click();
  await vi.waitFor(() => expect(ui.afterBoot().map(r => r.method)).toContain('session.state'));
  ui.button('reconnect')?.click();
  await ui.flush();
  expect(ui.clients).toHaveLength(2);
  expect(ui.afterBoot().map(r => [r.connection, r.method])).toEqual([[2, 'session.state']]);
  expect(ui.connection()).not.toBe('已连接');
  expect(ui.button('toggle-record')?.disabled).toBe(true);
  expect(ui.button('pick')?.disabled).toBe(true);
  ui.checkEditor();
  release();
  await ui.online();
  expect(ui.actions()).toEqual([]);
  expect(ui.messages()).not.toMatch(mismatch);
  expect(await ui.exported()).toEqual(draft());
  ui.late('session-state', { ...original, revision: 90, script: draft('过时订单'), run: failed });
  ui.late('load-script', draft('旧连接迟到的脚本'));
  await setImmediate();
  expect(ui.notice()).not.toContain(error);
  expect(await ui.exported()).toEqual(draft());
  await ui.applyAndRun(2);
  expect(ui.actions().map(r => r.method)).toEqual(['playback']);
  const another = draft('显式导入的第三稿');
  ui.importDraft(another);
  await vi.waitFor(async () => expect(await ui.exported()).toEqual(another));
  expect(ui.clients).toHaveLength(2);
});

it('首帧身份正确但只读查询返回另一工作台，核对中点击运行也不能把稿件交给候选服务', async () => {
  const ui = await boot();
  ui.edit();
  await ui.loseWeb();
  const release = ui.hold('session.state');
  ui.click('reconnect');
  await vi.waitFor(() => expect(ui.afterBoot().map(r => r.method)).toContain('session.state'));
  await ui.flush();
  expect(ui.connection()).not.toBe('已连接');
  expect(ui.button('run-all')).toBeTruthy();
  ui.button('run-all')!.click();
  await ui.flush();
  ui.checkEditor();
  expect(ui.afterBoot().map(r => [r.connection, r.method, r.args ?? []])).toEqual([[2, 'session.state', []]]);
  // The greeting was valid. Change only the authoritative reply to the pending read.
  ui.update({ sessionId: 'new-owner', script: draft('另一工作台'), run: failed });
  release();
  await vi.waitFor(() => {
    expect(ui.messages()).toMatch(reopen);
    expect(ui.active()).toBe(0);
  });
  expect(ui.connection()).toMatch(offline);
  expect(ui.afterBoot().map(r => [r.connection, r.method, r.args ?? []])).toEqual([[2, 'session.state', []]]);
  expect(JSON.stringify(ui.afterBoot())).not.toMatch(/待核验|核验订单|electron-auto-test/);
  expect(ui.notice()).not.toContain(error);
  expect(ui.card()?.dataset.cfgStatus).toBe('pending');
  ui.checkEditor();
  expect(await ui.exported()).toEqual(draft());
});

async function interruptPlayback(lastEvent: 'running' | 'origin' | 'foreign' | 'none' = 'running') {
  const ui = await boot();
  const release = ui.hold('playback');
  ui.click('run-all');
  await vi.waitFor(() => expect(ui.byMethod('playback')).toHaveLength(1));
  expect((ui.byMethod('playback')[0].args?.[0] as Script).steps).toEqual(draft().steps);
  if (lastEvent !== 'none') ui.emit('playback-origin', { runId: pending.id, local: lastEvent !== 'foreign' });
  if (lastEvent === 'running') {
    ui.publish({ mode: 'running', run: pending });
    ui.emit('step-progress', { runId: pending.id, stepId: 'open', status: 'pass' });
    ui.emit('step-progress', { runId: pending.id, stepId: 'receipt', status: 'running' });
    await vi.waitFor(() => expect(ui.card()?.dataset.cfgStatus).toBe('running'));
  }
  await ui.flush();
  await ui.loseWeb();
  release();
  expect(ui.notice()).toMatch(unknown);
  return ui;
}

it.each(['失联期间完成', '恢复后完成', '另一运行完成', '同运行号同配图但核验参数不同'])('%s时按原稿和运行编号核对回执，已派发的业务只执行一次', async when => {
  const ui = await interruptPlayback();
  if (when === '失联期间完成') ui.publish({ mode: 'idle', run: failed });
  if (when === '另一运行完成') ui.publish({ mode: 'idle', run: { ...failed, id: 'order-732' } });
  if (when === '同运行号同配图但核验参数不同') ui.publish({ mode: 'idle', run: failed, script: draft('另一笔订单') });
  ui.click('reconnect');
  await ui.online();
  if (when === '恢复后完成') {
    ui.publish({ mode: 'idle', run: passed });
    await vi.waitFor(() => expect(ui.card()?.dataset.cfgStatus).toBe('pass'));
    expect(ui.notice()).not.toMatch(unknown);
  } else if (when === '失联期间完成') {
    await vi.waitFor(() => expect(ui.card()?.dataset.cfgStatus).toBe('fail'));
    expect(ui.notice()).toContain(error);
    expect(ui.notice()).not.toMatch(unknown);
  } else {
    await ui.flush();
    expect(ui.card()?.dataset.cfgStatus).not.toMatch(/pass|fail/);
    expect(ui.messages()).not.toContain(error);
    expect(ui.notice()).not.toContain(error);
    expect(ui.notice()).toMatch(unknown);
    if (when === '同运行号同配图但核验参数不同') expect(ui.messages()).toMatch(mismatch);
  }
  expect(ui.actions().map(r => [r.connection, r.method])).toEqual([[1, 'playback']]);
  expect((await ui.exported()).steps).toEqual(draft().steps);
});

it.each(['origin', 'none', 'foreign', '不同起点'] as const)('本端派发后只收到 %s，尚未收到运行快照时断线，恢复只认已获归属且起点一致的终态', async lastEvent => {
  const ui = await interruptPlayback(lastEvent === '不同起点' ? 'origin' : lastEvent);
  expect(ui.byMethod('playback')[0].args?.[1] ?? null).toBeNull();
  ui.publish({ mode: 'idle', run: lastEvent === '不同起点' ? { ...failed, fromStepId: 'receipt' } : failed });
  ui.click('reconnect');
  await ui.online();
  await ui.flush();
  if (lastEvent === 'origin') {
    expect(ui.card()?.dataset.cfgStatus).toBe('fail');
    expect(ui.notice()).toContain(error);
    expect(ui.notice()).not.toMatch(unknown);
  } else {
    expect(ui.card()?.dataset.cfgStatus).not.toMatch(/pass|fail/);
    expect(ui.messages()).not.toContain(error);
    expect(ui.notice()).toMatch(unknown);
  }
  expect(ui.actions().map(r => [r.connection, r.method])).toEqual([[1, 'playback']]);
  expect((await ui.exported()).steps).toEqual(draft().steps);
});

it.each(['本端', '旁观端'])('%s恢复同次失败时保留离线输入，只展示本轮失败截图及坐标，导出不混入现场', async origin => {
  const ui = origin === '本端' ? await interruptPlayback() : await boot();
  if (origin === '旁观端') {
    ui.emit('playback-origin', { runId: pending.id, local: false });
    ui.publish({ mode: 'running', run: pending });
    await vi.waitFor(() => expect(ui.card()?.dataset.cfgStatus).toBe('running'));
    await ui.loseWeb();
    expect(ui.notice()).toMatch(unknown);
  }
  ui.editFields();
  const scene = image('red-1x2-stored');
  const failure = { stepId: 'receipt', target: 'orders', error, pngBase64: scene.split(',')[1],
    rect: { x: 0, y: 1, width: 1, height: 1, viewportWidth: 1, viewportHeight: 2, visible: true, inViewport: true } };
  const final = { ...draft(), shots: { open: shots.open } };
  ui.publish({ mode: 'idle', script: final, run: { ...failed, failure } });
  // Unlike a programmatic click, tabbing to the button has already moved focus.
  ui.button('reconnect')!.focus();
  expect(ui.doc.activeElement).toBe(ui.button('reconnect'));
  ui.click('reconnect');
  await ui.online();
  await vi.waitFor(() => expect(ui.card()?.dataset.cfgStatus).toBe('fail'));
  expect(ui.notice()).toContain(error);
  expect(ui.notice()).not.toMatch(unknown);
  const stage = ui.doc.querySelector('[data-stage][data-failure-capture="ready"][data-preview-step="receipt"]');
  expect.soft(stage?.querySelector('img')?.getAttribute('src')).toBe(scene);
  const box = stage?.querySelector<HTMLElement>('[data-highlight-step="receipt"].is-fail');
  expect.soft(box?.style).toMatchObject({ left: '0px', top: '1px', width: '1px', height: '1px' });
  expect.soft(await ui.exported()).toEqual(final);
  ui.checkFields(false);
  ui.click('save-edit');
  expect((await ui.exported()).steps).toEqual(draft(typed, 7103).steps);
  expect(ui.actions().map(r => [r.connection, r.method])).toEqual(origin === '本端' ? [[1, 'playback']] : []);
});

it.each(['仍在运行', '已结束'])('本端运行断线后填写两个字段，恢复时%s也保留选择、输入和焦点', async phase => {
  const ui = await interruptPlayback();
  ui.editFields();
  if (phase === '已结束') ui.publish({ mode: 'idle', run: passed });
  ui.click('reconnect');
  await ui.online();
  if (phase === '仍在运行') {
    await vi.waitFor(() => expect(ui.card()?.dataset.cfgStatus).toBe('running'));
    // The editor can be locked during execution. Only inspect it until the terminal snapshot.
    ui.checkFields();
    ui.publish({ mode: 'idle', run: passed });
  }
  await vi.waitFor(() => expect(ui.card()?.dataset.cfgStatus).toBe('pass'));
  ui.checkFields();
  expect(ui.notice()).not.toMatch(unknown);
  expect((await ui.exported()).steps).toEqual(draft().steps);
  ui.click('save-edit');
  expect((await ui.exported()).steps).toEqual(draft(typed, 7103).steps);
  expect(ui.actions().map(r => [r.connection, r.method])).toEqual([[1, 'playback']]);
});

it('服务端同编号步骤已换稿，恢复和后续推送均不得覆盖本地稿、配图或在填字段', async () => {
  const ui = await boot();
  ui.edit();
  await ui.loseWeb();
  const remote = { ...draft('另一份稿'), shots: { open: shots.receipt, receipt: shots.open } };
  ui.publish({ script: remote, run: passed });
  ui.click('reconnect');
  await ui.online();
  await vi.waitFor(() => expect(ui.messages()).toMatch(mismatch));
  ui.checkEditor();
  expect(ui.card()?.dataset.cfgStatus).toBe('pending');
  expect(await ui.exported()).toEqual(draft());
  ui.publish({ run: { ...failed, id: 'order-732' } });
  await ui.flush();
  expect(ui.notice()).not.toContain(error);
  expect(ui.card()?.dataset.cfgStatus).toBe('pending');
  expect(await ui.exported()).toEqual(draft());
  expect(ui.actions()).toEqual([]);
  await ui.applyAndRun(2);
});

it('步骤、配图均相同而核验参数不同，保留原稿已确认的通过结论和在填字段', async () => {
  const ui = await boot();
  ui.publish({ run: passed });
  await vi.waitFor(() => expect(ui.card()?.dataset.cfgStatus).toBe('pass'));
  ui.edit();
  await ui.loseWeb();
  ui.publish({ script: draft('核验另一笔订单'), run: { ...failed, id: 'another-order' } });
  ui.click('reconnect');
  await ui.online();
  await vi.waitFor(() => expect(ui.messages()).toMatch(mismatch));
  ui.checkEditor();
  expect(ui.card('open')?.dataset.cfgStatus).toBe('pass');
  expect(ui.card()?.dataset.cfgStatus).toBe('pass');
  expect(ui.notice()).not.toContain(error);
  expect(ui.notice()).not.toMatch(unknown);
  expect(await ui.exported()).toEqual(draft());
  expect(ui.actions()).toEqual([]);
});

it('离线已应用的本地改稿与第二次未应用的输入分开保留，远端同图同编号只改参数也要提示', async () => {
  const ui = await boot();
  ui.edit();
  await ui.loseWeb();
  ui.click('save-edit');
  const saved = await ui.exported();
  expect(saved.steps).toEqual(draft(typed, 7103).steps);
  expect(saved.shots?.open).toBe(shots.open);
  ui.click('close-inspector');
  ui.card('open')!.click();
  ui.card()!.click();
  ui.click('edit');
  const field = () => ui.doc.querySelector<HTMLInputElement>('[data-edit-field="assertion.value"]')!;
  const next = '  本地尚未应用的第二次输入  ';
  expect(field().value).toBe(typed);
  field().value = next;
  field().dispatchEvent(new Event('input', { bubbles: true }));
  field().focus();
  function checkLocal() {
    expect(ui.card()?.dataset.cfgSelected).toBe('true');
    expect(ui.card()?.dataset.cfgStatus).toBe('pending');
    expect(field()?.value).toBe(next);
    expect(ui.doc.activeElement).toBe(field());
    expect(ui.doc.querySelector<HTMLInputElement>('[data-edit-field="params.timeoutMs"]')?.value).toBe('7103');
  }
  checkLocal();
  ui.publish({ script: { ...saved, steps: draft('核验另一笔订单', 7103).steps }, run: passed });
  ui.click('reconnect');
  await ui.online();
  await vi.waitFor(() => expect(ui.messages()).toMatch(mismatch));
  checkLocal();
  expect(await ui.exported()).toEqual(saved);
  ui.click('save-edit');
  expect((await ui.exported()).steps).toEqual(draft(next, 7103).steps);
  expect(ui.actions()).toEqual([]);
});

it.each([
  ['同稿同图同端口同修订仅会话编号变化', {}],
  ['服务已换主', { sessionId: 'orders-replacement' }],
  ['候选服务无编号', { sessionId: undefined }],
  ['原工作台无编号', { sessionId: 'orders-replacement' }],
  ['软件已换端口', { connectedPort: 9222 }],
  ['修订倒退', { revision: 1 }],
] as const)('%s时拒绝恢复，提醒打开正确工作台，候选只收身份读取且已释放', async (scenario, changed) => {
  const ui = await boot(scenario === '原工作台无编号' ? 'legacy' : 'online');
  ui.edit();
  await ui.loseWeb();
  if (scenario === '同稿同图同端口同修订仅会话编号变化') ui.replaceSessionId('orders-different-id');
  else ui.publish({ ...changed, script: draft('冒名服务的稿件'), run: passed });
  if (scenario !== '原工作台无编号' || !ui.messages().match(reopen)) ui.click('reconnect');
  await vi.waitFor(() => {
    expect(ui.messages()).toMatch(reopen);
    expect(ui.active()).toBe(0);
  });
  if (scenario === '同稿同图同端口同修订仅会话编号变化') expect(ui.clients).toHaveLength(2);
  expect(ui.connection()).toMatch(offline);
  ui.checkEditor();
  expect(ui.card()?.dataset.cfgStatus).toBe('pending');
  expect(await ui.exported()).toEqual(draft());
  for (const name of ['run-all', 'toggle-record', 'pick']) ui.button(name)?.click();
  await setImmediate();
  expect(ui.clients.length).toBeLessThanOrEqual(2);
  for (const request of ui.afterBoot()) {
    expect(request.method).toBe('session.state');
    expect(request.args ?? []).toEqual([]);
    expect(JSON.stringify(request)).not.toMatch(/待核验|核验订单|electron-auto-test/);
  }
  expect(ui.active()).toBe(0);
  expect(await ui.exported()).toEqual(draft());
});

it('工作台连接失败时提示检查服务，保留字段，再次点击可恢复', async () => {
  const ui = await boot();
  ui.edit();
  await ui.loseWeb();
  ui.refuseNextConnection();
  ui.click('reconnect');
  await vi.waitFor(() => {
    expect(ui.clients).toHaveLength(2);
    expect(ui.active()).toBe(0);
    ui.checkFailure('服务');
    expect(ui.button('reconnect')?.disabled).toBe(false);
  });
  ui.checkEditor();
  expect(await ui.exported()).toEqual(draft());
  ui.click('reconnect');
  await ui.online();
  ui.checkEditor();
  expect(ui.clients).toHaveLength(3);
  expect(ui.actions()).toEqual([]);
});

it('只有被测软件掉线时复用服务，失败说明软件问题，再次点击只连一次原端口', async () => {
  const ui = await boot();
  ui.edit();
  ui.publish(lostApp);
  await ui.disconnected();
  await ui.flush();
  expect(ui.actions()).toEqual([]);
  ui.failConnect('ECONNREFUSED');
  ui.click('reconnect');
  await vi.waitFor(() => {
    expect(ui.actions()).toHaveLength(1);
    ui.checkFailure('软件');
    expect(ui.button('reconnect')?.disabled).toBe(false);
  });
  expect(ui.connection()).toMatch(offline);
  ui.checkEditor();
  ui.failConnect();
  const release = ui.hold('connect');
  ui.click('reconnect');
  await vi.waitFor(() => expect(ui.actions()).toHaveLength(2));
  ui.button('reconnect')?.click();
  await ui.flush();
  expect(ui.connection()).not.toBe('已连接');
  release();
  await ui.online();
  expect(ui.clients).toHaveLength(1);
  expect(ui.actions().map(r => [r.connection, r.method])).toEqual([[1, 'connect'], [1, 'connect']]);
  for (const call of ui.actions()) {
    expect(call.args?.[0]).toMatchObject({ port: original.connectedPort });
    expect(call.args?.[0]).not.toHaveProperty('appPath');
  }
  expect(await ui.exported()).toEqual(draft());
  await ui.applyAndRun(1);
});

it.each(['软件恢复中', '已提示稿件冲突'])('%s时另一端连续推送加载和会话状态，不能替换本地工作稿', async phase => {
  const ui = await boot();
  ui.edit();
  ui.publish(lostApp);
  await ui.disconnected();
  const release = ui.hold('connect');
  ui.click('reconnect');
  await vi.waitFor(() => expect(ui.actions().map(r => r.method)).toEqual(['connect']));
  if (phase === '已提示稿件冲突') {
    ui.update({ script: draft('恢复时另一稿') });
    release();
    await ui.online();
    await vi.waitFor(() => expect(ui.messages()).toMatch(mismatch));
    ui.checkEditor();
  }
  const foreign = draft('另一端刚加载的第三稿');
  ui.emit('load-script', foreign);
  ui.publish({ script: foreign });
  await ui.flush();
  ui.checkEditor();
  expect(await ui.exported()).toEqual(draft());
  if (phase === '软件恢复中') {
    release();
    await ui.online();
  }
  await vi.waitFor(() => expect(ui.messages()).toMatch(mismatch));
  ui.checkEditor();
  expect(await ui.exported()).toEqual(draft());
  expect(ui.actions().map(r => [r.connection, r.method])).toEqual([[1, 'connect']]);
});

it('首次打开能联系工作台但被测软件离线，提示处理软件，保留本地编辑并禁止业务派发', async () => {
  const ui = await boot('software-offline');
  await vi.waitFor(() => ui.checkFailure('软件'));
  expect(ui.active()).toBe(1);
  expect(ui.connection()).toMatch(offline);
  ui.importDraft(draft('本地离线稿'));
  await vi.waitFor(async () => expect(await ui.exported()).toEqual(draft('本地离线稿')));
  ui.edit();
  expect(ui.button('toggle-record')?.disabled).toBe(true);
  expect(ui.button('pick')?.disabled).toBe(true);
  for (const name of ['run-all', 'toggle-record', 'pick']) ui.button(name)!.click();
  await ui.flush();
  ui.checkEditor();
  ui.click('save-edit');
  expect((await ui.exported()).steps).toEqual(draft(typed, 7103).steps);
  expect(ui.deliveries.filter(r => ['playback', 'startRecording', 'startPick'].includes(r.method))).toEqual([]);
});

it.each(['工作台连接仍在', '网页断线后重连'])('首次指定端口的软件离线，%s时另一端已连接不同端口，不能把本地稿交给它', async path => {
  const ui = await boot('software-offline');
  await vi.waitFor(() => ui.checkFailure('软件'));
  expect(new URL(ui.doc.URL).searchParams.get('cdp')).toBe(String(original.connectedPort));
  const local = draft('仅供原软件核实的订单 897');
  ui.importDraft(local);
  await vi.waitFor(async () => expect(await ui.exported()).toEqual(local));
  ui.edit();
  const start = ui.deliveries.length;
  if (path === '网页断线后重连') await ui.loseWeb();
  // Same workbench, target identifiers and titles. Only the software port differs.
  const foreign = { connected: true, connectedPort: 9358, targets };
  ui.publish(foreign);
  if (path === '网页断线后重连') {
    ui.click('reconnect');
    await vi.waitFor(() => expect(ui.clients).toHaveLength(2));
  }
  await vi.waitFor(() => expect(ui.connection() === '已连接' || reopen.test(ui.messages())).toBe(true));
  expect.soft(ui.connection()).toMatch(offline);
  expect.soft(ui.messages()).toMatch(reopen);
  ui.publish(foreign);
  await ui.flush();
  expect.soft(ui.connection()).toMatch(offline);
  expect.soft(ui.button('toggle-record')?.disabled).toBe(true);
  expect.soft(ui.button('pick')?.disabled).toBe(true);
  ui.button('run-all')!.click();
  await ui.flush();
  // Let even an incorrectly dispatched operation finish against the fixture
  // before disposing the page and restoring the test globals.
  if (ui.byMethod('playback').length) {
    await vi.waitFor(() => expect(ui.button('run-all')?.disabled).toBe(false));
    await ui.flush();
  }
  const received = ui.deliveries.slice(start);
  expect.soft(received.filter(r => r.method !== 'session.state')).toEqual([]);
  expect.soft(JSON.stringify(received)).not.toMatch(/订单 897|核验订单|electron-auto-test/);
  ui.checkEditor();
  expect(await ui.exported()).toEqual(local);
  ui.click('save-edit');
  expect((await ui.exported()).steps).toEqual(draft(typed, 7103).steps);
});

type PortPage = Awaited<ReturnType<typeof recoveryServer>>;

async function runOnce(ui: PortPage, script: Script) {
  const submissions = () => ui.deliveries.filter(r => r.method === 'playback');
  expect(submissions()).toHaveLength(0);
  ui.click('run-all');
  await vi.waitFor(() => {
    expect(submissions()).toHaveLength(1);
    expect(ui.button('run-all')?.disabled).toBe(false);
  });
  await ui.flush();
  expect(submissions().map(r => (r.args?.[0] as Script).steps)).toEqual([script.steps]);
}

async function expectPortBlocked(ui: PortPage, start: number, local: Script) {
  const current = () => ui.deliveries.slice(start);
  expect.soft(ui.doc.querySelector('[data-conn-status]')?.textContent).toMatch(offline);
  expect.soft(ui.button('toggle-record')?.disabled).toBe(true);
  ui.button('run-all')!.click();
  await ui.flush();
  if (current().some(r => r.method === 'playback')) {
    await vi.waitFor(() => expect(ui.button('run-all')?.disabled).toBe(false));
    await ui.flush();
  }
  expect.soft(current().filter(r => !['session.state', 'listTargets', 'refreshTargets'].includes(r.method))).toEqual([]);
  expect.soft(JSON.stringify(current())).not.toMatch(/electron-auto-test|待核验|仅供端口/);
  expect((await ui.exported()).steps).toEqual(local.steps);
}

it('端口绑定：首次问候已是另一软件，指定端口连接失败不得回退到另一软件', async () => {
  const ui = await recoveryServer({ ...original, connectedPort: 9358 },
    { cdpPort: original.connectedPort, connectError: 'ECONNREFUSED' });
  expect(new URL(ui.doc.URL).searchParams.get('cdp')).toBe(String(original.connectedPort));
  await vi.waitFor(() => expect([1, 3]).toContain(ui.clients[0]?.readyState));
  await ui.flush();
  await ui.flush();
  const attempts = ui.deliveries.filter(r => r.method === 'connect');
  expect(attempts.length).toBeLessThanOrEqual(1);
  for (const call of attempts) expect(call.args?.[0]).toMatchObject({ port: original.connectedPort });
  expect.soft(ui.doc.querySelector('[data-conn-status]')?.textContent).toMatch(offline);
  const start = ui.deliveries.length;
  const local = draft('仅供端口 9137 使用');
  ui.importDraft(local);
  await vi.waitFor(async () => expect(await ui.exported()).toEqual(local));
  ui.publish({ connected: true, connectedPort: 9358 });
  await ui.flush();
  await expectPortBlocked(ui, start, local);
});

it('端口绑定：指定软件可运行一次，另一端直接切换软件后本页不得再次派发', async () => {
  const ui = await boot();
  expect(new URL(ui.doc.URL).searchParams.get('cdp')).toBe(String(original.connectedPort));
  expect(await ui.exported()).toEqual(draft());
  await runOnce(ui, draft());
  const start = ui.deliveries.length;
  ui.publish({ connected: true, connectedPort: 9358 });
  await ui.flush();
  await expectPortBlocked(ui, start, draft());
  expect(ui.byMethod('playback')).toHaveLength(1);
});

it('端口绑定：未指定端口的首次接入沿用服务实际连接的软件，可运行一次', async () => {
  // The existing fixture builds a URL with cdp. Remove only this query parameter
  // before the real page boots, keeping its socket, location and RPC code intact.
  const create = domFixture.independentDom;
  vi.spyOn(domFixture, 'independentDom').mockImplementationOnce((html, url) => {
    const address = new URL(url!);
    address.searchParams.delete('cdp');
    return create(html, address.href);
  });
  const actual = 9358;
  const ui = await recoveryServer({ ...original, connectedPort: actual });
  expect(new URL(ui.doc.URL).searchParams.has('cdp')).toBe(false);
  await vi.waitFor(() => {
    expect(ui.doc.querySelector('[data-conn-status]')?.textContent).toBe('已连接');
    expect(ui.button('run-all')?.disabled).toBe(false);
    expect(ui.doc.querySelector('[data-cfg-node="receipt"]')).toBeTruthy();
  });
  await ui.flush();
  for (const call of ui.deliveries.filter(r => r.method === 'connect')) {
    expect((call.args?.[0] as { port?: number } | undefined)?.port ?? actual).toBe(actual);
  }
  await runOnce(ui, draft());
});

it.each(['picking', 'recording'])('失联前的 %s 不自动恢复或取消，用户可显式重新开始', async mode => {
  const ui = await boot();
  const picking = mode === 'picking';
  const action = picking ? 'pick' : 'toggle-record';
  const method = picking ? 'startPick' : 'startRecording';
  if (picking) ui.edit();
  ui.click(action);
  await vi.waitFor(() => expect(ui.actions().map(r => r.method)).toEqual([method]));
  await ui.flush();
  await ui.loseWeb();
  ui.publish({ mode: 'idle' });
  ui.click('reconnect');
  await ui.online();
  await ui.flush();
  expect(ui.actions().map(r => r.method)).toEqual([method]);
  ui.click(action);
  await vi.waitFor(() => expect(ui.actions().map(r => [r.connection, r.method])).toEqual([[1, method], [2, method]]));
});

it.each(['正在运行', '已经通过'])('已核实上轮失败后断线，重连时同稿另一轮%s，最终只展示和导出新一轮的成功配图', async phase => {
  const ui = await boot();
  const scene = image('red-1x2-stored');
  const fresh = image('red-half-alpha-2x1');
  const failure = { stepId: 'receipt', target: 'orders', error, pngBase64: scene.split(',')[1],
    rect: { x: 0, y: 1, width: 1, height: 1, viewportWidth: 1, viewportHeight: 2, visible: true, inViewport: true } };
  const withoutReceipt = { ...draft(), shots: { open: shots.open } };
  const withReceipt = { ...draft(), shots: { open: shots.open, receipt: fresh } };
  const stage = () => ui.doc.querySelector('[data-stage][data-preview-step="receipt"]');
  const preview = () => stage()?.querySelector('img')?.getAttribute('src');
  ui.emit('playback-origin', { runId: pending.id, local: false });
  ui.publish({ mode: 'running', run: pending });
  await vi.waitFor(() => expect(ui.card()?.dataset.cfgStatus).toBe('running'));
  ui.publish({ mode: 'idle', script: withoutReceipt, run: { ...failed, failure } });
  await vi.waitFor(() => expect(ui.card()?.dataset.cfgStatus).toBe('fail'));
  if (ui.card()!.dataset.cfgSelected !== 'true') ui.card()!.click();
  await vi.waitFor(() => {
    expect(ui.notice()).toContain(error);
    expect(stage()?.getAttribute('data-failure-capture')).toBe('ready');
    expect(preview()).toBe(scene);
  });
  expect(await ui.exported()).toEqual(withoutReceipt);
  await ui.loseWeb();
  ui.card()!.click();
  ui.editFields();
  const id = 'order-732';
  const nextResult = { mode: 'idle', script: withReceipt, run: { ...passed, id } };
  ui.publish(phase === '正在运行' ? { mode: 'running', script: withoutReceipt, run: { ...pending, id } } : nextResult);
  ui.click('reconnect');
  await ui.online();
  if (phase === '正在运行') {
    await vi.waitFor(() => expect(ui.card()?.dataset.cfgStatus).toBe('running'));
    ui.checkFields();
    ui.publish(nextResult);
  }
  await vi.waitFor(() => expect(ui.card()?.dataset.cfgStatus).toBe('pass'));
  await ui.flush();
  expect.soft(ui.notice()).not.toContain(error);
  expect.soft(ui.notice()).not.toMatch(unknown);
  expect.soft(stage()?.getAttribute('data-failure-capture')).not.toBe('ready');
  expect.soft(stage()?.querySelector('[data-highlight-step="receipt"].is-fail')).toBeNull();
  expect.soft(preview()).toBe(fresh);
  expect.soft(await ui.exported()).toEqual(withReceipt);
  ui.checkFields();
  expect(ui.actions()).toEqual([]);
});
