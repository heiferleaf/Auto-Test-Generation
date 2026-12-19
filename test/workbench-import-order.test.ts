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
  function choose(...files: Pick<File, 'name' | 'text'>[]) {
    app.click('import');
    const input = app.document.querySelector<HTMLInputElement>('[data-import-file]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: files });
    input.dispatchEvent(new app.dom.window.Event('change', { bubbles: true }));
  }
  const card = (id: string) => app.document.querySelector('[data-cfg-node="' + id + '"]');
  async function check(expected: Script) {
    for (const id of ['original', 'stale', 'latest', 'shared']) {
      expect.soft(Boolean(card(id)), '可见步骤 ' + id).toBe(expected.steps.some(step => step.id === id));
    }
    const exported: Script = await app.exported();
    expect.soft(exported).toMatchObject(expected);
    expect.soft(exported.shots).toEqual(expected.shots);
  }
  const waitForCard = (expected: Script) => vi.waitFor(() => expect(card(expected.steps[0].id)).toBeTruthy());
  const waitForDraft = async (expected: Script) => {
    await waitForCard(expected);
    await check(expected);
  };
  await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
  app.import(original);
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
      // Let the File.text() continuations finish before inspecting an unchanged draft.
      await new Promise<void>(done => setImmediate(done));
    };
  }
  return { choose, hold, notices, check, waitForCard, waitForDraft, waitForFailure, emit: app.emit };
}

it.each(['主文件', '侧车'])('%s读取异常时显示导入失败原因，保留原稿，随后能重选同名文件', async which => {
  const ui = await opened();
  const finish = await ui.hold(which);
  const before = ui.notices();
  await finish('读取异常');
  await ui.check(original);
  await ui.waitForFailure(before, '文件被占用');
  ui.choose(json(latest));
  await ui.waitForDraft(latest);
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
  ['侧车', '成功'], ['侧车', '读取异常'],
])('旧%s迟到返回%s，不覆盖后选的同名文件或提示', async (which, result) => {
  const ui = await opened();
  const finish = await ui.hold(which);
  ui.choose(json(latest));
  await ui.waitForCard(latest);
  const before = ui.notices();
  await finish(result);
  expect.soft(ui.notices()).toEqual(before);
  await ui.check(latest);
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
});
