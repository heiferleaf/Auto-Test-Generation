import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { runCli } from '../src/cli';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import type { RunSceneOptions } from '../src/session/kernel-adapter';
import type { Assertion, Locator, Script, Step } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { exposeIndependentDom, independentDom } from './helpers/independent-dom';

const png = (file: string) => readFileSync(`test/fixtures/independent-png/${file}.png`);
const host = png('red-2x1-stored'), guest = png('blue-2x1-stored'), historical = png('red-1x2-stored');
const dataUrl = (bytes: Buffer) => 'data:image/png;base64,' + bytes.toString('base64');
const button = { role: 'button', name: '查看订单' };
const receipt = { css: '#receipt' };
const stale = { css: '#old-filter' };
const script = (steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps });
const action: Step = { id: 'open', type: 'click', source: 'agent', locator: button };
const end: Step = { ...action, id: 'details', target: 'details-pane' };

let bundle: string;
beforeAll(async () => {
  const result = await build({ entryPoints: ['src/ui/app.ts'], bundle: true, platform: 'browser', write: false });
  bundle = result.outputFiles[0].text;
});
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.unstubAllGlobals();
});

// Only the renderer is simulated. The app and the Agent use separate sockets into the same bridge.
async function workbench(twoWindows = false, device: {
  screenshot?: (photo: RunSceneOptions) => Promise<Buffer>;
  wait?: BridgeAdapter['wait'];
} = {}) {
  const targets = [
    { id: 'orders', type: 'page', title: '订单', isMain: true },
    { id: 'details-pane', type: 'webview', title: '详情' },
  ];
  if (twoWindows) targets.push({ id: 'other', type: 'page', title: '第二份订单' });
  let observed = 'orders';
  const photos: RunSceneOptions[] = [];
  const highlighted: RunSceneOptions[] = [];
  const clicked: Locator[] = [];
  const regions: Locator[] = [];
  const select = (id: string) => {
    if (!targets.some(target => target.id === id)) throw new Error('Unknown renderer ' + id);
    observed = id;
  };
  const unexpected = () => { throw new Error('Unexpected device operation'); };
  const capture = async ({ target = observed, highlight }: RunSceneOptions = {}) => {
    photos.push({ target, highlight });
    if (device.screenshot) return device.screenshot({ target, highlight });
    if (target === 'orders') return host;
    if (target === 'details-pane') return guest;
    throw new Error('Unavailable renderer ' + target);
  };
  const adapter: BridgeAdapter = {
    connect: async () => {}, disconnect: async () => {},
    getConnectionState: () => ({ connected: true, connectedPort: 9222 }),
    listTargets: () => targets, selectTarget: select,
    snapshot: async () => [{ ...button, text: observed }],
    snapshotTarget: async id => { select(id); return adapter.snapshot(); },
    screenshot: capture,
    captureRunScene: async (options, framing) => {
      if (framing === 'required' || framing === 'editor') {
        const { target, highlight } = options ?? {};
        if (!highlight || !targets.some(t => t.id === target)) throw new Error('Missing highlight or target');
        highlighted.push({ target, highlight });
      }
      return capture(options);
    },
    captureClickScene: (highlight, target) => capture({ highlight, target }),
    locateVisual: async locator => {
      regions.push(locator);
      return { x: 0, y: 0, width: 1, height: 1, visible: true, inViewport: true };
    },
    click: async locator => { clicked.push(locator); },
    query: async locator => locator.css === receipt.css ? { visible: true } : null,
    eval: async code => {
      if (code === 'document.title') return '订单';
      if (code === 'location.href') return 'app://orders/list';
      throw new Error('Unexpected evaluation ' + code);
    },
    readExpression: async code => {
      if (code === 'true' || code === 'false') return code === 'true';
      throw new Error('Unexpected expression ' + code);
    },
    playback: (draft, onStep, fromStepId) => runCli({ script: draft, adapter, onStep, fromStepId }),
    fill: unexpected, hover: unexpected, select: unexpected, wait: device.wait ?? (async () => {}), startRecording: unexpected,
    stopRecording: unexpected, startPick: unexpected, cancelPick: unexpected,
  };
  const server = createServer();
  const bridge = attachKernelBridge(server, 9222, adapter);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test socket');
  const url = `http://127.0.0.1:${address.port}/`;
  const agent = createLiveSession(undefined, { workbenchUrl: url });
  const dom = independentDom(readFileSync('src/ui/index.html', 'utf8'), url);
  cleanup.push(async () => {
    await agent.dispose();
    await bridge.close();
    dom.window.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  exposeIndependentDom(dom);
  dom.window.WebSocket = WebSocket;
  dom.window.eval(bundle);
  const doc = dom.window.document as Document;
  const control = (name: string) => doc.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!;
  const card = (id: string) => doc.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`)!;
  const preview = (id: string) => {
    card(id).click();
    const stage = doc.querySelector(`[data-stage][data-preview-step="${id}"]`)!;
    return stage.querySelector('img')?.getAttribute('src');
  };
  await vi.waitFor(() => expect(control('toggle-record')?.disabled).toBe(false));
  const call = (name: string, args = {}) => dispatchTool(name, args, agent);
  const open = async (draft: Script) => {
    expect(await call('script.open', { script: draft })).toMatchObject({ ok: true, data: { opened: true } });
    await vi.waitFor(() => expect(card(draft.steps[0].id)).toBeTruthy());
  };
  const renameSelected = (name: string) => {
    control('edit').click();
    const field = doc.querySelector<HTMLInputElement>('[data-edit-field="locator.name"]')!;
    field.value = name;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    control('save-edit').click();
  };
  // Export is a user-observable barrier for the capture initiated by saving the edit.
  const exported = async (): Promise<Script> => {
    const downloads: Blob[] = [];
    window.Blob = Blob;
    window.URL.createObjectURL = blob => { downloads.push(blob as Blob); return 'blob:orders'; };
    window.URL.revokeObjectURL = () => {};
    window.HTMLAnchorElement.prototype.click = () => {};
    control('export').click();
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
    return JSON.parse(await downloads[0].text());
  };
  return { call, open, photos, highlighted, clicked, regions, doc, control, preview, card, renameSelected, exported, state: bridge.getState };
}

it.each([false, true])('Agent 补图和保存编辑使用步骤归属，观察仍留在详情页，双主窗口=%s', async two => {
  const app = await workbench(two);
  expect(await app.call('page.snapshot', { targetId: end.target })).toMatchObject({
    ok: true, data: [{ ...button, text: end.target }],
  });
  const edit = { ...action, id: 'edit' };
  const bound = { ...action, id: 'host', target: 'orders' };
  const original = script([action, edit, bound, end]);
  await app.open({ ...original, shots: { edit: dataUrl(historical) } });
  // The explicit last step is a completion marker even when the first one must stay empty.
  await vi.waitFor(() => expect(app.preview(end.id)).toBe(dataUrl(guest)));
  expect.soft(app.preview(bound.id)).toBe(dataUrl(host));
  expect.soft(app.preview(action.id)).toBe(two ? undefined : dataUrl(host));
  expect.soft(app.card(action.id).dataset.cfgStatus).toBe('pending');
  expect(app.preview(edit.id)).toBe(dataUrl(historical));
  app.renameSelected('审核订单');
  await vi.waitFor(() => expect(app.card(edit.id).textContent).toContain('审核订单'));
  const exported = await app.exported();
  expect.soft(exported.shots?.[edit.id]).toBe(two ? undefined : dataUrl(host));
  expect.soft(app.preview(edit.id)).toBe(two ? undefined : dataUrl(host));
  expect(exported.steps.map(step => step.target)).toEqual([undefined, undefined, bound.target, end.target]);
  expect.soft(app.photos).toEqual([
    ...(two ? [] : [{ target: 'orders', highlight: button }]),
    { target: bound.target, highlight: button },
    { target: end.target, highlight: button },
    ...(two ? [] : [{ target: 'orders', highlight: { ...button, name: '审核订单' } }]),
  ]);
  expect(app.highlighted).toEqual(app.photos);
  expect(app.state().run).toBeUndefined();
  expect(app.clicked).toEqual([]);
  expect(await app.call('page.screenshot')).toMatchObject({ ok: true, data: { pngBase64: guest.toString('base64') } });
});

function gate() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  return { held, release };
}

it('首步补图尚未返回时改名并保存，旧定位的配图不能覆盖新稿，其余步骤仍有图', async () => {
  const first = gate(), remaining = gate();
  const edit = { ...action, id: 'edit', locator: { ...button, name: '旧订单' } };
  const current = png('red-half-alpha-2x1');
  const app = await workbench(false, {
    screenshot: async ({ target, highlight }) => {
      if (target === 'orders' && highlight?.name === button.name) {
        await first.held;
        return host;
      }
      // Saving and the original backfill can request different objects in the same window.
      await remaining.held;
      if (target === end.target) return guest;
      if (highlight?.name === '旧订单') return historical;
      if (highlight?.name === '新订单') return current;
      throw new Error('Unknown order');
    },
  });
  try {
    await app.open(script([action, edit, end]));
    await vi.waitFor(() => expect(app.photos.some(photo => photo.highlight?.name === button.name)).toBe(true));
    app.card(edit.id).click();
    app.renameSelected('新订单');
    expect(app.card(edit.id).textContent).toContain('新订单');
    first.release();
    await vi.waitFor(() => expect(app.card(action.id).dataset.cfgShot).toBe('has'));
    remaining.release();
    await vi.waitFor(() => expect(app.preview(end.id)).toBe(dataUrl(guest)));
    const exported = await app.exported();
    expect(exported.steps[1].locator?.name).toBe('新订单');
    expect.soft(exported.shots).toEqual({ open: dataUrl(host), edit: dataUrl(current), details: dataUrl(guest) });
    expect(app.preview(edit.id)).toBe(dataUrl(current));
    expect(app.clicked).toEqual([]);
  } finally {
    first.release();
    remaining.release();
  }
});

it.each(['已返回', '请求中'])('删除第二步后导出仅包含保留的步骤与配图，第二步截图%s', async timing => {
  const photo = gate();
  const middle = { ...action, id: 'middle', locator: { ...button, name: '查看私密备注' } };
  const app = await workbench(false, {
    screenshot: async ({ target, highlight }) => {
      if (highlight?.name === middle.locator.name) {
        await photo.held;
        return historical;
      }
      return target === end.target ? guest : host;
    },
  });
  try {
    await app.open(script([action, middle, end]));
    await vi.waitFor(() => expect(app.photos.some(item => item.highlight?.name === middle.locator.name)).toBe(true));
    if (timing === '已返回') {
      photo.release();
      await vi.waitFor(() => expect(app.preview(middle.id)).toBe(dataUrl(historical)));
    } else {
      expect(app.preview(middle.id)).toBeUndefined();
    }
    app.control('edit').click();
    app.control('remove').click();
    expect(app.card(middle.id)).toBeNull();
    photo.release();
    // Wait for the remaining draft to finish, including any late response for the removed step.
    await vi.waitFor(() => expect(app.preview(end.id)).toBe(dataUrl(guest)));
    expect(app.preview(action.id)).toBe(dataUrl(host));
    const exported = await app.exported();
    expect(exported.steps.map(step => step.id)).toEqual([action.id, end.id]);
    expect(exported.shots).toEqual({ open: dataUrl(host), details: dataUrl(guest) });
  } finally {
    photo.release();
  }
});

it('工作台运行纯计时时不触发截图，执行中和完成后都没有配图', async () => {
  const timer = gate();
  const wait = vi.fn(() => timer.held);
  const app = await workbench(false, { wait });
  await app.open(script([{ id: 'pause', type: 'wait', source: 'agent', params: { durationMs: 250 } }]));
  expect(app.preview('pause')).toBeUndefined();
  app.control('run-all').click();
  try {
    await vi.waitFor(() => expect(app.card('pause').dataset.cfgStatus).toBe('running'));
    expect(wait).toHaveBeenCalledTimes(1);
    expect.soft(app.photos).toEqual([]);
    expect.soft(app.doc.querySelector('[data-stage] img')).toBeNull();
  } finally {
    timer.release();
  }
  await vi.waitFor(() => expect(app.card('pause').dataset.cfgStatus).toBe('pass'));
  expect.soft(app.photos).toEqual([]);
  expect(app.preview('pause')).toBeUndefined();
  expect(app.state().script?.shots?.pause).toBeUndefined();
});

const checks: Assertion[] = [
  { kind: 'titleIs', value: '订单', locator: stale },
  { kind: 'urlMatches', value: 'orders/list', locator: stale },
  { kind: 'expr', value: 'true', locator: stale },
];
const conditions = checks.flatMap((condition): Step[] => [
  { id: 'assert-' + condition.kind, type: 'assert', target: 'orders', source: 'agent', expect: condition },
  { id: 'wait-' + condition.kind, type: 'waitUntil', target: 'orders', source: 'agent',
    params: { assertion: condition, timeoutMs: 0 } },
]);

it('当前补图和运行中的预览不框整页条件的旧控件，保留元素条件与带后置检查的动作框', async () => {
  const app = await workbench();
  const element: Assertion = { kind: 'visible', locator: receipt };
  const draft = script([
    ...conditions,
    { id: 'pause', source: 'agent', type: 'wait', params: { durationMs: 1 } },
    { id: 'receipt', source: 'agent', type: 'assert', target: 'orders', expect: element },
    { ...action, target: 'orders', expect: element },
  ]);
  await app.open(draft);
  await vi.waitFor(() => expect(app.preview(action.id)).toBe(dataUrl(host)));
  expect.soft(app.photos.map(photo => photo.highlight)).toEqual([...conditions.map(() => undefined), receipt, button]);
  for (const step of conditions) expect(app.preview(step.id)).toBe(dataUrl(host));
  expect(app.preview('pause')).toBeUndefined();
  expect(app.clicked).toEqual([]);

  app.photos.length = 0;
  app.control('run-all').click();
  await vi.waitFor(() => expect(app.card(action.id).dataset.cfgStatus).toBe('pass'));
  expect(app.state().run?.status).toBe('passed');
  expect(app.clicked).toEqual([button]);
  expect.soft(app.photos.some(photo => photo.highlight?.css === stale.css)).toBe(false);
  expect(app.photos.map(photo => photo.highlight)).toContainEqual(receipt);
  expect(app.photos.map(photo => photo.highlight)).toContainEqual(button);
  for (const step of conditions) expect(app.state().script?.shots?.[step.id]).toBe(dataUrl(host));
  expect(app.state().script?.shots?.pause).toBeUndefined();
});

it('Agent 执行成功的整页判断配图不框旧控件，失败现场也不查询该控件', async () => {
  const app = await workbench();
  const result = await app.call('actions.execute_steps', { script: script(conditions) });
  expect(result).toMatchObject({ ok: true, data: { ok: true } });
  expect.soft(app.photos).toEqual(conditions.map(() => ({ target: 'orders' })));
  app.photos.length = 0;
  for (const step of conditions) {
    const bad = { ...(step.expect ?? step.params!.assertion!), value: 'false' };
    const failing = step.type === 'assert' ? { ...step, expect: bad }
      : { ...step, params: { ...step.params, assertion: bad } };
    const failure = await app.call('actions.execute_steps', { script: script([failing]) });
    expect(failure).toMatchObject({ ok: true, data: { ok: false, failedStepId: step.id } });
    const scene = app.state().run?.failure;
    expect(scene?.pngBase64).toBe(host.toString('base64'));
    expect(scene?.rect).toBeUndefined();
  }
  expect(app.photos).toEqual(conditions.map(() => ({ target: 'orders' })));
  expect(app.regions).toEqual([]);
});

it.each([false, true])('导入配图后改定位并删步，首步失败不恢复后续旧图，双主窗口=%s', async two => {
  const app = await workbench(two);
  const submit = { role: 'button', name: '提交订单' };
  const first: Step = { ...action, target: 'orders', locator: submit, expect: { kind: 'titleIs', value: '提交成功' } };
  const edit = { ...action, id: 'edit', locator: { ...button, name: '旧记录' } };
  const removed = { ...action, id: 'removed', locator: { ...button, name: '私密备注' } };
  const imported = {
    ...script([first, edit, removed, end]),
    shots: {
      open: dataUrl(png('red-2x1-deflated')), edit: dataUrl(historical),
      removed: dataUrl(png('red-half-alpha-2x1')), details: dataUrl(guest),
    },
  };
  app.control('import').click();
  const input = app.doc.querySelector<HTMLInputElement>('[data-import-file]')!;
  Object.defineProperty(input, 'files', { value: [{ name: 'orders.json', text: async () => JSON.stringify(imported) }] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await vi.waitFor(() => expect(app.card(edit.id)).toBeTruthy());
  expect(app.preview(edit.id)).toBe(imported.shots.edit);
  app.renameSelected('新记录');
  expect(app.preview(removed.id)).toBe(imported.shots.removed);
  app.control('edit').click();
  app.control('remove').click();

  const updated = two ? undefined : dataUrl(host);
  const checkDraft = (draft: Script) => {
    expect.soft(draft.steps.map(step => step.id)).toEqual([first.id, edit.id, end.id]);
    expect.soft(draft.steps[1].locator?.name).toBe('新记录');
    expect.soft(draft.shots?.edit).toBe(updated);
    expect.soft(draft.shots?.removed).toBeUndefined();
    expect.soft(draft.shots?.details).toBe(imported.shots.details);
  };
  checkDraft(await app.exported());

  // Observe the submitted JSON before the shared session starts replacing executed steps' images.
  const wire = vi.spyOn(WebSocket.prototype, 'send');
  try {
    app.control('run-all').click();
    await vi.waitFor(() => {
      expect(app.card(first.id).dataset.cfgStatus).toBe('fail');
      expect(app.control('run-all').disabled).toBe(false);
    });
    const runs = wire.mock.calls.flatMap(([raw]) => {
      if (typeof raw !== 'string') return [];
      const message = JSON.parse(raw);
      return message.method === 'playback' ? [message.args[0] as Script] : [];
    });
    expect(runs).toHaveLength(1);
    checkDraft(runs[0]);
  } finally {
    wire.mockRestore();
  }

  expect(app.state().run).toMatchObject({ status: 'failed', result: { ok: false, failedStepId: first.id } });
  expect(app.state().run?.steps).toEqual({ open: 'fail' });
  checkDraft(app.state().script!);
  expect(app.card(edit.id).dataset.cfgStatus).toBe('pending');
  expect.soft(app.preview(edit.id)).toBe(updated);
  expect(app.preview(end.id)).toBe(imported.shots.details);
  checkDraft(await app.exported());
  expect(app.clicked).toEqual([submit]);
});
