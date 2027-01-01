import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import type { RunProgress, RunResult } from '../src/types/run';
import type { Locator, Script, Step } from '../src/types/step';
import { contractDom, scriptOf } from './helpers/independent-ui-contract';

type Studio = Awaited<ReturnType<typeof contractDom>>;
type Action = 'click' | 'fill' | 'select' | 'hover' | 'selectFile';
const openApps: Studio[] = [];
afterEach(async () => {
  for (const app of openApps.splice(0).reverse()) await app.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function studio(script?: Script, options?: Parameters<typeof contractDom>[2]) {
  const app = await contractDom(2, undefined, options);
  openApps.push(app);
  await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
  if (script) {
    app.import(script);
    await vi.waitFor(() => expect(card(app, script.steps[0].id)).toBeTruthy());
  }
  return app;
}

async function observedStudio(script: Script) {
  let connection!: WebSocket;
  class ObservedSocket extends WebSocket {
    constructor(url: string) { super(url); connection = this; }
  }
  const app = await studio(script, { socket: ObservedSocket });
  // 同一连接上的 pong 排在先前的消息后，避免在迟到点选或录制请求仍在传输时检查表单。
  async function flush() {
    await setImmediate();
    const pong = once(connection, 'pong');
    connection.ping();
    await pong;
    await setImmediate();
  }
  return { app, flush };
}

const card = (app: Studio, id: string) => app.document.querySelector<HTMLElement>('[data-cfg-node="' + id + '"]');
const fields = (app: Studio) => {
  for (const summary of app.document.querySelectorAll<HTMLElement>('[data-edit-area] details:not([open]) > summary')) summary.click();
};
function field(app: Studio, name: string) {
  fields(app);
  const input = app.document.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('[data-edit-field="' + name + '"]');
  expect(input?.matches(':enabled:not([readonly])'), '可编辑字段 ' + name).toBe(true);
  expect(input!.closest('[hidden],[inert],[aria-hidden="true"]')).toBeNull();
  return input!;
}
function enter(app: Studio, name: string, text: string) {
  const input = field(app, name);
  input.value = text;
  expect(input.value).toBe(text);
  input.dispatchEvent(new app.dom.window.Event('input', { bubbles: true }));
  if (input.tagName === 'SELECT') input.dispatchEvent(new app.dom.window.Event('change', { bubbles: true }));
}
function edit(app: Studio, id: string) {
  card(app, id)!.click();
  app.click('edit');
}
function insert(app: Studio, type: Action, position?: 'selected' | 'end') {
  app.click('insert');
  const item = app.document.querySelector<HTMLButtonElement>('[data-insert-type="' + type + '"]');
  expect(item?.disabled, '插入菜单应提供可选的 ' + type).toBe(false);
  if (position) {
    const where = app.document.querySelector<HTMLSelectElement>('[data-insert-position]')!;
    expect(where.value).toBe('selected');
    if (position === 'end') {
      where.value = position;
      expect(where.value).toBe('end');
      where.dispatchEvent(new app.dom.window.Event('change', { bubbles: true }));
    }
  }
  app.document.querySelector<HTMLButtonElement>('[data-insert-type="' + type + '"]')!.click();
  expect(app.document.querySelector('[data-edit-area] [data-action="save-edit"]')).toBeTruthy();
}
const writes = (app: Studio) => app.requests.filter(r => /^(playback|click|fill|select|hover|selectFile|startRecording)$/.test(r.method));
async function replay(app: Studio, expected: Step[]) {
  expect(writes(app)).toEqual([]);
  app.click('run-all');
  await vi.waitFor(() => expect(writes(app).map(r => r.method)).toEqual(['playback']));
  const [script, start] = writes(app)[0].args;
  expect(start ?? null).toBeNull();
  expect(script.steps).toEqual(expected);
}

// Execute the exact script received over the workbench socket and relay actual progress.
function observePlayback(app: Studio, options: { accepted?: boolean; gate?: Promise<void> } = {}) {
  const effects: [string, string, Locator, string?][] = [];
  const results: RunResult[] = [];
  const unexpected = () => { throw new Error('意外操作'); };
  let target = 'main';
  let revision = 1;
  const adapter: CdpAdapter = {
    async connect() {}, async disconnect() {}, listTargets: () => [
      { id: 'main', title: '主界面', isMain: true, type: 'page' },
      { id: 'nested', title: '详情', type: 'webview' },
    ],
    select: unexpected, wait: unexpected, snapshot: unexpected, eval: unexpected,
    selectTarget(id) { target = id; },
    async query(locator) { effects.push([target, 'query', locator]); return options.accepted ? { visible: true } : null; },
    async click(locator) { effects.push([target, 'click', locator]); },
    async hover(locator) { effects.push([target, 'hover', locator]); },
    async fill(locator, value) { effects.push([target, 'fill', locator, value]); },
  };
  app.setPlaybackHandler(async (script, fromStepId) => {
    const runId = 'manual-' + revision;
    const steps: RunProgress = {};
    // The online UI accepts progress for an identified run of the same script.
    const publish = (result?: RunResult) => app.emit('session-state', {
      sessionId: 'owned-ui-contract', connected: true, connectedPort: 9123, revision: ++revision,
      targets: adapter.listTargets(), script, mode: result ? 'idle' : 'running',
      run: { id: runId, kind: 'script', status: result ? (result.ok ? 'passed' : 'failed') : 'running',
        steps, result, fromStepId },
    });
    app.emit('playback-origin', { runId, local: true });
    publish();
    await options.gate;
    const result = await runCli({
      adapter, script, fromStepId,
      onStep: (stepId, status) => {
        steps[stepId] = status;
        app.emit('step-progress', { runId, stepId, status });
      },
    });
    results.push(result);
    publish(result);
    return result;
  });
  return { effects, results };
}

function messages(app: Studio) {
  const walker = app.document.createTreeWalker(app.document.body, app.dom.window.NodeFilter.SHOW_TEXT);
  const lines = new Set<string>();
  while (walker.nextNode()) {
    const parent = walker.currentNode.parentElement;
    if (!parent?.closest('[role="alert"],[role="status"],[aria-live],[data-banner],[data-edit-area],[data-save-notice],[data-run-notice]')) continue;
    if (parent.closest('[hidden],[aria-hidden="true"],details:not([open]),textarea,select,script,style')) continue;
    lines.add(walker.currentNode.textContent?.trim() ?? '');
  }
  return lines;
}

async function rejectSave(app: Studio, original: Step[], reason: RegExp) {
  app.click('save-edit');
  const error = app.document.querySelector<HTMLElement>('[data-edit-error][role="alert"]');
  expect(error?.textContent).toMatch(reason);
  expect(error!.closest('[hidden],[aria-hidden="true"],details:not([open])')).toBeNull();
  expect((await app.exported()).steps).toEqual(original);
  expect(writes(app)).toEqual([]);
}

const pickMethods = (app: Studio) => app.requests
  .filter(r => ['startPick', 'startScopedPick', 'cancelPick'].includes(r.method)).map(r => r.method);

async function beginPick(app: Studio, subject: Action | 'expect', frameText?: string) {
  const postcondition = subject === 'expect';
  fields(app);
  const buttons = Array.from(app.document.querySelectorAll<HTMLButtonElement>('[data-edit-area] [data-action="pick"]'))
    .filter(b => (b.dataset.pickField === 'action-locator') !== postcondition && !b.disabled);
  expect(buttons, postcondition ? '点选后置校验对象' : '点选动作对象').toHaveLength(1);
  const scope = { ...(!postcondition && { action: subject }), ...(frameText !== undefined && { frameText }) };
  const ordinary = postcondition && frameText === undefined;
  const previous = app.requests.length;
  buttons[0].click();
  const starts = () => app.requests.slice(previous).filter(r => ['startPick', 'startScopedPick'].includes(r.method))
    .map(({ method, args }) => ({ method, args }));
  await vi.waitFor(() => expect(starts()).toHaveLength(1));
  expect(starts()).toStrictEqual([ordinary
    ? { method: 'startPick', args: [] }
    : { method: 'startScopedPick', args: [scope] }]);
  expect(app.document.querySelector('[data-pick-mode]')).toBeTruthy();
  for (const action of ['insert', 'save-edit']) {
    expect(app.document.querySelector('[data-action="' + action + '"]:enabled')).toBeNull();
  }
}

async function pick(app: Studio, locator: Locator, targetId: string, subject: Action | 'expect', frameText?: string) {
  await beginPick(app, subject, frameText);
  app.emit('pick', { locator, targetId });
  await vi.waitFor(() => expect(app.document.querySelector('[data-pick-mode]')).toBeNull());
}

const actionCases: {
  type: Action;
  actionName: RegExp;
  locator: Omit<Locator, 'textExact'>;
  params?: Pick<NonNullable<Step['params']>, 'value' | 'optionText' | 'files'>;
}[] = [
  { type: 'click', actionName: /点击|单击/, locator: { role: 'button', name: '提交', testId: 'accept' } },
  { type: 'fill', actionName: /填充|输入|填写/, locator: { css: '#memo' }, params: { value: '  第一行\n第二行  ' } },
  { type: 'select', actionName: /选择|下拉|选中/, locator: { testId: 'status' }, params: { optionText: '已提交' } },
  { type: 'hover', actionName: /悬停|悬浮|移入/, locator: { text: '说明', xpath: '//*[@id="hint"]' } },
  { type: 'selectFile', actionName: /(?:选择|选取|上传|添加|附加).{0,4}(?:文件|附件)|文件选择/,
    locator: { css: '#files' }, params: { files: ['样本/乙.txt', 'docs/甲.txt'] } },
];

describe('UC-08A 手工动作', () => {
  it.each(actionCases)('从空稿手填 $type，确认后继续点选改同一步，导出再导入运行', async ({ type, actionName, locator, params }) => {
    const app = await studio();
    insert(app, type);
    for (const [name, clue] of Object.entries(locator)) enter(app, 'locator.' + name, clue);
    for (const [name, value] of Object.entries(params ?? {})) enter(app, 'params.' + name, Array.isArray(value) ? value.join('\n') : value);
    expect(app.document.querySelector('[data-cfg-node]')).toBeNull();
    app.click('save-edit');
    const nodes = app.document.querySelectorAll<HTMLElement>('[data-cfg-node]');
    expect(nodes).toHaveLength(1);
    const id = nodes[0].dataset.cfgNode!;
    expect(id).toMatch(/\S/);
    const initial: Step = {
      id, type, source: 'manual', locator, ...(params && { params }),
      control: { kind: 'sequence', name: expect.stringMatching(actionName) },
    };
    expect((await app.exported()).steps).toEqual([initial]);
    expect(card(app, id)?.textContent).toMatch(actionName);

    const picked = { name: '复核对象', testId: 'second-' + type };
    await pick(app, picked, 'nested', type);
    expect(field(app, 'locator.name').value).toBe(picked.name);
    expect((await app.exported()).steps).toEqual([initial]);
    app.click('save-edit');
    const final: Script = await app.exported();
    const expected = [{ ...initial, target: 'nested', locator: picked }];
    expect(final.steps).toEqual(expected);
    expect(card(app, id)?.textContent).toContain(picked.name);
    expect(writes(app)).toEqual([]);
    const reopened = await studio(final);
    expect(card(reopened, id)?.textContent).toMatch(actionName);
    edit(reopened, id);
    expect(field(reopened, 'locator.testId').value).toBe(picked.testId);
    for (const [name, value] of Object.entries(params ?? {})) {
      expect(field(reopened, 'params.' + name).value).toBe(Array.isArray(value) ? value.join('\n') : value);
    }
    await replay(reopened, expected);
  });

  it('缺对象、未填写输入内容均须修正，只有主动清空才写空值，后续输入可覆盖清空', async () => {
    const app = await studio();
    insert(app, 'fill');
    enter(app, 'locator.name', '  ');
    await rejectSave(app, [], /定位|对象|点选|元素/);
    enter(app, 'locator.name', '备注');
    await rejectSave(app, [], /输入|内容|清空/);
    expect(field(app, 'locator.name').value).toBe('备注');
    app.click('clear-input');
    app.click('save-edit');
    const saved: Script = await app.exported();
    expect(saved.steps).toMatchObject([{ type: 'fill', locator: { name: '备注' }, params: { value: '' } }]);
    enter(app, 'params.value', '  ');
    app.click('save-edit');
    const updated = [{ ...saved.steps[0], params: { value: '  ' } }];
    expect((await app.exported()).steps).toEqual(updated);
    await replay(app, updated);
  });

  it('切换下拉方式不回填另一种参数，空字符串实际值有效', async () => {
    const app = await studio();
    insert(app, 'select');
    enter(app, 'locator.css', '#kind');
    expect(field(app, 'select.mode').value).toBe('optionText');
    await rejectSave(app, [], /显示|选项|文字|下拉/);
    enter(app, 'params.optionText', '草稿');
    enter(app, 'select.mode', 'value');
    expect(field(app, 'params.value').value).toBe('');
    enter(app, 'params.value', 'draft-1');
    app.click('save-edit');
    const saved: Script = await app.exported();
    expect(saved.steps).toHaveLength(1);
    expect(saved.steps[0].params).toEqual({ value: 'draft-1' });
    const summary = () => card(app, saved.steps[0].id)!.textContent;
    expect(summary()).toContain('draft-1');
    expect(summary()).not.toContain('草稿');
    app.click('close-inspector');
    edit(app, saved.steps[0].id);
    expect(field(app, 'select.mode').value).toBe('value');
    enter(app, 'select.mode', 'optionText');
    enter(app, 'params.optionText', '已归档');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([{ ...saved.steps[0], params: { optionText: '已归档' } }]);
    expect(summary()).toContain('已归档');
    expect(summary()).not.toContain('draft-1');
    enter(app, 'select.mode', 'value');
    enter(app, 'params.value', 'temporary');
    enter(app, 'params.value', '');
    app.click('save-edit');
    const final = [{ ...saved.steps[0], params: { value: '' } }];
    expect((await app.exported()).steps).toEqual(final);
    expect(summary()).not.toContain('已归档');
    await replay(app, final);
  });

  it('文件列表缺失或含绝对路径、越界路径时拒绝整次保存，可原地修正和更换文件', async () => {
    const app = await studio();
    insert(app, 'selectFile');
    enter(app, 'locator.testId', 'files');
    await rejectSave(app, [], /文件|路径/);
    const paths = ['测试/甲.txt', '测试/乙.txt'];
    enter(app, 'params.files', paths.join('\n'));
    app.click('save-edit');
    const saved: Script = await app.exported();
    expect(saved.steps).toHaveLength(1);
    expect(saved.steps[0].params).toEqual({ files: paths });
    const summary = () => card(app, saved.steps[0].id)!.textContent;
    expect(summary()).toMatch(/甲\.txt|乙\.txt|2\s*(?:个|份|项|文件)/);
    for (const bad of ['C:\\private\\token.txt', '../outside.txt', '/private/token.txt']) {
      const invalid = paths[1] + '\n' + bad;
      enter(app, 'params.files', invalid);
      await rejectSave(app, saved.steps, /文件|路径|目录/);
      expect(field(app, 'params.files').value).toBe(invalid);
    }
    enter(app, 'params.files', '替换/丙.txt');
    app.click('save-edit');
    const final = [{ ...saved.steps[0], params: { files: ['替换/丙.txt'] } }];
    expect((await app.exported()).steps).toEqual(final);
    expect(summary()).toMatch(/丙\.txt|1\s*(?:个|份|项|文件)/);
    expect(summary()).not.toMatch(/[甲乙]\.txt|2\s*(?:个|份|项|文件)/);
    await replay(app, final);
  });

  it.each(['new', 'existing'])('再次插入、取消和运行均不会误提交未保存的输入（%s）', async mode => {
    const draft = scriptOf({ id: 'memo', type: 'fill', target: 'nested', source: 'recorded', locator: { name: '备注', testId: 'memo' }, params: { value: '原值' } });
    const app = await studio(draft);
    const { effects, results } = observePlayback(app);
    if (mode === 'new') insert(app, 'fill');
    else edit(app, 'memo');
    enter(app, 'locator.name', '另一输入框');
    enter(app, 'params.value', '未保存');
    const before = messages(app);
    app.click('insert');
    const wait = () => app.document.querySelector<HTMLButtonElement>('[data-insert-type="wait"]');
    const item = wait();
    if (item && !item.disabled) item.click();
    expect([...messages(app)].filter(text => !before.has(text)).join(' ')).toMatch(/确认|确定|保存|关闭|取消/);
    if (wait()) escape(app);
    expect(field(app, 'locator.name').value).toBe('另一输入框');
    expect(field(app, 'params.value').value).toBe('未保存');
    expect((await app.exported()).steps).toEqual(draft.steps);
    expect(writes(app)).toEqual([]);
    const run = app.document.querySelector<HTMLButtonElement>('[data-action="run-all"]')!;
    run.click();
    expect(field(app, 'locator.name').value).toBe('另一输入框');
    expect(field(app, 'params.value').value).toBe('未保存');
    expect((await app.exported()).steps).toEqual(draft.steps);
    expect(writes(app)).toEqual([]);
    expect(effects).toEqual([]);
    if (mode === 'new') app.click('close-inspector');
    else app.document.querySelector('#app')!.dispatchEvent(new app.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(app.document.querySelector('[data-detail-open="true"]')).toBeNull();
    expect((await app.exported()).steps).toEqual(draft.steps);
    expect(app.document.querySelectorAll('[data-cfg-node]')).toHaveLength(1);
    edit(app, 'memo');
    expect(field(app, 'locator.name').value).toBe('备注');
    expect(field(app, 'params.value').value).toBe('原值');
    app.click('close-inspector');
    await replay(app, draft.steps);
    await vi.waitFor(() => {
      expect(card(app, 'memo')?.dataset.cfgStatus).toBe('pass');
      expect(app.document.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(false);
    });
    expect(results).toEqual([{ ok: true }]);
    expect(effects).toEqual([['nested', 'fill', { name: '备注', testId: 'memo' }, '原值']]);
    expect(writes(app)).toHaveLength(1);
  });

  it('打开 A 详情后将 B 拖到前面，再改 A 的输入，须先确认才可按新顺序运行', async () => {
    const a: Step = { id: 'A', type: 'fill', source: 'recorded', target: 'main', locator: { testId: 'memo' }, params: { value: '原值' } };
    const b: Step = { id: 'B', type: 'click', source: 'agent', target: 'main', locator: { testId: 'open' } };
    const app = await studio({ ...scriptOf(a), steps: [a, b] });
    const { effects, results } = observePlayback(app);
    edit(app, 'A');
    expect(field(app, 'params.value').value).toBe('原值');
    const from = card(app, 'B')!, to = card(app, 'A')!;
    const bounds = (top: number) => new app.dom.window.DOMRect(20, top, 200, 40);
    Object.defineProperty(from, 'getBoundingClientRect', { configurable: true, value: () => bounds(130) });
    Object.defineProperty(to, 'getBoundingClientRect', { configurable: true, value: () => bounds(50) });
    const mouse = (type: string, clientY: number, buttons: number) =>
      new app.dom.window.MouseEvent(type, { bubbles: true, button: 0, buttons, clientX: 120, clientY });
    from.dispatchEvent(mouse('mousedown', 150, 1));
    to.dispatchEvent(mouse('mousemove', 55, 1));
    to.dispatchEvent(mouse('mouseup', 55, 0));
    expect((await app.exported()).steps).toEqual([b, a]);
    expect(field(app, 'params.value').value).toBe('原值');
    enter(app, 'params.value', '改后');
    app.document.querySelector<HTMLButtonElement>('[data-action="run-all"]')!.click();
    await setImmediate();
    // Let an erroneous dispatch finish before the assertion closes its window.
    if (writes(app).length) await vi.waitFor(() => {
      expect(app.document.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(false);
    });
    expect(writes(app).map(request => request.method)).toEqual([]);
    expect(effects).toEqual([]);
    expect(field(app, 'params.value').value).toBe('改后');
    expect((await app.exported()).steps).toEqual([b, a]);

    app.click('save-edit');
    const saved = [b, { ...a, params: { value: '改后' } }];
    expect((await app.exported()).steps).toEqual(saved);
    await replay(app, saved);
    await vi.waitFor(() => expect(card(app, 'A')?.dataset.cfgStatus).toBe('pass'));
    expect(results).toEqual([{ ok: true }]);
    expect(effects).toEqual([['main', 'click', { testId: 'open' }], ['main', 'fill', { testId: 'memo' }, '改后']]);
    expect(writes(app)).toHaveLength(1);
  });

  const note = scriptOf({ id: 'A', type: 'fill', source: 'recorded', locator: { testId: 'memo' }, params: { value: '原值' } });
  const escape = (app: Studio) => app.document.querySelector('#app')!.dispatchEvent(
    new app.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
  );
  async function toggleRecording(app: Studio, active: boolean) {
    app.click('toggle-record');
    await vi.waitFor(() => expect(app.document.querySelector<HTMLElement>('[data-action="toggle-record"]:enabled')?.dataset.recording).toBe(String(active)));
  }

  it.each(['new', 'existing'])('尝试开录不丢失或提交未确认的动作，录制期间不能保存（%s）', async mode => {
    const { app, flush } = await observedStudio(note);
    if (mode === 'new') {
      insert(app, 'fill');
      enter(app, 'locator.testId', 'second');
    } else edit(app, 'A');
    enter(app, 'params.value', '未确认');
    const record = app.document.querySelector<HTMLButtonElement>('[data-action="toggle-record"]')!;
    record.click();
    await flush();
    const started = writes(app).some(r => r.method === 'startRecording');
    if (started) {
      await vi.waitFor(() => expect(app.document.querySelector('[data-action="toggle-record"][data-recording="true"]:enabled')).toBeTruthy());
      try {
        const save = app.document.querySelector<HTMLButtonElement>('[data-action="save-edit"]');
        if (save) save.click();
      } finally { await toggleRecording(app, false); }
    }
    expect(writes(app).map(r => r.method)).toEqual(started ? ['startRecording'] : []);
    expect(app.document.querySelector('[data-action="toggle-record"]')?.getAttribute('data-recording')).toBe('false');
    expect(field(app, 'locator.testId').value).toBe(mode === 'new' ? 'second' : 'memo');
    expect(field(app, 'params.value').value).toBe('未确认');
    expect((await app.exported()).steps).toEqual(note.steps);
  });

  it('录制中暂禁插入和编辑动作，保留等待与断言，停止后恢复动作入口', async () => {
    const app = await studio(note);
    const item = (type: string) => app.document.querySelector<HTMLButtonElement>('[data-insert-type="' + type + '"]');
    await toggleRecording(app, true);
    try {
      card(app, 'A')!.click();
      expect.soft(app.document.querySelector('[data-action="edit"]:enabled')).toBeNull();
      app.click('insert');
      for (const type of ['wait', 'waitUntil', 'assert']) expect(item(type)?.disabled, type).toBe(false);
      for (const { type } of actionCases) expect.soft(item(type)?.disabled, type).not.toBe(false);
      escape(app);
    } finally { await toggleRecording(app, false); }
    expect((await app.exported()).steps).toEqual(note.steps);
    app.click('insert');
    for (const { type } of actionCases) expect(item(type)?.disabled, type).toBe(false);
    escape(app);
    edit(app, 'A');
    expect(field(app, 'params.value').value).toBe('原值');
    expect(app.requests.filter(r => /^(startRecording|stopRecording|playback)$/.test(r.method)).map(r => r.method)).toEqual(['startRecording', 'stopRecording']);
  });

  it('先打开插入菜单再改值，不能插入等待或丢失修改，仍可保存原步骤', async () => {
    const app = await studio(note);
    edit(app, 'A');
    app.click('insert');
    const wait = () => app.document.querySelector<HTMLButtonElement>('[data-insert-type="wait"]');
    expect(wait()?.disabled).toBe(false);
    app.set('params.value', 'NEW');
    const item = wait();
    if (item && !item.disabled) {
      const before = messages(app);
      item.click();
      expect([...messages(app)].filter(text => !before.has(text)).join(' ')).toMatch(/确认|确定|保存|关闭|取消/);
    }
    expect((await app.exported()).steps).toEqual(note.steps);
    if (wait()) escape(app);
    expect(wait()).toBeNull();
    expect(field(app, 'params.value').value).toBe('NEW');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([{ ...note.steps[0], params: { value: 'NEW' } }]);
    expect(writes(app)).toEqual([]);
  });

  it('删除唯一的 A 后插入菜单默认选择脚本末尾，确认只留下新点击步骤', async () => {
    const app = await studio(note);
    edit(app, 'A');
    app.click('remove');
    expect(app.document.querySelector('[data-cfg-node]')).toBeNull();
    app.click('insert');
    expect.soft(app.document.querySelector<HTMLSelectElement>('[data-insert-position]')?.value).toBe('end');
    app.document.querySelector<HTMLButtonElement>('[data-insert-type="click"]')!.click();
    enter(app, 'locator.name', '提交申请');
    app.click('save-edit');
    const saved: Script = await app.exported();
    expect(saved.steps).toMatchObject([{ type: 'click', source: 'manual', locator: { name: '提交申请' } }]);
    expect(saved.steps[0].id).not.toBe('A');
    expect(card(app, saved.steps[0].id)?.textContent).toContain('提交申请');
    expect(writes(app)).toEqual([]);
  });

  it('在长稿首条选择末尾插入后显示新卡片，详情连续修改同一步且只增加一项', async () => {
    const steps = Array.from({ length: 560 }, (_, i): Step => ({
      id: 'row' + i, source: 'manual', type: 'click', locator: { testId: 'row' + i },
    }));
    const app = await studio({ ...scriptOf(steps[0]), steps });
    expect(app.document.querySelector('[data-step-pages]')?.textContent).toContain('560');
    expect(card(app, 'row559')).toBeNull();
    card(app, 'row0')!.click();
    insert(app, 'fill', 'end');
    enter(app, 'locator.name', '说明');
    enter(app, 'params.value', '首次');
    app.click('save-edit');
    const first: Script = await app.exported();
    expect(first.steps.slice(0, -1)).toEqual(steps);
    const last = first.steps.at(-1)!;
    expect(last).toMatchObject({ type: 'fill', source: 'manual', locator: { name: '说明' }, params: { value: '首次' } });
    expect(steps.some(step => step.id === last.id)).toBe(false);
    expect(card(app, last.id), '确认后应自动翻到包含新步骤的页').toBeTruthy();
    expect(card(app, last.id)!.textContent).toContain('说明');
    expect(field(app, 'params.value').value).toBe('首次');
    enter(app, 'params.value', '二次');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([...steps, { ...last, params: { value: '二次' } }]);
    expect(card(app, last.id)?.textContent).toContain('二次');
    expect(writes(app)).toEqual([]);
  });

  it('原稿运行通过后，保存修改使原通过状态失效且不自动重跑', async () => {
    const draft = scriptOf({ id: 'text', type: 'fill', source: 'agent', target: 'nested', locator: { name: '说明' }, params: { value: '初始' } });
    const app = await studio(draft);
    const { effects, results } = observePlayback(app);
    await replay(app, draft.steps);
    await vi.waitFor(() => expect(results).toHaveLength(1));
    expect(results).toEqual([{ ok: true }]);
    await vi.waitFor(() => expect(card(app, 'text')?.dataset.cfgStatus).toBe('pass'));
    edit(app, 'text');
    enter(app, 'params.value', '已修改');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([{ ...draft.steps[0], params: { value: '已修改' } }]);
    expect(card(app, 'text')?.dataset.cfgStatus).toBe('pending');
    expect(writes(app)).toHaveLength(1);
    expect(effects).toEqual([['nested', 'fill', { name: '说明' }, '初始']]);
  });

  it.each(actionCases.filter(item => item.type !== 'fill'))('为既有 $type 草稿补定位，保留参数和来源', async ({ type, locator, params }) => {
    const original: Step = { id: 'unfinished', target: 'nested', type, source: 'agent', ...(params && { params }) };
    const app = await studio(scriptOf(original));
    edit(app, original.id);
    for (const [key, value] of Object.entries(locator)) enter(app, 'locator.' + key, value);
    expect((await app.exported()).steps).toEqual([original]);
    app.click('save-edit');
    const expected = [{ ...original, locator }];
    expect((await app.exported()).steps).toEqual(expected);
    await replay(app, expected);
  });

  it('补齐缺定位的录制输入时保留业务子页和其他参数，不把缺值变成清空', async () => {
    const draft = scriptOf({
      id: 'incomplete', type: 'fill', source: 'recorded', meta: { note: '修改备注' },
      target: { frameText: '订单 021', timeoutMs: 7200 }, params: { key: 'legacy' },
    });
    const app = await studio(draft);
    edit(app, 'incomplete');
    const locator = { css: '#memo', role: 'textbox' };
    enter(app, 'locator.css', locator.css);
    enter(app, 'locator.role', locator.role);
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([{ ...draft.steps[0], locator }]);
    enter(app, 'params.value', '送达后回电');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([{ ...draft.steps[0], locator, params: { key: 'legacy', value: '送达后回电' } }]);
  });

  const submission: Step = {
    id: 'send', type: 'click', source: 'agent', target: 'main', meta: { note: '发送后确认' },
    locator: { css: '#old', testId: 'send', name: '发送' },
    expect: { kind: 'textContains', locator: { css: '#receipt' }, value: '提交成功', waitMs: 12 },
  };

  function marquee(app: Studio) {
    const canvas = app.document.querySelector<HTMLElement>('.ui-shell-cfg-canvas')!;
    for (const [element, top, size] of [[canvas, 0, 400], [card(app, 'A')!, 20, 40], [card(app, 'send')!, 80, 40]] as const) {
      Object.defineProperty(element, 'getBoundingClientRect', {
        configurable: true, value: () => new app.dom.window.DOMRect(top ? 20 : 0, top, size, size),
      });
    }
    for (const type of ['mousedown', 'mousemove', 'mouseup']) {
      const point = type === 'mousedown' ? 10 : 200;
      canvas.dispatchEvent(new app.dom.window.MouseEvent(type, {
        bubbles: true, button: 0, buttons: type === 'mouseup' ? 0 : 1, clientX: point, clientY: point,
      }));
    }
  }

  it.each(['空白', '换选', '框选'])('点选中操作画布（%s）保留 A 的选择和输入，命中只交给 A', async gesture => {
    const draft = { ...note, steps: [note.steps[0], submission] };
    const app = await studio(draft);
    edit(app, 'A');
    enter(app, 'params.value', '编辑中');
    await beginPick(app, 'fill');
    const visibleInput = () => app.document.querySelector<HTMLInputElement>('[data-detail-open="true"] [data-edit-field="params.value"]');
    expect(visibleInput()?.value).toBe('编辑中');
    if (gesture === '空白') app.document.querySelector<HTMLElement>('.ui-shell-cfg-canvas')!.click();
    else if (gesture === '换选') card(app, 'send')!.click();
    else marquee(app);
    const selected = () => Array.from(app.document.querySelectorAll<HTMLElement>('[data-cfg-node][data-cfg-selected="true"]'),
      node => node.dataset.cfgNode);
    expect.soft(selected()).toEqual(['A']);
    expect.soft(visibleInput()?.value).toBe('编辑中');
    expect.soft(app.document.querySelector('[data-action="cancel-pick"]:enabled')).toBeTruthy();
    expect(app.requests.filter(r => r.method === 'cancelPick')).toHaveLength(0);
    const locator = { name: '重选收件栏', testId: 'recipients' };
    app.emit('pick', { locator, targetId: 'main' });
    await vi.waitFor(() => expect(app.document.querySelector('[data-pick-mode]')).toBeNull());
    expect(field(app, 'params.value').value).toBe('编辑中');
    expect((await app.exported()).steps).toEqual(draft.steps);
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([
      { ...note.steps[0], locator, target: 'main', params: { value: '编辑中' } }, submission,
    ]);
    expect(pickMethods(app)).toEqual(['startScopedPick', 'cancelPick']);
    expect(writes(app)).toEqual([]);
    if (gesture === '框选') {
      app.click('close-inspector');
      marquee(app);
      expect(selected()).toEqual(['A', 'send']);
    }
  });

  it.each(['关闭', 'Esc'])('点选中%s仅取消本次点选，迟到结果不入稿，原表单可重选并保存', async method => {
    const { app, flush } = await observedStudio(note);
    if (method === '关闭') insert(app, 'fill');
    else edit(app, 'A');
    enter(app, 'locator.css', '#typed');
    enter(app, 'params.value', '待取消');
    await beginPick(app, 'fill');
    if (method === '关闭') app.click('close-inspector');
    else escape(app);
    const calls = () => pickMethods(app);
    await vi.waitFor(() => {
      expect(calls()).toEqual(['startScopedPick', 'cancelPick']);
      expect(app.document.querySelector('[data-pick-mode]')).toBeNull();
    });
    app.emit('pick', { locator: { css: '#late' }, targetId: 'nested' });
    await flush();
    expect(app.document.querySelector('[data-detail-open="true"]')).toBeTruthy();
    expect(field(app, 'locator.css').value).toBe('#typed');
    expect(field(app, 'locator.testId').value).toBe(method === '关闭' ? '' : 'memo');
    expect(field(app, 'params.value').value).toBe('待取消');
    expect(calls()).toEqual(['startScopedPick', 'cancelPick']);
    expect((await app.exported()).steps).toEqual(note.steps);
    const locator = { css: '#current' };
    await pick(app, locator, 'main', 'fill');
    expect(field(app, 'locator.css').value).toBe(locator.css);
    expect(field(app, 'params.value').value).toBe('待取消');
    expect((await app.exported()).steps).toEqual(note.steps);
    app.click('save-edit');
    const selected = app.document.querySelectorAll<HTMLElement>('[data-cfg-node][data-cfg-selected="true"]');
    expect(selected).toHaveLength(1);
    const id = selected[0].dataset.cfgNode!;
    const changes = { target: 'main', locator, params: { value: '待取消' } };
    const saved: Script = await app.exported();
    if (method === '关闭') {
      expect(id).toMatch(/\S/);
      expect(id).not.toBe('A');
      expect(saved.steps).toEqual([...note.steps, {
        id, type: 'fill', source: 'manual', ...changes,
        control: { kind: 'sequence', name: expect.stringMatching(/填充|输入|填写/) },
      }]);
    } else {
      expect(id).toBe('A');
      expect(saved.steps).toEqual([{ ...note.steps[0], ...changes }]);
    }
    // A successful hit also releases the listener once.
    expect(calls()).toEqual(['startScopedPick', 'cancelPick', 'startScopedPick', 'cancelPick']);
    expect(writes(app)).toEqual([]);
  });

  it('分别点选动作与后置校验，清除旧对象的图片且保留独立定位', async () => {
    const oldImage = 'data:image/png;base64,' + readFileSync('test/fixtures/independent-png/blue-2x1-stored.png').toString('base64');
    const app = await studio({ ...scriptOf(submission), shots: { send: oldImage } });
    edit(app, 'send');
    expect((await app.exported()).shots.send).toBe(oldImage);
    const locator = { role: 'button', name: '再次提交', css: '#new' };
    await pick(app, locator, 'main', 'click');
    app.click('save-edit');
    const saved: Script = await app.exported();
    expect(saved.steps).toEqual([{ ...submission, locator }]);
    expect(saved.shots?.send?.split(',').at(-1)).not.toBe(oldImage.split(',').at(-1));
    expect(app.document.querySelector('[data-stage] img')?.getAttribute('src')).not.toBe(oldImage);
    const receipt = { css: '#updated-receipt', name: '新回执' };
    await pick(app, receipt, 'main', 'expect');
    app.click('save-edit');
    const expected = [{ ...submission, locator, expect: { ...submission.expect!, locator: receipt } }];
    expect((await app.exported()).steps).toEqual(expected);
    await replay(app, expected);
  });

  it.each([false, true])('跨界面点选不能改投另一个对象，保留手工修改（后置校验=%s）', async postcondition => {
    const app = await studio(scriptOf(submission));
    edit(app, 'send');
    enter(app, 'locator.name', '发送短信');
    const before = messages(app);
    await pick(app, { css: '#foreign' }, 'nested', postcondition ? 'expect' : 'click');
    expect([...messages(app)].filter(text => !before.has(text)).join(' ')).toMatch(/界面|页面|目标|窗口/);
    expect(field(app, 'locator.name').value).toBe('发送短信');
    expect((await app.exported()).steps).toEqual([submission]);
    app.click('save-edit');
    const expected = [{ ...submission, locator: { ...submission.locator, name: '发送短信' } }];
    expect((await app.exported()).steps).toEqual(expected);
    await replay(app, expected);
  });

  it.each([false, true])('业务子页拒绝主界面点选，说明纠正方法并允许在子页重选（后置校验=%s）', async postcondition => {
    const step = { ...submission, target: { frameText: '订单 028', timeoutMs: 7300 } };
    const app = await studio(scriptOf(step));
    await vi.waitFor(() => expect(app.document.querySelector('[data-target-select] option[value="main"]')).toBeTruthy());
    edit(app, step.id);
    const before = messages(app);
    await pick(app, { css: '#main-only', name: '主窗控件' }, 'main', postcondition ? 'expect' : 'click', step.target.frameText);
    const notice = [...messages(app)].filter(text => !before.has(text)).join(' ');
    expect.soft(notice).toMatch(/子页|子界面|业务|详情|主界面|主窗口|同一界面/);
    expect.soft(notice).toMatch(/请|重新|重选|切换|回到|另行|单独/);
    expect.soft(Array.from(app.document.querySelectorAll<HTMLInputElement>('[data-edit-field]'), f => f.value)).not.toContain('#main-only');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([step]);
    const locator = { css: '#inside-detail', name: '子页控件' };
    await pick(app, locator, 'temporary-child-028', postcondition ? 'expect' : 'click', step.target.frameText);
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([postcondition
      ? { ...step, expect: { ...step.expect!, locator } }
      : { ...step, locator }]);
    expect(writes(app)).toEqual([]);
  });

  it.each([false, true])('业务子页重新点选保留标识行、等待时限和另一定位（后置校验=%s）', async postcondition => {
    const step = { ...submission, target: { frameText: '订单 028', timeoutMs: 7300 } };
    const app = await studio(scriptOf(step));
    edit(app, step.id);
    const locator = postcondition ? { css: '#status', name: '新回执' } : { css: '#send-again', name: '补发' };
    await pick(app, locator, 'temporary-child-028', postcondition ? 'expect' : 'click', step.target.frameText);
    expect((await app.exported()).steps).toEqual([step]);
    app.click('save-edit');
    const expected = postcondition
      ? { ...step, expect: { ...step.expect!, locator } }
      : { ...step, locator };
    const saved: Script = await app.exported();
    expect(saved.steps).toEqual([expected]);
    expect(JSON.stringify(saved)).not.toContain('temporary-child-028');
    expect(app.requests.filter(r => ['screenshot', 'captureStepShot'].includes(r.method))).toEqual([]);
    expect(writes(app)).toEqual([]);
    const reopened = await studio(saved);
    await replay(reopened, [expected]);
  });

  it.each([true, false])('同一主界面保留所选步骤之后、分支内和稿尾的位置，实际执行只走命中分支（%s）', async accepted => {
    const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { name: '继续', testId: id } });
    const yes: Step = { id: 'yes', type: 'repeat', source: 'agent', control: { kind: 'sequence' }, children: [click('first'), click('next')] };
    const no: Step = { ...yes, id: 'no', children: [click('other')] };
    const route: Step = {
      id: 'route', type: 'repeat', target: 'main', source: 'agent', children: [yes, no],
      control: { kind: 'if', condition: { kind: 'exists', locator: { css: '#ready' } } },
    };
    const finish = { ...click('finish'), target: 'main' };
    const draft = { ...scriptOf(route), steps: [route, finish] };
    const app = await studio(draft);
    await vi.waitFor(() => expect(app.document.querySelector<HTMLSelectElement>('[data-target-select]')?.value).toBe('main'));
    function add(after: string, where: 'selected' | 'end', testId: string) {
      card(app, after)!.click();
      insert(app, 'hover', where);
      enter(app, 'locator.testId', testId);
      app.click('save-edit');
      app.click('close-inspector');
    }
    add('first', 'selected', 'middle');
    add('no', 'selected', 'fallback');
    add('first', 'end', 'last');
    const saved: Script = await app.exported();
    const hover = (testId: string) => expect.objectContaining({ type: 'hover', source: 'manual', locator: { testId } });
    expect(saved.steps).toEqual([{ ...route, children: [
      { ...yes, children: [click('first'), hover('middle'), click('next')] },
      { ...no, children: [click('other'), hover('fallback')] },
    ] }, finish, hover('last')]);
    const inserted = saved.steps[0].children![0].children![1];
    const fallback = saved.steps[0].children![1].children![1];
    expect(card(app, inserted.id)?.closest('[data-cfg-branch]')?.getAttribute('data-cfg-branch')).toBe('true');
    expect(card(app, fallback.id)?.closest('[data-cfg-branch]')?.getAttribute('data-cfg-branch')).toBe('false');
    expect(card(app, saved.steps[2].id)!.closest('[data-cfg-branch]')).toBeNull();
    expect(writes(app)).toEqual([]);

    const imported = await studio(saved);
    edit(imported, inserted.id);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { results, effects } = observePlayback(imported, { accepted, gate });
    try {
      await replay(imported, saved.steps);
      for (const action of ['insert', 'save-edit']) {
        expect(imported.document.querySelector('[data-action="' + action + '"]:enabled')).toBeNull();
      }
    } finally { release(); }
    await vi.waitFor(() => expect(imported.document.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(false));
    expect(results).toEqual([{ ok: true }]);
    expect(effects).toEqual([
      ['main', 'query', { css: '#ready' }],
      ...(accepted ? [
        ['main', 'click', { name: '继续', testId: 'first' }],
        ['main', 'hover', { testId: 'middle' }],
        ['main', 'click', { name: '继续', testId: 'next' }],
      ] : [
        ['main', 'click', { name: '继续', testId: 'other' }],
        ['main', 'hover', { testId: 'fallback' }],
      ]),
      ['main', 'click', { name: '继续', testId: 'finish' }],
      ['main', 'hover', { testId: 'last' }],
    ]);
    expect(card(imported, inserted.id)?.dataset.cfgStatus).toBe(accepted ? 'pass' : 'pending');
    expect(card(imported, fallback.id)?.dataset.cfgStatus).toBe(accepted ? 'pending' : 'pass');
    expect(card(imported, saved.steps[2].id)?.dataset.cfgStatus).toBe('pass');
    expect(writes(imported)).toHaveLength(1);
  });
});
