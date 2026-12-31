import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import type { TargetInfo } from '../src/cdp/targets';
import type { Script } from '../src/types/step';
import { exposeIndependentDom, independentDom } from './helpers/independent-dom';
import { recoveryServer } from './helpers/online-recovery-server';

const open = 'data:image/png;base64,' +
  readFileSync(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url)).toString('base64');
const script: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: '订单' }, shots: { open },
  steps: [{ id: 'open', type: 'waitUntil', source: 'agent', target: 'main',
    params: { assertion: { kind: 'textContains', locator: { css: '#original', testId: 'previous-control' }, value: '已提交' } } }],
};
const picked = { targetId: 'detail', locator: { css: '#receipt-731', name: '回单状态' } };
const typed = '  回单已核对  ';

function visible(element: Element) {
  if (element.closest('[hidden], [aria-hidden="true"], style, script, select, textarea')) return false;
  for (let current: Element | null = element; current; current = current.parentElement) {
    const style = getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  }
  return true;
}

function notices(doc: Document) {
  const selector = '[role="alert"], [role="status"], [aria-live], [data-banner], [data-run-notice], [data-save-notice], [data-pick-mode]';
  return Array.from(doc.querySelectorAll(selector), notice => {
    const walker = doc.createTreeWalker(notice, doc.defaultView!.NodeFilter.SHOW_TEXT);
    let text = '';
    while (walker.nextNode()) {
      const parent = walker.currentNode.parentElement;
      if (parent && visible(parent)) text += walker.currentNode.textContent;
    }
    return text;
  });
}

async function editing() {
  const ui = await recoveryServer({ sessionId: 'orders', revision: 1, mode: 'idle', connected: true,
    connectedPort: 9123, script, targets: [
      { id: 'main', type: 'page', title: '订单' }, { id: 'detail', type: 'webview', title: '回单' },
    ] });
  const { doc, click, button, flush } = ui;
  const calls = (method: string) => ui.deliveries.filter(request => request.method === method);
  const card = () => doc.querySelector<HTMLElement>('[data-cfg-node="open"]')!;
  const field = (name: string) => doc.querySelector<HTMLInputElement>('[data-edit-field="assertion.' + name + '"]')!;
  const select = () => doc.querySelector<HTMLSelectElement>('[data-target-select]')!;
  const canCancel = () => Array.from(doc.querySelectorAll('[data-action="cancel-pick"]')).some(control =>
    visible(control) && !control.matches(':disabled') && !control.closest('[inert], [aria-disabled="true"]'));
  await vi.waitFor(() => {
    expect(card()).toBeTruthy();
    expect(button('toggle-record')?.disabled).toBe(false);
    expect(calls('listTargets').length).toBeGreaterThan(0);
  });
  await flush();
  if (card().dataset.cfgSelected !== 'true') card().click();
  click('edit');
  field('value').value = typed;
  field('value').dispatchEvent(new Event('input', { bubbles: true }));

  function chooseDetail() {
    const control = select();
    if (control.disabled) return;
    control.value = 'detail';
    control.dispatchEvent(new Event('change', { bubbles: true }));
  }
  async function checkBlocked() {
    expect.soft(canCancel()).toBe(false);
    expect(Array.from(select().options, option => option.value).sort()).toEqual(['detail', 'main']);
    chooseDetail();
    button('pick')?.click();
    await flush();
    expect.soft(calls('selectTarget')).toEqual([]);
    expect.soft(select().value).toBe('main');
    expect.soft(calls('startPick')).toHaveLength(1);
  }
  async function start(count: number) {
    click('pick');
    await vi.waitFor(() => expect(calls('startPick')).toHaveLength(count));
    await flush();
    expect(canCancel()).toBe(true);
  }
  async function reject(method: 'startPick' | 'cancelPick', error: string) {
    expect(calls(method)).toHaveLength(1);
    const { connection, id } = calls(method)[0];
    const socket = ui.clients[connection - 1];
    // 以拒绝替换夹具扣住的成功回执，后续请求恢复正常响应。
    ui.hold(method)();
    expect(socket.emit('message', Buffer.from(JSON.stringify({ id, ok: false, error })), false)).toBe(true);
    await flush();
  }
  async function finish(count: number, expectedText = typed) {
    expect(field('locator.css').value).toBe('#original');
    ui.emit('pick', picked);
    ui.publish({ mode: 'idle' });
    await flush();
    expect(canCancel()).toBe(false);
    expect(field('locator.css').value).toBe(picked.locator.css);
    expect(field('value').value).toBe(expectedText);
    click('save-edit');
    const { steps } = await ui.exported();
    expect(steps).toMatchObject([{ id: 'open', target: picked.targetId,
      params: { assertion: { kind: 'textContains', value: expectedText } } }]);
    expect(steps[0].params?.assertion?.locator).toEqual(picked.locator);
    expect(calls('startPick')).toHaveLength(count);
    expect(calls('playback')).toEqual([]);
  }
  return { ...ui, calls, start, reject, finish, checkBlocked, chooseDetail, select, canCancel };
}

it('点选按钮在准备和就绪期间连续点击只派发一次，原监听仍可回填', async () => {
  const ui = await editing();
  const release = ui.hold('startPick');
  ui.click('pick');
  ui.button('pick')?.click();
  await vi.waitFor(() => expect(ui.calls('startPick').length).toBeGreaterThan(0));
  await ui.flush();
  // 点选请求已到达服务端，成功回执仍被扣住，检查准备态重绘后的按钮。
  const preparing = ui.button('pick');
  if (preparing && visible(preparing)) preparing.click();
  await ui.flush();
  expect.soft(ui.calls('startPick')).toHaveLength(1);
  expect.soft(ui.calls('cancelPick')).toEqual([]);
  release();
  await ui.flush();
  expect(ui.button('cancel-pick')?.disabled).toBe(false);
  ui.button('pick')?.click();
  await ui.flush();
  expect(ui.calls('startPick')).toHaveLength(1);
  expect(ui.calls('cancelPick')).toEqual([]);
  await ui.finish(1);
}, 15_000);

it('已广播点选中时，取消回执和远端空闲之间不能提前重开，空闲后可重新点选', async () => {
  const ui = await editing();
  await ui.start(1);
  const release = ui.hold('cancelPick');
  ui.click('cancel-pick');
  ui.button('pick')?.click();
  await vi.waitFor(() => expect(ui.calls('cancelPick')).toHaveLength(1));
  await ui.checkBlocked();
  release();
  await ui.flush();
  await ui.checkBlocked();
  const idle: unknown[] = [];
  const observe = (raw: unknown) => {
    const frame = JSON.parse(String(raw));
    if (frame.event === 'session-state' && frame.data.mode === 'idle') idle.push(frame.data);
  };
  ui.clients[0].on('message', observe);
  try {
    ui.publish({ mode: 'idle' });
    await ui.flush();
  } finally { ui.clients[0].off('message', observe); }
  expect(idle).toHaveLength(1);
  await ui.start(2);
  // 按原版本重送前一轮空闲，不能把新监听当作已经结束。
  ui.emit('session-state', idle[0]);
  await ui.flush();
  expect(ui.button('cancel-pick')?.disabled).toBe(false);
  await ui.finish(2);
}, 15_000);

async function cancelBeforeFirstNotice() {
  const ui = await editing();
  const socket = ui.clients[0];
  const emit = socket.emit;
  const pending: Array<{ kind: string; deliver: () => boolean }> = [];
  const release = ui.hold('cancelPick');
  // 首轮真实消息按收包顺序排队。保留 ping/pong，让夹具能核实服务端已收到请求。
  socket.emit = (event: string | symbol, ...args: unknown[]) => {
    if (event === 'message') {
      const frame = JSON.parse(String(args[0]));
      const kind = frame.event === 'session-state' ? frame.data.mode : frame.event === 'pick' ? 'pick'
        : frame.id !== undefined && frame.id === ui.calls('startPick')[0]?.id ? 'startPick' : undefined;
      if (kind) {
        pending.push({ kind, deliver: () => Reflect.apply(emit, socket, [event, ...args]) });
        return true;
      }
    }
    return Reflect.apply(emit, socket, [event, ...args]);
  };
  try {
    await ui.start(1);
    ui.emit('pick', { targetId: 'main', locator: { css: '#obsolete-927' } });
    ui.publish({ mode: 'idle' });
    await ui.flush();
  } finally { socket.emit = emit; }
  expect(pending.map(frame => frame.kind)).toEqual(['picking', 'startPick', 'pick', 'idle']);
  ui.click('cancel-pick');
  ui.button('pick')?.click();
  await vi.waitFor(() => expect(ui.calls('cancelPick')).toHaveLength(1));
  await ui.flush();
  expect.soft(ui.calls('startPick')).toHaveLength(1);
  return { ui, pending, release };
}

it('首次忙碌通知还在途中就取消并重开，旧命中不改稿，取消返回后才能重新点选', async () => {
  const { ui, pending, release } = await cancelBeforeFirstNotice();
  for (const frame of pending) {
    expect(frame.deliver()).toBe(true);
    await ui.flush();
    expect.soft(ui.doc.querySelector<HTMLInputElement>('[data-edit-field="assertion.locator.css"]')?.value).toBe('#original');
  }
  ui.button('pick')?.click();
  await ui.flush();
  expect.soft(ui.calls('startPick')).toHaveLength(1);
  release();
  await ui.flush();
  expect(ui.calls('cancelPick')).toHaveLength(1);
  expect((await ui.exported()).steps).toEqual(script.steps);
  await ui.start(2);
  await ui.finish(2);
}, 15_000);

it('首次通知前取消，等待回执时允许本地改稿和保存，切换界面与重新点选要等回执', async () => {
  const { ui, pending, release } = await cancelBeforeFirstNotice();
  await ui.checkBlocked();
  const field = ui.doc.querySelector<HTMLInputElement>('[data-edit-field="assertion.value"]')!;
  expect(field.matches(':disabled, [readonly]')).toBe(false);
  expect(field.value).toBe(typed);
  const edited = '回单 731 已复核';
  field.value = edited;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  ui.click('save-edit');
  const saved = (await ui.exported()).steps;
  expect(saved).toMatchObject([{ id: 'open', target: 'main',
    params: { assertion: { value: edited, locator: { css: '#original' } } } }]);
  expect(saved[0].params?.assertion?.locator).toEqual({ css: '#original', testId: 'previous-control' });
  for (const frame of pending) expect(frame.deliver()).toBe(true);
  await ui.flush();
  const card = ui.doc.querySelector<HTMLElement>('[data-cfg-node="open"]')!;
  if (card.dataset.cfgSelected !== 'true') card.click();
  ui.click('edit');
  await ui.checkBlocked();
  release();
  await ui.flush();
  expect((await ui.exported()).steps).toEqual(saved);
  expect(ui.select().disabled).toBe(false);
  ui.chooseDetail();
  await vi.waitFor(() => expect(ui.calls('selectTarget').map(request => request.args)).toEqual([['detail']]));
  await ui.flush();
  expect(ui.select().value).toBe('detail');
  await ui.start(2);
  await ui.finish(2, edited);
}, 15_000);

it('重连后在第二轮点选时重放旧连接的真实命中，表单只接收新连接的对象', async () => {
  const { ui, pending, release } = await cancelBeforeFirstNotice();
  const retired = ui.clients[0];
  const oldHit = pending.find(frame => frame.kind === 'pick')!;
  for (const frame of pending) expect(frame.deliver()).toBe(true);
  release();
  await ui.flush();
  retired.terminate();
  await vi.waitFor(() => {
    expect(ui.active()).toBe(0);
    expect(ui.button('reconnect')?.disabled).toBe(false);
  });
  ui.click('reconnect');
  await vi.waitFor(() => {
    expect(ui.clients).toHaveLength(2);
    expect(ui.button('pick')?.disabled).toBe(false);
  });
  expect((await ui.exported()).steps).toEqual(script.steps);
  await ui.start(2);
  expect(ui.calls('startPick').map(request => request.connection)).toEqual([1, 2]);
  // 命中消息本身没有轮次字段，在原连接上重放，避免伪造新连接的首个合法命中。
  const delivered = vi.fn();
  retired.once('message', delivered);
  try {
    oldHit.deliver();
    expect(delivered).toHaveBeenCalledOnce();
    await ui.flush();
    expect(ui.button('cancel-pick')?.disabled).toBe(false);
    expect(ui.doc.querySelector<HTMLInputElement>('[data-edit-field="assertion.value"]')?.value).toBe(typed);
    await ui.finish(2);
  } finally { retired.off('message', delivered); }
}, 15_000);

it('取消被远端拒绝不产生未处理的拒绝，远端空闲后可重试', async () => {
  const ui = await editing();
  await ui.start(1);
  const errors: unknown[] = [];
  const observe = (error: unknown) => { errors.push(error); };
  process.on('unhandledRejection', observe);
  try {
    ui.hold('cancelPick');
    ui.click('cancel-pick');
    await vi.waitFor(() => expect(ui.calls('cancelPick')).toHaveLength(1));
    await ui.reject('cancelPick', '只允许发起页取消点选');
    ui.publish({ mode: 'idle' });
    await ui.flush();
    expect(errors).toEqual([]);
    expect(ui.calls('cancelPick')).toHaveLength(1);
    await ui.start(2);
    await ui.finish(2);
  } finally { process.off('unhandledRejection', observe); }
}, 15_000);

it('准备时先收到点选中和空闲，再收到启动拒绝，仍显示本次原因并允许重新点选', async () => {
  const ui = await editing();
  ui.hold('startPick');
  await ui.start(1);
  ui.publish({ mode: 'picking' });
  await ui.flush();
  expect(ui.button('cancel-pick')?.disabled).toBe(false);
  ui.publish({ mode: 'idle' });
  await ui.flush();
  expect(ui.canCancel()).toBe(false);
  const reason = '回单页 731 拒绝安装监听器';
  await ui.reject('startPick', reason);
  expect(notices(ui.doc)).toContainEqual(expect.stringContaining(reason));
  await ui.start(2);
  await ui.finish(2);
}, 15_000);

it('软件重连后不显示失效界面，菜单新增的整页断言仍继承脚本作用域', async () => {
  const main = { id: 'main', type: 'page', title: '订单' };
  const ui = await recoveryServer({ sessionId: 'orders', revision: 1, mode: 'idle', connected: true,
    connectedPort: 9123, script, targets: [main, { id: 'archive', type: 'webview', title: '历史记录' }] });
  const select = () => ui.doc.querySelector<HTMLSelectElement>('[data-target-select]')!;
  const status = () => ui.doc.querySelector('[data-conn-status]')?.textContent;
  await vi.waitFor(() => {
    expect(select()?.value).toBe(main.id);
    expect(ui.button('insert')?.disabled).toBe(false);
    expect(ui.deliveries.some(request => request.method === 'listTargets')).toBe(true);
  });
  await ui.flush();
  select().value = 'archive';
  select().dispatchEvent(new Event('change', { bubbles: true }));
  await vi.waitFor(() => expect(ui.deliveries.filter(request => request.method === 'selectTarget')
    .map(request => request.args)).toEqual([['archive']]));
  await ui.flush();
  expect(select().value).toBe('archive');
  ui.publish({ connected: false, connectedPort: undefined, targets: [] });
  await ui.flush();
  expect(status()).toMatch(/未连接|断开|断线|失联|掉线|离线|连接.{0,5}(?:失败|中断|不可用)/);
  expect(ui.button('toggle-record')?.disabled).toBe(true);
  const targets = [{ id: 'pending', type: 'page', title: '待处理' }, main];
  ui.publish({ connected: true, connectedPort: 9123, targets });
  await ui.flush();
  expect(status()).toMatch(/已连接|在线|连接正常/);
  expect(ui.button('toggle-record')?.disabled).toBe(false);
  expect(Array.from(select().options, option => option.value).sort()).toEqual(['main', 'pending']);
  const current = targets.find(target => target.id === select().value);
  expect(current).toBeDefined();
  expect(select().selectedOptions[0].textContent).toContain(current!.title);

  ui.click('insert');
  ui.doc.querySelector<HTMLButtonElement>('[data-insert-type="assert"]')!.click();
  const kind = ui.doc.querySelector<HTMLSelectElement>('[data-edit-field="assertion.kind"]')!;
  kind.value = 'textContains';
  kind.dispatchEvent(new Event('change', { bubbles: true }));
  const value = ui.doc.querySelector<HTMLInputElement>('[data-edit-field="assertion.value"]')!;
  value.value = '订单 731 已审核';
  value.dispatchEvent(new Event('input', { bubbles: true }));
  ui.click('save-edit');
  const { steps } = await ui.exported();
  expect(steps).toHaveLength(2);
  expect(steps.find(step => step.id === 'open')).toEqual(script.steps[0]);
  const inserted = steps.find(step => step.id !== 'open');
  expect(inserted).toMatchObject({ type: 'assert',
    params: { assertion: { kind: 'textContains', value: '订单 731 已审核' } } });
  expect(inserted?.target).toBeUndefined();
  expect(select().value).toBe(current!.id);
}, 15_000);

it('本地内核重连后，当前目标和带定位的断言都不再沿用已失效的 archive', async () => {
  vi.resetModules();
  const dom = independentDom('<div id="app"></div>');
  exposeIndependentDom(dom);
  try {
    const { UiShell } = await import('../src/ui/shell');
    const mount = document.querySelector<HTMLElement>('#app')!;
    const main: TargetInfo = { id: 'main', type: 'page', title: '订单' };
    let targets: TargetInfo[] = [main, { id: 'archive', type: 'webview', title: '历史记录' }];
    type Kernel = ConstructorParameters<typeof UiShell>[0]['kernel'];
    const kernel: Pick<Kernel, 'connect' | 'disconnect' | 'listTargets' | 'selectTarget' | 'screenshot'> = {
      async connect() {}, async disconnect() {}, listTargets: () => targets,
      selectTarget: vi.fn(), screenshot: async () => Buffer.from(open.split(',')[1], 'base64'),
    };
    const shell = new UiShell({ mount, kernel: kernel as Kernel });
    await shell.connect();
    await shell.selectTarget('archive');
    expect(kernel.selectTarget).toHaveBeenCalledWith('archive');
    expect(shell.getCurrentTarget()).toBe('archive');
    await shell.disconnect();
    expect(shell.isConnected()).toBe(false);
    targets = [{ id: 'pending', type: 'page', title: '待处理' }, main];
    await shell.connect();
    expect(shell.isConnected()).toBe(true);
    const visible = mount.querySelector<HTMLSelectElement>('[data-target-select]')!.value;
    expect(targets.map(target => target.id)).toContain(visible);
    // 尚未重新指定时允许省略目标。若给出明确目标，必须与可见界面一致。
    expect.soft([undefined, visible]).toContain(shell.getCurrentTarget());
    const locator = { testId: 'review-state' };
    shell.insertAssertion('textContains', locator, '已复核', 3000);
    const { steps } = shell.getScript();
    expect(steps).toMatchObject([{ type: 'assert', params: { assertion: { kind: 'textContains', locator, value: '已复核' } } }]);
    expect([undefined, visible]).toContain(steps[0].target);
    await shell.disconnect();
  } finally { dom.window.close(); vi.unstubAllGlobals(); }
});
