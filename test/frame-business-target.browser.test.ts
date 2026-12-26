import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import type { SessionSnapshot } from '../src/session/shared-state';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { useOrderSession } from './helpers/independent-order-session';
import { observeOrderReads, orderCondition } from './helpers/observe-order-reads';

const order = { frameText: '订单 A17', timeoutMs: 8000 };
const text = (value: string) => ({ kind: 'textContains', value });
const click = (id: string, name: string) => ({
  id, type: 'click', source: 'agent', locator: { role: 'button', name, textExact: true },
});
const submit = { ...click('submit', '确认订单'), target: order };
const fill = {
  id: 'note', type: 'fill', target: order, source: 'agent', locator: { role: 'textbox', name: '订单备注' },
  params: { value: '只给 A17' },
};
const poll = {
  id: 'wait', type: 'waitUntil', source: 'agent', target: order,
  params: { assertion: orderCondition('readOrderApproval'), timeoutMs: 5000 },
};
const finish = click('finish', '结束');
const refresh = click('refresh', '刷新订单');
const ready = { id: 'ready', type: 'waitUntil', source: 'agent', params: { assertion: text('刷新完成'), timeoutMs: 3000 } };
const ambiguous = /歧义|不唯一|多个|多处|多项|重名|ambiguous|multiple|not unique/i;
const missing = /超时|未找到|找不到|未出现|无匹配|没有匹配|不可用|不可访问|无法访问|不可读|timeout|timed?\s*out|not found|unavailable/i;
const stale = /移除|丢失|消失|失效|替换|不再|变化|变更|改变|已变|重建|脱离|不存在|不匹配|stale|changed|removed|replaced|detached|mismatch/i;
const receipt = {
  id: 'receipt', type: 'assert', source: 'agent', target: order, expect: text('办理完成 live'),
};
const draft = (...steps: object[]) => ({ schema: 'electron-auto-test/step/v2', app: { name: '订单中心' }, steps });
const action = (id: string, frame = 'host') => ['pointerdown', 'click'].map(type => [frame, id, type, true].join('/'));
const fullOrder = draft(click('open', '打开详情'), {
  id: 'choose', type: 'assert', source: 'agent', target: order,
  control: { kind: 'if', condition: text('待办理') },
  children: [{
    id: 'process', type: 'repeat', source: 'agent', target: order,
    control: { kind: 'while', condition: text('待办理'), loopCount: 3 }, children: [submit],
  }, { ...submit, id: 'skipped', target: { frameText: '未打开的退货单', timeoutMs: 60000 } }],
}, receipt, finish);

function checkMarker(base64: string | undefined, blue = false) {
  expect(base64).toBeTruthy();
  const png = PNG.sync.read(Buffer.from(base64!, 'base64'));
  expect([png.width, png.height]).toEqual([295, 220]);
  // Sample away from the button's highlight and shadow.
  const offset = (167 * png.width + 252) * 4;
  expect([...png.data.subarray(offset, offset + 3)]).toEqual(blue ? [0, 0, 255] : [0, 255, 0]);
  return png;
}

function outlined(png: PNG, { x, y, width, height }: { x: number; y: number; width: number; height: number }) {
  const blue = (left: number, top: number) => {
    const offset = (Math.round(top) * png.width + Math.round(left)) * 4;
    const [r, g, b] = png.data.subarray(offset, offset + 3);
    return b > r + 50 && b > g + 40;
  };
  const tolerance = [-2, -1, 0, 1, 2];
  return [x, x + width].every(edge => tolerance.some(dx => blue(edge + dx, y + height / 2))) &&
    [y, y + height].every(edge => tolerance.some(dy => blue(x + width / 2, edge + dy)));
}

// Set FRAME_BUSINESS_TARGET_LIVE=1 with INDEPENDENT_CHROME_EXE or INDEPENDENT_ORDER_ELECTRON.
describe.runIf(process.env.FRAME_BUSINESS_TARGET_LIVE === '1')('公开 MCP 按详情页业务行回放', () => {
  const session = useOrderSession();
  const { call } = session;
  const events: string[] = [];
  const errors: string[] = [];

  let serving: Promise<void> | undefined;
  async function serve() {
    const { page } = session;
    page.on('pageerror', e => errors.push(e.message));
    // Retain physical actions even if a step removes an iframe or reloads the page.
    page.context().on('console', msg => {
      if (msg.text().startsWith('action:')) events.push(msg.text().slice(7));
    });
    const path = fileURLToPath(new URL('./fixtures/frame-business-target/orders.html', import.meta.url));
    await page.context().route('http://orders.test*/**', route => route.fulfill({ path, contentType: 'text/html; charset=utf-8' }));
  }
  afterEach(() => { expect(errors.splice(0)).toEqual([]); });

  async function state() {
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    try { return await rpc.call<SessionSnapshot & { connectedPort?: number }>('session.state'); }
    finally { rpc.close(); }
  }

  async function mount(mode: string) {
    await (serving ??= serve());
    events.length = 0;
    await session.page.goto('http://orders.test/host?' + mode);
  }

  async function open(script: object) {
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    expect(events).toEqual([]);
    expect((await state()).script?.shots?.submit).toBeUndefined();
  }
  const run = (script: object) => call<{ runId: string; progress: object; trace: { events: object[] } }>(
    'actions.execute_steps', { script, includeTrace: true },
  );

  function runApproval(script: object) {
    return observeOrderReads(session.page, async () => {
      await open(script);
      expect(await session.page.frame({ name: 'live' })!.locator('output').innerText()).toBe('待办理');
      return run(script);
    });
  }

  async function failedSelection(script: object, expectedProgress: object, expectedActions: string[], reason: RegExp) {
    await open(script);
    const start = performance.now();
    const result = await run(script);
    const elapsed = performance.now() - start;
    expect.soft(events).toEqual(expectedActions);
    expect(result).toMatchObject({ ok: false, failedStepId: 'submit', error: expect.stringMatching(reason) });
    expect(result.progress).toEqual({ ...expectedProgress, submit: 'fail' });
    const snapshot = await state();
    expect(snapshot.run?.id).toBe(result.runId);
    expect(snapshot.run?.failure?.pngBase64).toBeUndefined();
    expect(snapshot.script?.shots?.submit).toBeUndefined();
    return elapsed;
  }

  it('空宿主点击一次，延迟出现的详情满足分支与循环条件，重连后同稿从头拍新图', async () => {
    const { page } = session;
    const script = await call<object>('script.import', { json: JSON.stringify(fullOrder) });
    expect(script).toMatchObject(fullOrder);
    const port = (await state()).connectedPort;
    expect(port).toBeGreaterThan(0);
    const runs = new Set<string>();
    for (const mode of ['empty1', 'empty2', 'empty3']) {
      if (mode === 'empty3') {
        await call('app.disconnect');
        expect(await state()).toMatchObject({ connected: false, targets: [] });
      }
      await mount(mode);
      if (mode === 'empty3') {
        await call('app.connect', { port });
        expect(await state()).toMatchObject({ connected: true, connectedPort: port });
      }
      expect(page.frames()).toHaveLength(1);
      if (mode !== 'empty2') await open(script);
      const result = await run(script);
      expect.soft(events).toEqual([...action('open'), ...action('submit', 'live'), ...action('finish')]);
      expect(result).toMatchObject({ ok: true, trace: { events: [
        { stepId: 'open' }, { stepId: 'choose', decision: true }, { stepId: 'process', decision: true },
        { stepId: 'submit' }, { stepId: 'process', decision: false }, { stepId: 'receipt' }, { stepId: 'finish' },
      ] } });
      expect(result.progress).toEqual({ open: 'pass', choose: 'pass', process: 'pass', submit: 'pass', receipt: 'pass', finish: 'pass' });
      runs.add(result.runId);
      const live = page.frame({ name: 'live' })!;
      expect(await live.locator('output').innerText()).toBe('办理完成 live');
      for (const name of ['draft', 'hidden']) expect(await page.frame({ name })!.locator('output').textContent()).toBe('未提交');
      const snapshot = await state();
      expect(snapshot.run?.id).toBe(result.runId);
      expect(snapshot.script?.shots?.skipped).toBeUndefined();
      const image = checkMarker(snapshot.script?.shots?.submit?.split(',')[1], mode === 'empty2');
      for (const id of ['submit', 'cancel']) {
        const rect = await live.locator('#' + id).evaluate(el => el.getBoundingClientRect().toJSON());
        expect(outlined(image, rect)).toBe(id === 'submit');
      }
    }
    expect(runs.size).toBe(3);
  }, 40_000);

  it.each(['mouseover', 'native', 'editable'])('派发前 %s 切换订单但控件未变，不得向新订单提交或填写', async mode => {
    const { page } = session;
    await page.mouse.move(1, 1);
    await mount(mode);
    const child = page.frame({ name: 'live' })!;
    const clicking = mode === 'mouseover';
    const id = clicking ? 'submit' : 'note';
    const control = await child.locator('#' + id).elementHandle();
    const script = draft(clicking ? submit : fill, finish);
    try {
      await open(script);
      expect((await child.locator('#line').innerText()).trim()).toBe('订单 A17');
      const result = await run(script);
      expect(child).toBe(page.frame({ name: 'live' }));
      expect(await control.evaluate(el => el === document.getElementById(el.id))).toBe(true);
      expect(await child.locator('#line').innerText()).toBe('订单 B83');
      expect.soft(events).toEqual([clicking ? 'live/submit/mouseover/B83' : 'live/note/focus/B83']);
      expect.soft(await child.locator('output').innerText()).toBe('待办理');
      if (!clicking) {
        expect.soft(await control.evaluate(el => el instanceof HTMLInputElement ? el.value : el.textContent)).toBe('原备注');
      }
      expect(result).toMatchObject({ ok: false, failedStepId: id, error: expect.stringMatching(stale) });
      expect(result.progress).toEqual({ [id]: 'fail' });
      expect((await state()).run?.failure?.pngBase64).toBeUndefined();
    } finally { await control.dispose(); }
  }, 20_000);

  it('聚焦后暂时只读，另一订单恢复可写时不能继续填入原备注', async () => {
    await mount('native-locked');
    const live = session.page.frame({ name: 'live' })!;
    const note = live.locator('#note');
    const script = draft(fill, finish);
    await open(script);
    expect(await note.isEditable()).toBe(true);
    expect((await live.locator('#line').innerText()).trim()).toBe('订单 A17');
    const result = await run(script);
    // A safe implementation may stop immediately on readOnly. Observe the unlock
    // in either case, so a delayed write is visible even after an early failure.
    await live.getByText('订单 B83', { exact: true }).waitFor({ timeout: 5000 });
    expect(await note.isEditable()).toBe(true);
    expect.soft(events).toEqual(['live/note/locked/订单 A17', 'live/note/unlocked/订单 B83']);
    expect.soft(await note.inputValue()).toBe('原备注');
    expect.soft(await live.locator('output').innerText()).toBe('待办理');
    expect(result).toMatchObject({ ok: false, failedStepId: 'note', error: expect.stringMatching(/\S/) });
    expect(result.progress).toEqual({ note: 'fail' });
  }, 20_000);

  it.each(['native-stable', 'editable-stable'])('%s 聚焦后订单未切换，填写并提交一次，后置断言均通过', async mode => {
    await mount(mode);
    const live = session.page.frame({ name: 'live' })!;
    const script = draft({ ...fill, expect: text('已写入 只给 A17') }, { ...submit, expect: receipt.expect }, finish);
    await open(script);
    const result = await run(script);
    expect(result).toMatchObject({ ok: true, progress: { note: 'pass', submit: 'pass', finish: 'pass' } });
    expect(events.filter(e => e.includes('/input/') || e.includes('/pointerdown/') || e.includes('/click/'))).toEqual([
      'live/note/input/true', ...action('submit', 'live'), ...action('finish'),
    ]);
    expect(await live.locator('#note').evaluate(el => el instanceof HTMLInputElement ? el.value : el.textContent)).toBe('只给 A17');
    expect((await live.locator('#line').innerText()).trim()).toBe('订单 A17');
    expect(await live.locator('output').innerText()).toBe('办理完成 live');
  }, 20_000);

  it('业务行与既有子页编号混用，按稿件顺序分别提交两单并核对各自回执', async () => {
    await mount('mixed');
    const targets = await call<{ type: string; title: string; id: string }[]>('app.list_targets');
    const siblings = targets.filter(t => t.type === 'webview' && t.title === '订单 B83');
    expect(siblings).toHaveLength(1);
    const target = siblings[0].id;
    expect(target.trim()).not.toBe('');
    const script = draft(
      { ...submit, id: 'legacy', target }, submit,
      { ...receipt, id: 'legacyCheck', target, expect: text('办理完成 sibling') }, receipt, finish,
    );
    await open(script);
    const result = await run(script);
    expect.soft(events).toEqual([...action('submit', 'sibling'), ...action('submit', 'live'), ...action('finish')]);
    expect(result).toMatchObject({ ok: true });
    expect(result.progress).toEqual({ legacy: 'pass', submit: 'pass', legacyCheck: 'pass', receipt: 'pass', finish: 'pass' });
    for (const name of ['live', 'sibling']) {
      expect(await session.page.frame({ name })!.locator('output').innerText()).toBe('办理完成 ' + name);
    }
  }, 20_000);

  it('子页正文同号但只有边框可见，不能命中零尺寸内容区', async () => {
    await mount('border');
    const { page } = session;
    expect(await page.locator('iframe').evaluate(el => [
      el.clientWidth, el.clientHeight, el.getBoundingClientRect().width, el.getBoundingClientRect().height,
    ])).toEqual([0, 0, 4, 4]);
    const frame = page.frame({ name: 'border' })!;
    expect((await frame.locator('#line').textContent())?.trim()).toBe('订单 A17');
    // A click inside the zero-sized frame might fail on geometry alone. A readable
    // title would instead let this script reach an observable click in the host.
    const script = draft({
      id: 'probe', type: 'assert', source: 'agent', target: { ...order, timeoutMs: 1200 },
      expect: { kind: 'titleIs', value: '订单 A17' },
    }, finish);
    await open(script);
    const result = await run(script);
    expect.soft(events).toEqual([]);
    expect(result).toMatchObject({ ok: false, failedStepId: 'probe', error: expect.stringMatching(missing) });
    expect(result.progress).toEqual({ probe: 'fail' });
    expect((await state()).run?.failure?.pngBase64).toBeUndefined();
    expect(await frame.locator('output').textContent()).toBe('未提交');
  }, 20_000);

  it('省略首次等待时，五秒内没有匹配就停止', async () => {
    await mount('empty1');
    const elapsed = await failedSelection(draft({ ...submit, target: { frameText: order.frameText } }, finish), {}, [], missing);
    expect(elapsed).toBeGreaterThanOrEqual(4900);
    expect(elapsed).toBeLessThan(7500);
  }, 20_000);

  it('只有宿主、隐藏页、近似行、标题、隐藏文字和编辑草稿时，预拍与执行共用一次期限', async () => {
    await mount('missing');
    const timeoutMs = 2000;
    const elapsed = await failedSelection(draft({ ...submit, target: { ...order, timeoutMs } }, finish), {}, [], missing);
    expect(elapsed).toBeGreaterThanOrEqual(timeoutMs - 100);
    expect(elapsed).toBeLessThan(timeoutMs * 1.8);
  }, 20_000);

  it('首次即有两张可见的同号详情时立即失败，无任何操作或错误现场图', async () => {
    await mount('ambiguous');
    expect(await failedSelection(draft(submit, finish), {}, [], ambiguous)).toBeLessThan(order.timeoutMs / 2);
  }, 20_000);

  it.each(['foreign', 'sandbox'])('唯一同号子页受 %s 隔离，不能越过宿主读取限制或改点主页', async mode => {
    await mount(mode);
    const { page } = session;
    const child = page.frame({ name: mode })!;
    expect(await page.locator('iframe').evaluate(el => (el as HTMLIFrameElement).contentDocument)).toBeNull();
    expect(await child.locator('#line').innerText()).toMatch(/订单 A17\s*$/);
    expect(await child.locator('#submit').isVisible()).toBe(true);
    await failedSelection(draft({ ...submit, target: { ...order, timeoutMs: 1200 } }, finish), {}, [], missing);
    expect(await child.locator('output').innerText()).toBe('未提交');
  }, 15_000);

  // Electron's BrowserWindow lifecycle is app-owned. Use Chrome's isolated context for the second top-level page.
  it.runIf(!process.env.INDEPENDENT_ORDER_ELECTRON)('另一个独立窗口拥有唯一的同号详情，不能跨窗口认领', async () => {
    await mount('empty1');
    const { page } = session;
    const other = await page.context().newPage();
    try {
      await other.goto('http://orders.test/host?receipt');
      const pages = (await call<{ type: string }[]>('app.list_targets')).filter(t => t.type === 'page');
      expect(pages).toHaveLength(2);
      expect(page.frames()).toHaveLength(1);
      await failedSelection(draft(submit, finish), {}, [], /默认|主界面|主窗口|多个|唯一|歧义|default|ambiguous|multiple|unique/i);
      expect(await other.frame({ name: 'live' })!.locator('output').innerText()).toBe('待办理');
    } finally { await other.close(); }
  }, 20_000);

  it.each(['replace', 'reload', 'change', 'duplicate', 'remove', 'recover'])('已核实的子页发生 %s，不能重新认领同名页或继续提交', async mode => {
    await mount(mode);
    const { page } = session;
    const original = page.frame({ name: 'live' })!;
    const script = draft(
      { ...submit, id: 'first', target: { frameText: '  订单 A17  ' } },
      refresh, ready, submit, finish,
    );
    const expected = [...action('submit', 'live'), ...action('switch')];
    await failedSelection(script, { first: 'pass', refresh: 'pass', ready: 'pass' }, expected, mode === 'duplicate' ? ambiguous : stale);
    if (mode === 'remove') {
      expect(original.isDetached()).toBe(true);
      expect(page.frames()).toHaveLength(1);
      return;
    }
    const current = page.frame({ name: 'live' })!;
    expect(original.isDetached()).toBe(mode === 'replace');
    if (mode === 'reload') expect(current).toBe(original);
    if (mode === 'recover') {
      expect(await current.locator('#line').textContent()).toBe('');
      await current.getByText('订单 A17', { exact: true }).waitFor({ timeout: 5000 });
      expect(events).toEqual(expected);
    }
    expect(await current.locator('#line').innerText()).toMatch(mode === 'change' ? /A170$/ : /A17\s*$/);
    expect(await current.locator('output').innerText()).toBe(['replace', 'reload'].includes(mode) ? '待办理' : '办理完成 live');
    if (mode === 'duplicate') expect(await page.frame({ name: 'other' })!.locator('output').innerText()).toBe('未提交');
  }, 25_000);

  it.each(['postcondition', 'poll'])('%s 期间另一单号出现成功提示，原步骤应失败且不重发也不继续', async mode => {
    await mount(mode);
    const live = session.page.frame({ name: 'live' })!;
    const polling = mode === 'poll';
    const script = polling ? draft(submit, poll, finish) : draft({ ...submit, expect: text('审核成功') }, finish);
    const result = await runApproval(script);
    expect.soft(events).toEqual(polling
      ? [...action('submit', 'live'), 'live/read/订单 A17/正在办理']
      : action('submit', 'live'));
    expect(live).toBe(session.page.frame({ name: 'live' }));
    expect(await live.locator('#line').innerText()).toBe('订单 B83');
    expect(await live.locator('output').innerText()).toBe('审核成功');
    expect(result).toMatchObject({ ok: false, failedStepId: polling ? 'wait' : 'submit', error: expect.stringMatching(stale) });
    expect(result.progress).toEqual(polling ? { submit: 'pass', wait: 'fail' } : { submit: 'fail' });
    expect((await state()).run?.failure?.pngBase64).toBeUndefined();
  }, 20_000);

  it('轮询中仍为同一订单，读到这笔回执才允许下一步', async () => {
    await mount('poll-stable');
    const script = draft(submit, poll, finish);
    const result = await runApproval(script);
    expect(result).toMatchObject({ ok: true, progress: { submit: 'pass', wait: 'pass', finish: 'pass' } });
    expect(events).toEqual([
      ...action('submit', 'live'), 'live/read/订单 A17/正在办理', 'live/read/订单 A17/审核成功', ...action('finish'),
    ]);
    expect(await session.page.frame({ name: 'live' })!.locator('output').innerText()).toBe('审核成功');
  }, 20_000);

  it('第一次循环完成后出现同号详情，第二次条件选页报错，不能当作条件为假而继续', async () => {
    await mount('duplicate');
    const script = draft({
      id: 'process', type: 'repeat', source: 'agent', target: order,
      control: { kind: 'while', condition: text('待办理'), loopCount: 3 }, children: [submit, refresh, ready],
    }, finish);
    await open(script);
    const result = await run(script);
    expect.soft(events).toEqual([...action('submit', 'live'), ...action('switch')]);
    expect(result).toMatchObject({
      ok: false, failedStepId: 'process', error: expect.stringMatching(ambiguous),
      trace: { events: [
        { stepId: 'process', decision: true }, { stepId: 'submit' }, { stepId: 'refresh' },
        { stepId: 'ready' }, { stepId: 'process', status: 'fail' },
      ] },
    });
    expect(result.progress).toEqual({ process: 'fail', submit: 'pass', refresh: 'pass', ready: 'pass' });
    expect(result.trace.events[4]).not.toHaveProperty('decision');
    expect(await session.page.frame({ name: 'live' })!.locator('output').innerText()).toBe('办理完成 live');
    expect(await session.page.frame({ name: 'other' })!.locator('output').innerText()).toBe('未提交');
    const snapshot = await state();
    expect(snapshot.run?.id).toBe(result.runId);
    expect(snapshot.run?.failure?.pngBase64).toBeUndefined();
  }, 20_000);

  it('宿主已有回执但详情未提交，断言失败现场必须来自实际详情', async () => {
    await mount('receipt');
    const script = draft(receipt, finish);
    await open(script);
    expect(await run(script)).toMatchObject({ ok: false, failedStepId: 'receipt', progress: { receipt: 'fail' } });
    expect(events).toEqual([]);
    const failure = (await state()).run?.failure;
    expect(failure?.stepId).toBe('receipt');
    checkMarker(failure?.pngBase64);
  }, 20_000);
});
