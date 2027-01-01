// @vitest-environment jsdom
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import type { Script, Step } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';
import { independentDom } from './helpers/independent-dom';

const script = (...steps: Step[]): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps,
});
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const text = (value: string) => ({ kind: 'textContains' as const, value });
const card = (id: string) => document.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function field(path: string) {
  for (const summary of document.querySelectorAll<HTMLElement>('[data-edit-area] details:not([open]) > summary')) summary.click();
  const input = document.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
    `[data-edit-area] [data-edit-field="${path}"]`);
  expect(input?.matches(':enabled:not([readonly])'), '可填写 ' + path).toBe(true);
  expect(input!.closest('[hidden],[inert],[aria-hidden="true"],details:not([open])')).toBeNull();
  return input!;
}

function enter(path: string, value: string) {
  const input = field(path);
  if (input instanceof HTMLSelectElement) {
    const option = Array.from(input.options).find(item => item.value === value);
    expect(option?.disabled, `${path} 应可选择 ${value}，当前选项 ${Array.from(input.options, item => item.value).join(', ')}`).toBe(false);
  }
  input.value = value;
  // 浏览器可将超出数值范围的输入清空。这里验证保存保护，不把清空当成解析了 Infinity。
  if (input.type === 'number' && value === '1e999') expect(['', value]).toContain(input.value);
  else expect(input.value, `填写 ${path}`).toBe(value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  if (input instanceof HTMLSelectElement) input.dispatchEvent(new Event('change', { bubbles: true }));
}

function notices(selector: string) {
  const messages = new Set<string>();
  for (const node of document.querySelectorAll<HTMLElement>(selector)) {
    if (node.closest('[hidden],[aria-hidden="true"],details:not([open])')) continue;
    let ancestor: HTMLElement | null = node;
    while (ancestor) {
      const style = getComputedStyle(ancestor);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') break;
      ancestor = ancestor.parentElement;
    }
    const message = node.textContent?.trim();
    if (!ancestor && message) messages.add(message);
  }
  return messages;
}

const editErrors = () => notices('[data-edit-error],[data-edit-area] [role="alert"]');
const runNotices = () => notices('[data-banner],[data-run-notice],[data-edit-error],[role="alert"],[role="status"],[aria-live]');

async function studio(...steps: Step[]) {
  return studioFor(await bootAppFixture(), ...steps);
}

async function studioFor(app: Awaited<ReturnType<typeof bootAppFixture>>, ...steps: Step[]) {
  await app.load(script(...steps));
  const files: Blob[] = [];
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(blob: Blob) { files.push(blob); return 'blob:checks'; }
    static revokeObjectURL() {}
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  async function exported(): Promise<Script> {
    const before = files.length;
    app.click('export');
    await vi.waitFor(() => expect(files).toHaveLength(before + 1));
    const json = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(files[before]);
    });
    return JSON.parse(json);
  }
  const writes = () => app.requests.filter(r => /^(playback|click|fill|select|selectFile|hover|startRecording)$/.test(r.method));
  async function replay(saved: Script) {
    await app.load(script());
    app.click('import');
    const picker = document.querySelector<HTMLInputElement>('[data-import-file]')!;
    Object.defineProperty(picker, 'files', { configurable: true,
      value: [{ name: 'checks.json', text: async () => JSON.stringify(saved) }] });
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(card(saved.steps[0].id)).toBeTruthy());
    expect(writes()).toEqual([]);
    const payload = await app.runPayload();
    expect(payload.steps).toEqual(saved.steps);
    expect(writes().map(r => r.method)).toEqual(['playback']);
    expect(writes()[0].args[1] ?? null).toBeNull();
    return payload;
  }
  return { ...app, exported, replay, writes,
    edit(id: string) { card(id)!.click(); app.click('edit'); },
    insert(type: string) {
      app.click('insert');
      const item = document.querySelector<HTMLButtonElement>(`[data-insert-type="${type}"]`);
      expect(item?.disabled).toBe(false);
      item!.click();
    },
  };
}

// 工作台与被测页面分别拥有独立的 document。执行器生成的读取表达式在被测页面内实际求值。
function orderPage(current: string, history: string) {
  const { window } = independentDom('<p id="history"></p><output id="current"></output><p id="end">已结束</p>' +
    '<button id="accept"></button><button id="review"></button><button id="finish"></button>');
  onTestFinished(() => window.close());
  const page: Document = window.document;
  page.getElementById('history')!.textContent = history;
  page.getElementById('current')!.textContent = current;
  const clicks: string[] = [];
  for (const button of page.querySelectorAll('button')) button.onclick = () => {
    clicks.push(button.id);
    if (button.id === 'accept') page.getElementById('current')!.textContent = '已处理';
  };
  const reads: string[] = [];
  const unexpected = (name: string) => () => { throw new Error('未预期的操作 ' + name); };
  const adapter: CdpAdapter = {
    async connect() {}, async disconnect() {}, listTargets: () => [{ id: 'main', type: 'page', title: '订单', isMain: true }],
    selectTarget(id) { expect(id).toBe('main'); },
    async click(locator) { page.querySelector<HTMLButtonElement>(locator.css!)!.click(); },
    async query({ css }) {
      reads.push(css ?? '无 CSS 定位');
      const node = page.querySelector(css!);
      return node ? { visible: true, text: node.textContent ?? '' } : null;
    },
    async pageText(css) {
      reads.push(css ?? '整页');
      return (css ? page.querySelector(css) : page.body)?.textContent ?? null;
    },
    // 普通正文由区域查询或页面文本提供，交互快照不提供回执。
    async snapshot() { return []; },
    fill: unexpected('fill'), select: unexpected('select'), hover: unexpected('hover'),
    wait: unexpected('wait'),
    async eval(expression) {
      reads.push('渲染器');
      return window.eval(expression);
    },
  };
  return { adapter, clicks, reads };
}

async function execute(payload: Script, current: string, history = '已受理') {
  const { adapter, clicks, reads } = orderPage(current, history);
  const result = await runCli({ adapter, script: payload });
  const detail = `当前订单“${current}”，历史订单“${history}”，读取 ${reads.join(', ') || '无'}，失败步骤 ${result.failedStepId ?? '无'}，${result.error ?? '无错误信息'}`;
  expect(reads.length, detail).toBeGreaterThan(0);
  return { result, clicks, detail };
}

describe('UC-08B 工作台手工配置检查', () => {
  it.each(['waitUntil', 'assert'])('空稿插入 %s，限定结果区后导出重载，错区不能放行', async type => {
    const app = await studio();
    app.insert(type);
    enter('assertion.kind', 'textContains');
    enter('assertion.value', '已受理');
    enter('assertion.locator.css', '#current');
    if (type === 'waitUntil') enter('params.timeoutMs', '0');
    app.click('save-edit');
    const saved = await app.exported();
    expect(saved.steps).toHaveLength(1);
    const [step] = saved.steps;
    expect(step).toMatchObject({ type, source: 'manual' });
    expect(step.params?.assertion).toEqual({ ...text('已受理'), locator: { css: '#current' } });
    expect(step.expect).toBeUndefined();
    expect(step.locator).toBeUndefined();
    if (type === 'waitUntil') expect(step.params?.timeoutMs).toBe(0);
    expect(card(step.id)?.textContent).toContain('已受理');
    const payload = await app.replay(saved);
    // 交换两处正文，验证命中的是当前订单。读取可经过渲染器或查询接口。
    const pending = await execute(payload, '待核对', '已受理');
    expect(pending.result, pending.detail).toMatchObject({ ok: false, failedStepId: step.id });
    const done = await execute(payload, '已受理', '待核对');
    expect(done.result.ok, done.detail).toBe(true);
  });

  it('从已有断言中逐条删除定位，最后只剩匹配方式时切回整页，仍能补回区域', async () => {
    const check = { ...text('已受理'), waitMs: 0 };
    const original: Step = { id: 'confirm', type: 'assert', source: 'agent', target: 'main',
      expect: { ...check, locator: { css: '#current', text: '订单', textExact: false } } };
    const app = await studio(original, click('finish'));
    app.edit(original.id);
    enter('assertion.locator.css', '');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([
      { ...original, expect: { ...check, locator: { text: '订单', textExact: false } } }, click('finish'),
    ]);
    enter('assertion.locator.text', '');
    app.click('save-edit');
    const whole = await app.exported();
    expect(whole.steps).toEqual([{ ...original, expect: check }, click('finish')]);
    expect(whole.steps[0].expect).not.toHaveProperty('locator');
    expect(card(original.id)?.textContent).toContain('整页');
    enter('assertion.locator.css', '#current');
    app.click('save-edit');
    const scoped = await app.exported();
    expect(scoped.steps).toEqual([{ ...original, expect: { ...check, locator: { css: '#current' } } }, click('finish')]);
    const absent = await execute(whole, '审核中', '待核对');
    expect(absent.result, absent.detail).toMatchObject({ ok: false, failedStepId: original.id });
    expect(absent.clicks).toEqual([]);
    const accepted = await execute(whole, '审核中', '已受理');
    expect(accepted.result.ok, accepted.detail).toBe(true);
    expect(accepted.clicks).toEqual(['finish']);
    const rejected = await execute(await app.replay(scoped), '审核中', '已受理');
    expect(rejected.result, rejected.detail).toMatchObject({ ok: false, failedStepId: original.id });
    expect(rejected.clicks).toEqual([]);
  });

  it('校验可手填完整定位并修改单项，不改变录制动作、业务目标或其他字段', async () => {
    const original: Step = { ...click('accept'), source: 'recorded', target: { frameText: '订单 761', timeoutMs: 7200 },
      meta: { note: '核实本次受理' }, expect: { ...text('原文'), waitMs: 54 } };
    const app = await studio(original);
    app.edit(original.id);
    const locator = { name: '受理情况', role: 'status', text: '订单', testId: 'result', css: '#status', xpath: '//*[@id="status"]' };
    for (const [key, value] of Object.entries(locator)) enter('assertion.locator.' + key, value);
    enter('assertion.value', ' 本次受理 ');
    expect((await app.exported()).steps).toEqual([original]);
    app.click('save-edit');
    const updated = { ...original, expect: { ...text(' 本次受理 '), waitMs: 54, locator } };
    expect((await app.exported()).steps).toEqual([updated]);
    app.click('close-inspector');
    app.edit(original.id);
    for (const [key, value] of Object.entries(locator)) expect(field('assertion.locator.' + key).value).toBe(value);
    enter('assertion.locator.name', '本次受理情况');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([{ ...updated, expect: {
      ...updated.expect, locator: { ...locator, name: '本次受理情况' },
    } }]);
    expect(app.writes()).toEqual([]);
  });

  it.each(['if', 'while'] as const)('修改 %s 的进入条件，保留组期望及子步骤，重载后按当前区域决定动作', async kind => {
    const group: Step = {
      id: 'route', type: 'repeat', source: 'agent', target: 'main',
      control: kind === 'if' ? { kind, name: '分流', condition: text('原文') } : { kind, name: '处理队列', loopCount: 3 },
      children: kind === 'if' ? [click('accept'), click('review')] : [click('accept')],
      expect: { ...text('已结束'), locator: { css: '#end' }, waitMs: 0 },
    };
    const app = await studio(group, click('finish'));
    app.edit(group.id);
    if (kind === 'while') {
      app.click('add-loop-condition');
      enter('condition.kind', 'textContains');
    }
    enter('condition.value', '已受理');
    enter('condition.locator.css', '#current');
    expect(field('assertion.locator.css').value).toBe('#end');
    expect((await app.exported()).steps).toEqual([group, click('finish')]);
    app.click('save-edit');
    const saved = await app.exported();
    const condition = { ...text('已受理'), locator: { css: '#current' } };
    expect(saved.steps).toEqual([{ ...group, control: { ...group.control, condition } }, click('finish')]);
    if (kind === 'while') {
      app.click('remove-loop-condition');
      expect((await app.exported()).steps).toEqual(saved.steps);
      app.click('save-edit');
      expect((await app.exported()).steps).toEqual([group, click('finish')]);
    }
    const payload = await app.replay(saved);
    for (const current of ['已受理', '处理中']) {
      const { result, clicks, detail } = await execute(payload, current);
      expect(result.ok, detail).toBe(true);
      expect(clicks).toEqual([...(current === '已受理' ? ['accept'] : kind === 'if' ? ['review'] : []), 'finish']);
    }
  });

  it.each(['添加', '移除'])('%s循环条件时保留尚未确认的组后置文字、定位修改和清空', async action => {
    const adding = action === '添加';
    const control = { kind: 'while' as const, name: '受理队列', loopCount: 4 };
    const original: Step = {
      id: 'batch', type: 'repeat', source: 'agent', target: 'main', children: [click('accept')],
      control: adding ? control : { ...control, condition: { ...text('待处理'), locator: { css: '#current' } } },
      expect: { ...text('旧回执'), locator: { css: '#old', testId: 'old' }, waitMs: 17 },
    };
    const app = await studio(original, click('finish'));
    app.edit(original.id);
    const value = ' 本轮已结束 ';
    enter('assertion.value', value);
    enter('assertion.locator.css', adding ? '#end' : '');
    enter('assertion.locator.testId', '');
    app.click(adding ? 'add-loop-condition' : 'remove-loop-condition');
    if (adding) {
      enter('condition.kind', 'textContains');
      enter('condition.value', '待处理');
      enter('condition.locator.css', '#current');
    }
    expect(field('assertion.value').value).toBe(value);
    expect(field('assertion.locator.css').value).toBe(adding ? '#end' : '');
    expect(field('assertion.locator.testId').value).toBe('');
    expect((await app.exported()).steps).toEqual([original, click('finish')]);
    app.click('save-edit');
    const saved = await app.exported();
    expect(saved.steps).toEqual([{
      ...original,
      control: adding ? { ...control, condition: { ...text('待处理'), locator: { css: '#current' } } } : control,
      expect: { ...text(value), waitMs: 17, ...(adding && { locator: { css: '#end' } }) },
    }, click('finish')]);
    await app.replay(saved);
  });

  it('选中动作后插入等待，直接转循环只重复新插入的等待', async () => {
    const first = click('accept');
    const app = await studio(first, click('finish'));
    card(first.id)!.click();
    app.insert('wait');
    // 不重新点选新节点，也不先保存或导出。直接使用此时画布上的组操作。
    const ids = Array.from(document.querySelectorAll<HTMLElement>('[data-cfg-top][data-cfg-node]'), node => node.dataset.cfgNode);
    expect(ids).toEqual([first.id, expect.any(String), 'finish']);
    const duration = field('params.durationMs').value;
    expect(duration).not.toBe('');
    app.click('wrap-while');
    enter('control.loopCount', '2');
    app.click('save-edit');
    const saved = await app.exported();
    expect(saved.steps).toHaveLength(3);
    const [before, loop, after] = saved.steps;
    expect([before, after]).toEqual([first, click('finish')]);
    expect(loop).toMatchObject({ id: ids[1], control: { kind: 'while', loopCount: 2 } });
    expect(loop.control).not.toHaveProperty('condition');
    expect(loop.expect).toBeUndefined();
    expect(loop.children).toHaveLength(1);
    const pause = loop.children![0];
    const ms = Number(duration);
    expect(Number.isFinite(ms) && ms >= 0).toBe(true);
    expect(pause).toMatchObject({ type: 'wait', source: 'manual' });
    expect(pause.params).toEqual({ durationMs: ms });
    expect(pause.children).toBeUndefined();
    expect(pause.control?.condition).toBeUndefined();
    expect(pause.expect).toBeUndefined();
    const payload = await app.replay(saved);
    // 被测页面的按钮和等待完成共用一条记录，能识别先点结束、再补两次等待的错误顺序。
    const { adapter, clicks: effects } = orderPage('未处理', '已结束');
    const completed: number[] = [];
    adapter.wait = async ({ durationMs }) => {
      expect(durationMs).toBe(ms);
      await new Promise<void>(resolve => setTimeout(resolve, durationMs));
    };
    vi.useFakeTimers({ now: 0, toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout'] });
    try {
      const run = runCli({ adapter, script: payload, onStep(id, status) {
        if (status !== 'pass') return;
        if (id === first.id || id === pause.id) completed.push(performance.now());
        if (id === pause.id) effects.push('等待完成');
      } });
      await vi.advanceTimersByTimeAsync(2 * ms + 4);
      const result = await run;
      expect(result.ok, result.error).toBe(true);
      expect(effects).toEqual(['accept', '等待完成', '等待完成', 'finish']);
      expect(completed).toHaveLength(3);
      expect(completed[1] - completed[0]).toBeGreaterThanOrEqual(ms);
      expect(completed[2] - completed[1]).toBeGreaterThanOrEqual(ms);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['waitUntil', 'if', 'wait'])('%s 有独立后置检查，异界面命中不改投，保留输入并允许在原界面重选', async kind => {
    const isGroup = kind === 'if';
    const receipt = { ...text('已结束'), locator: { css: '#receipt' }, waitMs: 25 };
    const initial: Step = kind === 'wait' ? {
      id: 'check', type: 'wait', source: 'agent', target: 'main', expect: receipt,
      params: { key: '等待整页回执', durationMs: 800 },
    } : kind === 'waitUntil' ? {
      id: 'check', type: 'waitUntil', source: 'agent', target: 'main', expect: receipt,
      params: { timeoutMs: 750, assertion: { ...text('等待结果'), locator: { css: '#old' } } },
    } : {
      id: 'check', type: 'repeat', source: 'agent', target: 'main', expect: receipt,
      control: { kind: 'if', name: '处理订单' }, children: [click('accept')],
    };
    const png = readFileSync('test/fixtures/independent-png/red-2x1-stored.png').toString('base64');
    const app = await studioFor(await bootAppFixture({
      targets: [{ id: 'main', type: 'page', title: '订单台', isMain: true }, { id: 'detail', type: 'page', title: '详情' }],
      screenshot: () => png, locate: () => ({ x: 0, y: 0, width: 1, height: 1, visible: true, inViewport: true }),
    }), initial);
    app.edit(initial.id);
    const prefix = isGroup ? 'condition' : 'assertion';
    const value = ' 需要处理 ';
    let revised: Step;
    if (isGroup) {
      enter('condition.kind', 'textContains');
      enter('assertion.value', '本次已结束');
      revised = { ...initial, control: { ...initial.control!, condition: text(value) }, expect: { ...receipt, value: '本次已结束' } };
    } else {
      // 旧 wait 观察整页，点选按钮编辑独立的后置检查。waitUntil 的点选按钮编辑等待对象。
      const typed = { ...text(value), locator: { css: '#typed' } };
      enter('assertion.locator.css', '#typed');
      if (kind === 'wait') {
        enter('params.key', '当前单已出库');
        enter('params.durationMs', '983');
        revised = { ...initial, params: { key: '当前单已出库', durationMs: 983 }, expect: { ...receipt, ...typed } };
      } else {
        enter('params.timeoutMs', '983');
        revised = { ...initial, params: { timeoutMs: 983, assertion: typed } };
      }
    }
    enter(prefix + '.value', value);
    const starts = () => app.requests.filter(r => r.method === 'startPick');
    async function pick(targetId: string, css: string) {
      const count = starts().length;
      const controls = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-edit-area] [data-action="pick"]:enabled'))
        .filter(button => (button.dataset.pickField === 'condition-locator') === isGroup);
      expect(controls, '点选本步的等待对象、后置校验或选择组的判断对象').toHaveLength(1);
      controls[0].click();
      await vi.waitFor(() => expect(starts()).toHaveLength(count + 1));
      app.pick({ targetId, locator: { css } });
      await vi.waitFor(() => expect(document.querySelector('[data-pick-mode]')).toBeNull());
    }
    const before = runNotices();
    await pick('detail', '#foreign');
    const warnings = [...runNotices()].filter(message => !before.has(message));
    const suggestCheck = /(?:另插|另加|另建|独立|单独).{0,10}(?:校验|检查|断言|验证)/;
    expect(warnings.some(text => {
      const message = text.replace(/\s+/g, '');
      return /界面|窗口|页面|目标/.test(message) && /同一|相同|不同|共用|共享|不一致|跨|原/.test(message)
        && (!isGroup || suggestCheck.test(message));
    }), warnings.join(' ')).toBe(true);
    expect(field(prefix + '.value').value).toBe(value);
    expect(field(prefix + '.locator.css').value).toBe(isGroup ? '' : '#typed');
    if (isGroup) expect(field('assertion.value').value).toBe('本次已结束');
    else if (kind === 'wait') {
      expect(field('params.key').value).toBe('当前单已出库');
      expect(field('params.durationMs').value).toBe('983');
    } else expect(field('params.timeoutMs').value).toBe('983');
    expect((await app.exported()).steps).toEqual([initial]);
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([revised]);
    await pick('main', '#current');
    expect(field(prefix + '.value').value).toBe(value);
    expect(field(prefix + '.locator.css').value).toBe('#current');
    expect((await app.exported()).steps).toEqual([revised]);
    app.click('save-edit');
    const updated = { ...text(value), locator: { css: '#current' } };
    const saved = await app.exported();
    const reselected = structuredClone(revised);
    if (isGroup) reselected.control!.condition = updated;
    else if (kind === 'wait') reselected.expect = { ...receipt, ...updated };
    else reselected.params!.assertion = updated;
    expect(saved.steps).toEqual([reselected]);
    expect(starts()).toHaveLength(2);
    await app.replay(saved);
  });

  it.each(['运行全部', '内部指定起点'])('只改定位也拦截未确认的%s，保留输入，关闭取消后可运行原稿', async mode => {
    const original: Step = { id: 'wait', type: 'waitUntil', source: 'agent', params: { assertion: text('已受理') } };
    const steps = [click('open'), original, click('finish')];
    const app = await studio();
    const { UiShell } = await import('../src/ui/shell');
    // 只观察公开载入方法的接收者，调用 app.boot 创建的原实例，页面没有指定起点的按钮。
    let shell!: InstanceType<typeof UiShell>;
    const loadScript = UiShell.prototype.loadScript;
    const load = vi.spyOn(UiShell.prototype, 'loadScript').mockImplementationOnce(function (
      this: InstanceType<typeof UiShell>, ...args: Parameters<typeof loadScript>
    ) {
      shell = this;
      return loadScript.apply(this, args);
    });
    try {
      await app.load(script(...steps));
    } finally {
      load.mockRestore();
    }
    if (!(shell instanceof UiShell)) throw new Error('无法取得本次载入脚本的工作台');
    app.edit(original.id);
    enter('assertion.locator.css', '#typed');
    const before = runNotices();
    if (mode === '运行全部') app.click('run-all');
    else expect(await shell.runAll(original.id)).toMatchObject({ ok: false });
    await vi.waitFor(() => {
      const fresh = [...runNotices()].filter(message => !before.has(message));
      expect(fresh.join(' ')).toMatch(/确认|确定|关闭|取消|保存/);
    });
    expect(field('assertion.locator.css').value).toBe('#typed');
    expect((await app.exported()).steps).toEqual(steps);
    expect(app.writes()).toEqual([]);
    app.click('close-inspector');
    if (mode === '运行全部') {
      expect((await app.runPayload()).steps).toEqual(steps);
    } else {
      expect(await shell.runAll(original.id)).toMatchObject({ ok: true });
      const [request] = app.writes();
      expect(request.method).toBe('playback');
      expect((request.args[0] as Script).steps).toEqual(steps);
      expect(request.args[1]).toBe(original.id);
    }
    expect(app.writes()).toHaveLength(1);
  });

  it('时限缺省不因手填或点选对象写入脚本，手填后仍可重选', async () => {
    const original: Step = { id: 'wait', type: 'waitUntil', target: 'main', source: 'agent', params: { assertion: { kind: 'visible' } } };
    const app = await studio(original);
    app.edit(original.id);
    enter('assertion.locator.css', '#typed');
    app.click('save-edit');
    const saved = { ...original, params: { assertion: { kind: 'visible', locator: { css: '#typed' } } } };
    expect((await app.exported()).steps).toEqual([saved]);
    app.click('pick');
    await vi.waitFor(() => expect(app.requests.filter(r => r.method === 'startPick')).toHaveLength(1));
    const locator = { testId: 'picked', role: 'status' };
    app.pick({ targetId: 'main', locator });
    await vi.waitFor(() => expect(field('assertion.locator.testId').value).toBe('picked'));
    expect(field('assertion.locator.css').value).toBe('');
    expect((await app.exported()).steps).toEqual([saved]);
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([{ ...original, params: { assertion: { kind: 'visible', locator } } }]);
    expect(app.writes()).toEqual([]);
  });

  describe.each(['wait', 'waitUntil'] as const)('%s 时限', type => {
    it.each(['', '-1', '1e999'])('输入 "%s" 时拒绝保存并提示，修正为零后只改该项', async bad => {
      const key = type === 'wait' ? 'durationMs' : 'timeoutMs';
      const params = type === 'wait' ? { durationMs: 420 } : { timeoutMs: 420, assertion: text('已受理') };
      const original: Step = { id: 'limit', type, source: 'manual', params };
      const app = await studio(original);
      app.edit(original.id);
      expect(editErrors().size).toBe(0);
      enter('params.' + key, bad);
      app.click('save-edit');
      await vi.waitFor(() => expect(editErrors().size).toBeGreaterThan(0));
      expect((await app.exported()).steps).toEqual([original]);
      enter('params.' + key, '0');
      app.click('save-edit');
      expect((await app.exported()).steps).toEqual([{ ...original, params: { ...params, [key]: 0 } }]);
      expect(app.writes()).toEqual([]);
    });
  });

  it.each(['点选', '切换类型'])('超时输入非法时不能借%s丢掉输入或写入错误时限', async action => {
    const original: Step = { id: 'wait', type: 'waitUntil', source: 'agent',
      params: { timeoutMs: 640, assertion: text('旧结果') } };
    const app = await studio(original);
    app.edit(original.id);
    enter('assertion.value', '新结果');
    enter('params.timeoutMs', '-7');
    if (action === '点选') app.click('pick');
    else enter('assertion.kind', 'visible');
    await vi.waitFor(() => expect(editErrors().size).toBeGreaterThan(0));
    expect(app.requests.filter(r => r.method === 'startPick')).toEqual([]);
    expect(field('params.timeoutMs').value).toBe('-7');
    expect(field('assertion.kind').value).toBe('textContains');
    expect(field('assertion.value').value).toBe('新结果');
    expect((await app.exported()).steps).toEqual([original]);
    enter('params.timeoutMs', '750');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([{ ...original, params: { timeoutMs: 750, assertion: text('新结果') } }]);
  });

  it('旧整页等待允许清空可选时限并恢复缺省', async () => {
    const original: Step = { id: 'old', source: 'agent', type: 'wait', params: { key: '已受理', durationMs: 500 } };
    const app = await studio(original);
    app.edit(original.id);
    enter('params.durationMs', '');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([{ ...original, params: { key: '已受理' } }]);
  });
});
