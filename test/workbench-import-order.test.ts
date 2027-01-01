import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { contractDom, testRoot } from './helpers/independent-ui-contract';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const image = (color: string) => 'data:image/png;base64,' + readFileSync(
  join(testRoot, 'test/fixtures/independent-png', color + '-2x1-stored.png'),
).toString('base64');
const red = image('red'), blue = image('blue');
const draft = (id: string, shot?: string): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: id },
  steps: [
    { id, type: 'click', source: 'agent', locator: { testId: id } },
    { id: 'shared', type: 'click', source: 'agent', locator: { testId: id + '-submit' } },
  ],
  ...(shot ? { shots: { shared: shot } } : {}),
});
const original = draft('original', blue), latest = draft('latest', blue);
const json = (value: unknown) => ({ name: 'orders.json', text: async () => JSON.stringify(value) });
const sidecarFile = (shot: string) => ({ ...json({ shots: { shared: shot } }), name: 'orders.shots.json' });

async function opened() {
  const app = await contractDom();
  onTestFinished(app.close);
  const alert = vi.spyOn(app.dom.window, 'alert').mockImplementation(() => {});
  const notices = () => [
    ...alert.mock.calls.map(args => String(args[0])),
    ...Array.from(app.document.querySelectorAll('[role="alert"], [aria-live], [data-banner], [data-import-notice]'))
      .filter(el => !el.closest('[hidden], [aria-hidden="true"]'))
      .map(el => el.textContent?.trim() ?? '').filter(Boolean),
  ];
  const waitForFailure = (before: string[], reason: string) => vi.waitFor(() => {
    const message = notices().filter(item => !before.includes(item)).join(' ');
    expect(message).toMatch(/导入.*失败|无法.*导入/);
    expect(message).toContain(reason);
  });
  let previousNames: string[] = [];
  function choose(...files: Pick<File, 'name' | 'text'>[]) {
    app.click('import');
    const input = app.document.querySelector<HTMLInputElement>('[data-import-file]')!;
    const names = files.map(file => file.name);
    if (names.length && names.length === previousNames.length && names.every((name, i) => name === previousNames[i])) {
      // 未清空的同一路径不会再次触发原生 change。先核实旧选择已释放，再模拟选定文件。
      expect(input.value, '重新选择 ' + names.join('、') + ' 前必须清空文件输入框').toBe('');
      expect(input.files?.length).toBe(0);
    }
    previousNames = names;
    // jsdom 的只读 files 不能直接装入测试文件。模拟原生 value 清空时同时释放文件列表。
    let selected = files;
    Object.defineProperties(input, {
      files: { configurable: true, get: () => selected },
      value: {
        configurable: true,
        get: () => selected.length ? 'C:\\fakepath\\' + selected[0].name : '',
        set(value: string) {
          if (value !== '') throw new Error('文件输入框只允许程序清空选择');
          selected = [];
        },
      },
    });
    input.dispatchEvent(new app.dom.window.Event('change', { bubbles: true }));
  }
  async function afterRefresh() {
    await new Promise<void>(done => setImmediate(done));
    await new Promise<void>(done => {
      if (typeof app.dom.window.requestAnimationFrame === 'function') app.dom.window.requestAnimationFrame(() => done());
      else setTimeout(done, 0);
    });
  }
  const card = (id: string) => app.document.querySelector<HTMLElement>('[data-cfg-node="' + id + '"]');
  async function checkCurrent(expected: Script) {
    for (const id of ['original', 'stale', 'latest', 'shared']) {
      expect.soft(Boolean(card(id)), '可见步骤 ' + id).toBe(expected.steps.some(step => step.id === id));
    }
    const exported: Script = await app.exported();
    expect.soft(exported).toMatchObject(expected);
    expect.soft(exported.shots ?? {}).toEqual(expected.shots ?? {});
  }
  async function check(expected: Script) {
    await checkCurrent(expected);
    // 导出后再跨一次页面刷新复核，避免只在迟到的文件回调更新画布之前读到旧状态。
    await afterRefresh();
    await checkCurrent(expected);
  }
  const waitForCard = (expected: Script) => vi.waitFor(() => expect(card(expected.steps[0].id)).toBeTruthy());
  const waitForDraft = async (expected: Script) => {
    await waitForCard(expected);
    await check(expected);
  };
  await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
  choose({ ...json(original), name: 'conditions.json' });
  await waitForDraft(original);

  async function hold(which: string) {
    let resolve!: (value: string) => void, reject!: (error: Error) => void;
    const pending = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
    const text = vi.fn(() => pending);
    const sidecar = which === '侧车';
    const contents = sidecar ? { shots: { shared: red } } : draft('stale', red);
    if (sidecar) choose(json(draft('stale')), { name: 'orders.shots.json', text });
    else choose({ name: 'orders.json', text });
    await vi.waitFor(() => expect(text).toHaveBeenCalled());
    return async (result: string) => {
      if (result === '读取异常') reject(new Error('文件被占用'));
      else resolve(result === '无效 JSON' ? '{' : JSON.stringify(contents));
      // 等待工作台拿到的 File.text() 真正结束，包括拒绝分支，然后让事件处理器刷新页面。
      await Promise.allSettled(text.mock.results.map(result => result.value));
      await afterRefresh();
    };
  }
  return { app, card, choose, hold, notices, check, waitForCard, waitForDraft, waitForFailure, emit: app.emit };
}

const changed = 'new-order-button';
const memo = '  配送前\n请联系收件人  ';

function beginChange(ui: Awaited<ReturnType<typeof opened>>, mode: '修改' | '新增') {
  const { app } = ui;
  if (mode === '修改') {
    ui.card('original')!.click();
    app.click('edit');
  } else {
    ui.card('shared')!.click();
    app.click('insert');
    app.document.querySelector<HTMLButtonElement>('[data-insert-type="fill"]')!.click();
  }
  for (const summary of app.document.querySelectorAll<HTMLElement>('[data-edit-area] details:not([open]) > summary')) {
    summary.click();
  }
  const expected = mode === '修改'
    ? [['locator.testId', changed]]
    : [['locator.testId', 'memo'], ['params.value', memo]];
  const checkInputs = () => {
    for (const [field, value] of expected) {
      const input = app.document.querySelector<HTMLInputElement>(`[data-edit-area] [data-edit-field="${field}"]`);
      expect(input?.value, '保留字段 ' + field).toBe(value);
      expect(input!.closest('[hidden],[inert],[aria-hidden="true"]')).toBeNull();
    }
  };
  for (const [field, value] of expected) app.set(field, value);
  checkInputs();
  return checkInputs;
}

async function confirmChange(ui: Awaited<ReturnType<typeof opened>>, mode: '修改' | '新增') {
  const { app } = ui;
  await ui.check(original);
  app.click('save-edit');
  const saved: Script = await app.exported();
  expect(saved.app).toEqual(original.app);
  expect(saved.shots?.shared).toBe(blue);
  expect(saved.steps).toEqual(mode === '修改' ? [
    { ...original.steps[0], locator: { testId: changed } }, original.steps[1],
  ] : [
    ...original.steps,
    expect.objectContaining({
      id: expect.stringMatching(/\S/), type: 'fill', source: 'manual', locator: { testId: 'memo' }, params: { value: memo },
    }),
  ]);
  expect(new Set(saved.steps.map(step => step.id)).size).toBe(saved.steps.length);
  expect(app.requests.filter(r => /^(playback|click|fill|select|hover|selectFile)$/.test(r.method))).toEqual([]);
}

it.each<{ which: string; mode: '修改' | '新增' }>([
  { which: '主文件', mode: '修改' }, { which: '侧车', mode: '修改' },
  { which: '主文件', mode: '新增' }, { which: '侧车', mode: '新增' },
])('读取$which时$mode动作，迟到的文件不得覆盖输入，保存后能重新导入', async ({ which, mode }) => {
  const ui = await opened();
  const finish = await ui.hold(which);
  const checkInputs = beginChange(ui, mode);
  await finish('成功');
  checkInputs();
  await confirmChange(ui, mode);
  const incoming = draft('stale', red);
  if (which === '侧车') ui.choose(json(draft('stale')), sidecarFile(red));
  else ui.choose(json(incoming));
  await ui.waitForDraft(incoming);
});

it('再次按同一步的编辑保留未确认的定位，确定时只更新原步骤一次', async () => {
  const ui = await opened();
  const { app } = ui;
  const checkInputs = beginChange(ui, '修改');
  for (let n = 0; n < 2; n++) {
    const edit = app.document.querySelector<HTMLButtonElement>('[data-action="edit"]');
    if (edit && edit.matches(':enabled') && !edit.closest('[hidden],[inert],[aria-hidden="true"]')) {
      app.click('edit');
    } else {
      // 若编辑中收起或禁用重复入口，用户仍须能在原字段上继续输入并确认。
      const input = app.document.querySelector<HTMLInputElement>(
        '[data-edit-area] [data-edit-field="locator.testId"]:enabled:not([readonly])',
      );
      expect(input, '当前步骤仍可继续修改').toBeTruthy();
      expect(input!.closest('details:not([open]),[hidden],[inert],[aria-hidden="true"]')).toBeNull();
      input!.focus();
      expect(app.document.activeElement).toBe(input);
      expect(input!.value).toBe(changed);
      const extended = input!.value + '-' + n;
      app.set('locator.testId', extended);
      expect(app.document.querySelector<HTMLInputElement>('[data-edit-field="locator.testId"]')!.value).toBe(extended);
      app.set('locator.testId', changed);
      expect(app.document.querySelector('[data-edit-area] [data-action="save-edit"]:enabled')).toBeTruthy();
    }
    checkInputs();
  }
  await confirmChange(ui, '修改');
});

it.each(['主文件', '侧车'])('%s读取异常时显示导入失败原因，保留原稿，随后能重选同名文件', async which => {
  const ui = await opened();
  const finish = await ui.hold(which);
  const before = ui.notices();
  await finish('读取异常');
  await ui.waitForFailure(before, '文件被占用');
  await ui.check(original);
  if (which === '侧车') {
    // 保持主文件路径及内容不变，只修好同一路径的配图。
    ui.choose(json(draft('stale')), sidecarFile(red));
    await ui.waitForDraft(draft('stale', red));
  } else {
    ui.choose(json(latest));
    await ui.waitForDraft(latest);
  }
});

it('侧车可读但 JSON 损坏时导入主稿，不沿用同名步骤旧图，修好同名侧车后能重选取得新图', async () => {
  const ui = await opened();
  const broken = await ui.hold('侧车');
  await broken('无效 JSON');
  // 两稿的 shared 对应不同订单。新主文件没有配图，不能继承原稿的蓝色截图。
  await ui.waitForDraft(draft('stale'));
  const repaired = await ui.hold('侧车');
  await repaired('成功');
  await ui.check(draft('stale', red));
});

it.each(['主文件', '侧车'])('空选择不取消正在读取的%s，随稿配图仍可导出', async which => {
  const ui = await opened();
  const finish = await ui.hold(which);
  ui.choose();
  await finish('成功');
  await ui.waitForDraft(draft('stale', red));
});

it.each([
  ['主文件', '成功'], ['主文件', '无效 JSON'], ['主文件', '读取异常'],
  ['侧车', '成功'], ['侧车', '无效 JSON'], ['侧车', '读取异常'],
])('旧%s迟到返回%s，不覆盖后选的同名文件或提示', async (which, result) => {
  const ui = await opened();
  const finish = await ui.hold(which);
  ui.choose(json(latest));
  await ui.waitForCard(latest);
  const before = ui.notices();
  await finish(result);
  expect.soft(ui.notices()).toEqual(before);
  await ui.check(latest);
  expect.soft(ui.notices()).toEqual(before);
});

it('后选的文件仍在读取时旧稿不得生效，后选文件无效时保留原稿和错误提示', async () => {
  const ui = await opened();
  const first = await ui.hold('侧车');
  const second = await ui.hold('主文件');
  const last = await ui.hold('主文件');
  const before = ui.notices();
  await second('成功');
  await ui.check(original);
  expect.soft(ui.notices()).toEqual(before);
  await last('无效 JSON');
  await ui.waitForFailure(before, 'JSON');
  const error = ui.notices();
  await first('读取异常');
  expect.soft(ui.notices()).toEqual(error);
  await ui.check(original);
});

it.each([
  ['load-script', '成功'], ['load-script', '读取异常'],
  ['session-state', '成功'], ['session-state', '读取异常'],
])('外部 %s 替换工作台脚本后，本地导入迟到返回%s不能覆盖新稿或提示', async (event, result) => {
  const ui = await opened();
  const finish = await ui.hold('主文件');
  // Agent-opened drafts may acquire missing screenshots, so give both steps a saved image.
  const remote = { ...latest, shots: { latest: blue, shared: blue } };
  if (event === 'load-script') ui.emit(event, remote);
  else ui.emit(event, {
    sessionId: 'owned-ui-contract', revision: 2, mode: 'idle', connected: true, connectedPort: 9123,
    targets: [{ id: 'main', type: 'page', title: '订单' }], script: remote,
  });
  await ui.waitForCard(remote);
  const before = ui.notices();
  await finish(result);
  expect.soft(ui.notices()).toEqual(before);
  await ui.check(remote);
  expect.soft(ui.notices()).toEqual(before);
});
