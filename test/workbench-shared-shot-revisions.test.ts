import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { SharedRun } from '../src/session/shared-state';
import type { TargetInfo } from '../src/cdp/adapter';
import type { Script } from '../src/types/step';
import { contractDom, testRoot } from './helpers/independent-ui-contract';

const png = (color: string) => readFileSync(join(testRoot, `test/fixtures/independent-png/${color}-2x1-stored.png`)).toString('base64');
const red = png('red'), blue = png('blue');
const dataUrl = (base64: string) => `data:image/png;base64,${base64}`;
const script = (value = '付款完成'): Script => ({
  schema: 'electron-auto-test/step/v1', app: { name: '付款验收' },
  steps: [
    { id: 'open', type: 'click', source: 'agent', locator: { testId: 'order' } },
    { id: 'approval', type: 'waitUntil', source: 'agent', params: { assertion: { kind: 'textContains', value } } },
  ],
});

type App = Awaited<ReturnType<typeof contractDom>>;
const close: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of close.splice(0)) await cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function publish(app: App, revision: number, script: Script, run?: SharedRun) {
  app.emit('session-state', {
    sessionId: 'owned-ui-contract', connected: true, mode: 'idle', revision, script, run,
    targets: [{ id: 'main', type: 'page', title: '订单窗口' }],
  });
}

async function opened(initial = script(), run?: SharedRun) {
  const app = await contractDom();
  close.push(app.close);
  await vi.waitFor(() => expect(app.requests.some(request => request.method === 'listTargets')).toBe(true));
  publish(app, 2, initial, run);
  await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="approval"]')).toBeTruthy());
  return app;
}

it('同一空闲稿补上截图时保留当前编辑、焦点和原稿，保存后导出新值', async () => {
  const app = await opened({ ...script(), shots: { approval: dataUrl(red) } });
  (app.document.querySelector('[data-cfg-node="approval"]') as HTMLElement).click();
  app.click('edit');
  const field = () => app.document.querySelector<HTMLInputElement>('[data-edit-field="assertion.value"]');
  const draft = '  待人工复核  ';
  app.set('assertion.value', draft);
  expect((await app.exported()).shots.approval).toBe(dataUrl(red));
  field()!.focus();
  publish(app, 3, { ...script(), shots: { approval: dataUrl(blue) } });
  await vi.waitFor(async () => expect((await app.exported()).shots.approval).toBe(dataUrl(blue)));
  expect.soft(app.document.querySelector('[data-stage][data-preview-step="approval"] img')?.getAttribute('src')).toBe(dataUrl(blue));
  expect.soft(field()?.value).toBe(draft);
  expect.soft(app.document.activeElement === field()).toBe(true);
  expect((await app.exported()).steps).toEqual(script().steps);
  app.click('save-edit');
  expect((await app.exported()).steps[1].params.assertion.value).toBe(draft);
}, 15_000);

it('同一失败运行的后续快照补上已通过步骤的图，保留失败标记、原因和失败现场', async () => {
  const run: SharedRun = {
    id: 'payment-run', kind: 'script', status: 'failed', steps: { open: 'pass', approval: 'fail' },
    error: '等待支付超时', result: { ok: false, failedStepId: 'approval', error: '等待支付超时' },
    failure: { stepId: 'approval', pngBase64: red, error: '整页判断无元素框' },
  };
  const app = await opened(script(), run);
  const status = () => app.document.querySelector('[data-cfg-node="approval"]')?.getAttribute('data-cfg-status');
  const notice = () => app.document.querySelector('[data-run-notice]')?.textContent ?? '';
  const stage = () => app.document.querySelector('[data-stage][data-preview-step="approval"][data-failure-capture="ready"]');
  const sceneImage = () => stage()?.querySelector('img')?.getAttribute('src');
  expect(status()).toBe('fail');
  expect(notice()).toContain(run.error);
  expect(sceneImage()).toBe(dataUrl(red));
  publish(app, 3, { ...script(), shots: { open: dataUrl(blue), approval: dataUrl(blue) } }, run);
  await vi.waitFor(async () => expect((await app.exported()).shots.open).toBe(dataUrl(blue)));
  expect.soft(status()).toBe('fail');
  expect.soft(notice()).toContain(run.error);
  expect.soft(sceneImage()).toBe(dataUrl(red));
  expect(stage()?.querySelector('[data-scene-notice]')?.textContent ?? '').toContain(run.failure!.error);
}, 15_000);

it('步骤 ID 相同但判断条件已变时，工作台切换为新稿', async () => {
  const app = await opened();
  (app.document.querySelector('[data-cfg-node="approval"]') as HTMLElement).click();
  app.click('edit');
  app.set('assertion.value', '旧稿未保存的编辑');
  const replacement = script('退款完成');
  publish(app, 3, replacement);
  await vi.waitFor(async () => expect((await app.exported()).steps).toEqual(replacement.steps));
  (app.document.querySelector('[data-cfg-node="approval"]') as HTMLElement).click();
  app.click('edit');
  expect(app.document.querySelector<HTMLInputElement>('[data-edit-field="assertion.value"]')?.value).toBe('退款完成');
}, 15_000);

it('导入的旧图不能冒充本次成功点击的缺失配图', async () => {
  const app = await contractDom();
  close.push(app.close);
  await vi.waitFor(() => expect(app.requests.some(r => r.method === 'listTargets')).toBe(true));
  const initial = { ...script(), shots: { open: dataUrl(red), approval: dataUrl(blue) } };
  app.import(initial);
  const selectOpen = () => (app.document.querySelector('[data-cfg-node="open"]') as HTMLElement).click();
  await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="open"]')).toBeTruthy());
  selectOpen();
  const image = () => app.document.querySelector('[data-stage][data-preview-step="open"] img')?.getAttribute('src');
  expect(image()).toBe(dataUrl(red));
  app.setPlaybackHandler(async input => {
    const run: SharedRun = { id: 'fresh-run', kind: 'script', status: 'running', steps: {} };
    app.emit('session-state', { sessionId: 'owned-ui-contract', connected: true, mode: 'running', revision: 2,
      targets: [{ id: 'main', type: 'page', title: '订单窗口' }], script: input, run });
    publish(app, 3, { ...input, shots: { approval: dataUrl(blue) } }, {
      ...run, status: 'passed', steps: { open: 'pass', approval: 'pass' }, result: { ok: true }, error: '点击配图不可用',
    });
    return { ok: true };
  });
  app.click('run-all');
  await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="open"]')?.getAttribute('data-cfg-status')).toBe('pass'));
  selectOpen();
  expect.soft(image()).toBeUndefined();
  expect((await app.exported()).shots?.open).toBeUndefined();
  expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(1);
}, 15_000);

it('已连接时 Agent 打开共享稿，当前页补图有可见来源提示', async () => {
  const app = await contractDom();
  close.push(app.close);
  await vi.waitFor(() => expect(app.requests.some(r => r.method === 'listTargets')).toBe(true));
  const draft = script();
  draft.steps = [draft.steps[0]];
  app.emit('load-script', draft);
  publish(app, 2, draft);
  const button = () => app.document.querySelector<HTMLElement>('[data-cfg-node="open"]');
  await vi.waitFor(() => expect(button()).toBeTruthy());
  button()!.click();
  await vi.waitFor(() => expect(app.document.querySelector('[data-stage] img')?.getAttribute('src')).toBe(dataUrl(red)));
  expect(app.document.querySelector('.ui-shell-stage-wrap')?.textContent)
    .toMatch(/补拍|补图|当前(?:页面|界面|画面|观察)|来源未确认|来源不明/);
  expect(app.requests.filter(r => r.method === 'captureStepShot').map(r => r.args[0].highlight))
    .toEqual([draft.steps[0].locator]);
  expect(app.requests.filter(r => r.method === 'screenshot')).toHaveLength(0);
  expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(0);
}, 15_000);

it('文件导入只使用随稿配图，运行中的已有图保留来源提示', async () => {
  const app = await contractDom();
  close.push(app.close);
  await vi.waitFor(() => expect(app.requests.some(r => r.method === 'listTargets')).toBe(true));
  app.import({ ...script(), shots: { open: dataUrl(blue) } });
  const select = (id: string) => (app.document.querySelector(`[data-cfg-node="${id}"]`) as HTMLElement).click();
  const image = () => app.document.querySelector('[data-stage] img')?.getAttribute('src');
  const caption = () => app.document.querySelector('.ui-shell-stage-wrap')?.textContent ?? '';
  await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="open"]')).toBeTruthy());
  select('open');
  expect(image()).toBe(dataUrl(blue));
  expect.soft(caption()).toMatch(/导入|文件|随稿|来源未确认|来源不明/);
  select('approval');
  expect(image()).toBeUndefined();
  expect((await app.exported()).shots).toEqual({ open: dataUrl(blue) });
  expect(app.requests.filter(r => ['screenshot', 'captureStepShot'].includes(r.method))).toHaveLength(0);

  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  app.setPlaybackHandler(async input => {
    const run: SharedRun = { id: 'next-run', kind: 'script', status: 'running', steps: { open: 'running' } };
    app.emit('session-state', { sessionId: 'owned-ui-contract', revision: 2, connected: true, mode: 'running',
      targets: [{ id: 'main', type: 'page', title: '订单窗口' }], script: input, run });
    app.emit('step-progress', { runId: run.id, stepId: 'open', status: 'running' });
    await held;
    publish(app, 3, { ...input, shots: { open: dataUrl(red) } }, {
      ...run, status: 'passed', steps: { open: 'pass', approval: 'pass' }, result: { ok: true },
    });
    return { ok: true };
  });
  try {
    app.click('run-all');
    await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="open"]')?.getAttribute('data-cfg-status')).toBe('running'));
    expect(image()).toBe(dataUrl(blue));
    expect(caption()).toMatch(/导入|文件|随稿|上次|此前|历史|已有配图|尚未收到|尚未取得|等待本[轮次]|本[轮次].*待/);
  } finally {
    finish();
    await vi.waitFor(() => expect(app.document.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(false));
  }
}, 15_000);

it('重开工作台先恢复已通过但缺图的点击，连接完成后导出仍缺图', async () => {
  let reply!: (targets: TargetInfo[]) => void;
  const listedTargets = new Promise<TargetInfo[]>(resolve => { reply = resolve; });
  const app = await contractDom(2, undefined, { listedTargets });
  close.push(app.close);
  try {
    await vi.waitFor(() => expect(app.requests.some(r => r.method === 'listTargets')).toBe(true));
    const initial = script();
    initial.steps = initial.steps.filter(step => step.id === 'open');
    publish(app, 2, initial, {
      id: 'completed-before-refresh', kind: 'script', status: 'passed',
      steps: { open: 'pass' }, result: { ok: true }, error: '点击配图缺失',
    });
    const button = () => app.document.querySelector<HTMLElement>('[data-cfg-node="open"]');
    await vi.waitFor(() => expect(button()?.getAttribute('data-cfg-status')).toBe('pass'));
    button()!.click();
    expect(app.document.querySelector('[data-stage] img')).toBeNull();
    reply([{ id: 'main', type: 'page', title: '订单' }, { id: 'late-list', type: 'page', title: '账单' }]);
    await vi.waitFor(() => expect(app.document.querySelector('[data-target-select] option[value="late-list"]')).toBeTruthy());
    expect.soft((await app.exported()).shots?.open).toBeUndefined();
    expect.soft(app.document.querySelector('[data-stage] img')).toBeNull();
    expect(app.requests.filter(r => ['screenshot', 'captureStepShot'].includes(r.method))).toHaveLength(0);
    expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(0);
  } finally { reply([]); }
}, 15_000);
