// @vitest-environment jsdom
import { PNG } from 'pngjs';
import { afterEach, expect, it, vi } from 'vitest';
import type { Script, Step } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

const id = '76bcad63-4511-47f9-b4a4-dc800948452d';
const url = '/?preview=1#' + id;
const card = (key: string) => document.querySelector<HTMLElement>(`[data-cfg-node="${key}"]`);
const stage = () => document.querySelector<HTMLElement>('[data-stage]')!;
const image = () => stage().querySelector('img');
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

// The file already contains the border. The viewer must preserve the exact saved pixels.
function picture(left: number) {
  const png = new PNG({ width: 36, height: 16 });
  png.data.fill(255);
  for (let x = 0; x < 12; x++) for (let y = 0; y < 12; y++) {
    if (x === 0 || x === 11 || y === 0 || y === 11) png.data.writeUInt32BE(0xff0000ff, 4 * ((y + 2) * 36 + x + left));
  }
  return 'data:image/png;base64,' + PNG.sync.write(png).toString('base64');
}
const left = picture(2), right = picture(22);
const click = (key: string): Step => ({ id: key, type: 'click', source: 'agent', locator: { name: '提交', css: '#' + key } });
const draft: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: '审批' },
  steps: [
    { id: 'gate', type: 'repeat', source: 'agent', target: 'nested',
      control: { kind: 'if', condition: { kind: 'exists', locator: { css: '#ready' } } },
      children: [
        { id: 'batch', type: 'repeat', source: 'agent', control: { kind: 'sequence' }, children: [click('a'), click('missing')] },
        click('b'),
      ] },
    { id: 'timer', type: 'wait', source: 'agent', params: { durationMs: 100 } },
  ],
  shots: { b: right, a: left },
};
const replacement: Script = { ...draft, steps: [click('a'), click('new')], shots: { a: right } };

let disposeListeners: (() => void) | undefined;
afterEach(() => {
  disposeListeners?.();
  disposeListeners = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
  document.body.replaceChildren();
});

async function openPreview(path: string, response: Promise<Response> | ((target: URL) => Promise<Response>) = Promise.resolve(Response.json(draft))) {
  vi.resetModules();
  // Each import boots a new page in the same jsdom window. Retire its listeners on teardown.
  const listeners = vi.spyOn(window, 'addEventListener');
  disposeListeners = () => {
    for (const [type, handler, options] of listeners.mock.calls) window.removeEventListener(type, handler, options);
  };
  document.body.innerHTML = '<div id="app"></div>';
  window.history.replaceState({}, '', path);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const sockets = vi.fn();
  vi.stubGlobal('WebSocket', class {
    onerror?: (e: Event) => void;
    constructor(address: string) { sockets(address); queueMicrotask(() => this.onerror?.(new Event('error'))); }
    close() {}
  });
  const requests: string[] = [];
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const request = typeof input === 'object' && 'url' in input ? input : undefined;
    const target = new URL(request?.url ?? String(input), location.href);
    requests.push(`${init?.method ?? request?.method ?? 'GET'} ${target.href}`);
    return typeof response === 'function' ? response(target) : response;
  });
  await import('../src/ui/app');
  await tick();
  const readOnly = (expected = path.includes('#') ? [id] : []) => {
    expect(sockets).not.toHaveBeenCalled();
    expect(requests).toEqual(expected.map(key => `GET ${location.origin}/preview/${key}`));
    const actions = Array.from(document.querySelectorAll<HTMLElement>('[data-action]'), el => el.dataset.action);
    expect(actions.filter(action => /run|^try|trial|record|pick|connect|capture|screenshot|edit|insert|remove|wrap|^(up|down|clear)$/.test(action!))).toEqual([]);
    expect(document.querySelector('[data-edit-field], [data-target-select], [contenteditable="true"]')).toBeNull();
  };
  await vi.waitFor(() => expect(document.querySelector('[data-action="import"]')).toBeTruthy());
  readOnly();
  return readOnly;
}

function chooseFile(contents: string) {
  const picker = vi.spyOn(HTMLInputElement.prototype, 'click');
  document.querySelector<HTMLButtonElement>('[data-action="import"]')!.click();
  const file = document.querySelector<HTMLInputElement>('[data-import-file]')!;
  expect(picker.mock.instances).toContain(file);
  picker.mockRestore();
  // jsdom does not populate value when files is stubbed. A native picker can skip
  // change on reselecting the same path unless the old selection was cleared.
  expect(file.value, 'the same file must be selectable again').toBe('');
  const selected = { name: '稿件.json', text: async () => contents };
  Object.defineProperties(file, {
    value: { configurable: true, writable: true, value: 'C:\\fakepath\\' + selected.name },
    files: { configurable: true, get: () => file.value ? [selected] : [] },
  });
  file.dispatchEvent(new Event('change', { bubbles: true }));
}
async function choose(script: Script) {
  chooseFile(JSON.stringify(script));
  await vi.waitFor(() => expect(card(script.steps.at(-1)!.id)).toBeTruthy());
}

function select(key: string) {
  card(key)!.click();
  expect(card(key)?.dataset.cfgSelected).toBe('true');
}
function shown(src: string) {
  expect(Array.from(stage().querySelectorAll('img'), el => el.src)).toEqual([src]);
  expect(stage().querySelector('[data-highlight]')).toBeNull();
}

it.each(['live=1&cdp=9123', 'demo=1&live=1&cdp=9123'])('opens the snapshot ahead of %s and switches between nested same-name targets', async flags => {
  const readOnly = await openPreview(`/?${flags}&preview=1#${id}`);
  await vi.waitFor(() => expect(card('gate')).toBeTruthy());
  select('a'); shown(left);
  const old = image()!;
  select('b'); shown(right);
  old.dispatchEvent(new Event('error'));
  await tick(); shown(right);
  select('a'); shown(left);
  card('a')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  await tick(); readOnly();
});

it('distinguishes a missing picture, a timer, a sequence and a broken image without borrowing pixels', async () => {
  const readOnly = await openPreview('/?preview=1');
  await choose(draft);
  for (const key of ['missing', 'timer', 'batch']) {
    select('a'); shown(left);
    select(key);
    expect(stage().querySelector('img, [data-highlight]')).toBeNull();
    expect(stage().textContent).toMatch(key === 'missing' ? /缺|未配图|无截图|没有.*图|未.*保存|无.*配图/ : /不适用|无需|没有.*(对象|元素)|无.*(对象|元素)/);
  }
  select('b'); shown(right);
  image()!.dispatchEvent(new Event('error'));
  await vi.waitFor(() => expect(stage().textContent).toMatch(/损坏|失效|解码|不可用|无法.*(读取|显示|加载)|加载失败/));
  expect(stage().querySelector('img, [data-highlight]')).toBeNull();
  select('a'); shown(left);
  readOnly();
});

it('replaces the local file even when its name and selected id are reused', async () => {
  const readOnly = await openPreview('/?preview=1');
  await choose(draft);
  select('a'); shown(left);
  const old = image()!;
  await choose(replacement);
  expect(card('gate')).toBeNull();
  expect(image()?.src).not.toBe(left);
  select('a'); shown(right);
  old.dispatchEvent(new Event('error'));
  await tick(); shown(right);
  readOnly();
});

it('reports malformed JSON, keeps the old draft and accepts the corrected file at the same path', async () => {
  const readOnly = await openPreview('/?preview=1');
  await choose(draft);
  select('a'); shown(left);
  const alerts = vi.spyOn(window, 'alert').mockImplementation(() => {});
  const messages = () => [
    ...alerts.mock.calls.map(([text]) => String(text)),
    ...Array.from(document.querySelectorAll('#app, #app *'))
      .filter(el => !el.closest('[hidden], [aria-hidden="true"], script, style'))
      .flatMap(el => Array.from(el.childNodes).filter(node => node.nodeType === Node.TEXT_NODE))
      .map(node => node.textContent?.trim() ?? ''),
  ];
  const before = new Set(messages());
  chooseFile(JSON.stringify(replacement).slice(0, -1));
  await vi.waitFor(() => {
    const notice = messages().filter(text => !before.has(text)).join(' ');
    expect(notice).toMatch(/JSON|文件|脚本|导入|读取|解析|格式|稿件/i);
    expect(notice).toMatch(/失败|错误|无效|损坏|格式不|无法|不合法|有误|异常/);
  });
  expect(card('new')).toBeNull();
  for (const key of ['gate', 'batch', 'missing', 'timer']) expect(card(key)).toBeTruthy();
  select('b'); shown(right);
  select('a'); shown(left);
  await choose(replacement);
  expect(card('gate')).toBeNull();
  select('a'); shown(right);
  readOnly();
});

it('reports an expired link and lets the user recover by opening a file', async () => {
  const readOnly = await openPreview(url, Promise.resolve(new Response('', { status: 404 })));
  await vi.waitFor(() => expect(document.body.textContent).toMatch(/过期|失效|不存在|已清理/));
  expect(document.querySelector('[data-cfg-node], [data-stage] img')).toBeNull();
  await choose(replacement);
  expect(location.hash).toBe('');
  select('a'); shown(right);
  readOnly();
});

it('keeps the later local choice when the initial snapshot arrives late', async () => {
  let release!: (body: Response) => void;
  const slow = new Promise<Response>(resolve => { release = resolve; });
  try {
    const readOnly = await openPreview(url, slow);
    await choose(replacement);
    expect(location.hash).toBe('');
    select('a'); shown(right);
    release(Response.json(draft));
    await tick();
    expect(card('gate')).toBeNull();
    expect(card('new')).toBeTruthy();
    shown(right); readOnly();
  } finally { release(Response.json(draft)); }
});

async function navigate(change: () => void) {
  const changed = new Promise<void>(resolve => window.addEventListener('hashchange', () => resolve(), { once: true }));
  change();
  await changed;
}

const second = 'fe1b6d4b-5605-4efe-9df5-55d823a7198b';
const expired = '4a6a2303-3510-404b-b61c-0b30e4500330';
const snapshot = async (target: URL) => {
  if (target.pathname === '/preview/' + id) return Response.json(draft);
  if (target.pathname === '/preview/' + second) return Response.json(replacement);
  return new Response('', { status: 404 });
};

it('tracks fragment changes and browser history, clearing the draft on expired and empty links', async () => {
  const readOnly = await openPreview(url, snapshot);
  await vi.waitFor(() => expect(card('gate')).toBeTruthy());
  select('a'); shown(left);
  await navigate(() => { location.hash = second; });
  await vi.waitFor(() => expect(card('new')).toBeTruthy());
  expect(card('gate')).toBeNull();
  select('a'); shown(right);
  await navigate(() => history.back());
  await vi.waitFor(() => expect(card('gate')).toBeTruthy());
  expect(card('new')).toBeNull();
  select('a'); shown(left);
  await navigate(() => history.forward());
  await vi.waitFor(() => expect(card('new')).toBeTruthy());
  select('a'); shown(right);
  await navigate(() => { location.hash = expired; });
  await vi.waitFor(() => expect(document.body.textContent).toMatch(/过期|失效|不存在|已清理/));
  expect(document.querySelector('[data-cfg-node], [data-stage] img')).toBeNull();
  await navigate(() => { location.hash = id; });
  await vi.waitFor(() => expect(card('gate')).toBeTruthy());
  select('a'); shown(left);
  await navigate(() => { location.hash = ''; });
  expect(document.querySelector('[data-cfg-node], [data-stage] img')).toBeNull();
  readOnly([id, second, id, second, expired, id]);
});

it('clears old pixels immediately and ignores a late response after navigating back', async () => {
  let release!: (body: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  try {
    const readOnly = await openPreview(url, target => target.pathname === '/preview/' + second ? pending : snapshot(target));
    await vi.waitFor(() => expect(card('gate')).toBeTruthy());
    select('a'); shown(left);
    await navigate(() => { location.hash = second; });
    expect(document.querySelector('[data-cfg-node], [data-stage] img')).toBeNull();
    readOnly([id, second]);
    await navigate(() => history.back());
    await vi.waitFor(() => expect(card('gate')).toBeTruthy());
    select('a'); shown(left);
    release(Response.json(replacement));
    await tick();
    expect(card('new')).toBeNull();
    expect(card('gate')).toBeTruthy();
    shown(left); readOnly([id, second, id]);
  } finally { release(Response.json(replacement)); }
});

const grouped: Script = { ...draft, steps: [
  { id: 'outer', type: 'repeat', source: 'agent', control: { kind: 'sequence' }, children: [
    { id: 'batch', type: 'repeat', source: 'agent', control: { kind: 'sequence' }, children: [click('a'), click('missing')] },
    click('b'),
  ] },
] };
function fold(group: string) {
  const button = card(group)?.querySelector<HTMLElement>('[data-cfg-collapse]');
  expect(button, 'collapse ' + group).toBeTruthy();
  button!.click();
  expect(card(group)?.dataset.cfgCollapsed).toBe('true');
  expect(card('a')).toBeNull();
}

it('never infers execution from the presence or absence of a local picture', async () => {
  const readOnly = await openPreview('/?preview=1');
  await choose(draft);
  for (const key of ['a', 'missing', 'timer', 'batch']) {
    select(key);
    const labels = [card(key)?.textContent, stage().textContent, document.querySelector('[data-preview-status]')?.textContent];
    expect.soft(labels.join(' '), key).not.toMatch(/未执行|未运行|已执行|已运行|已通过|✓\s*通过|执行失败/);
  }
  readOnly();
});

it('retains saved and missing picture markers when either nested group is reopened', async () => {
  const readOnly = await openPreview('/?preview=1');
  await choose(grouped);
  const markers = () => ['a', 'missing', 'b'].map(key => card(key)?.dataset.cfgShot);
  expect(markers()).toEqual(['has', 'none', 'has']);
  for (const key of ['batch', 'outer']) {
    fold(key);
    card(key)!.querySelector<HTMLElement>('[data-cfg-collapse]')!.click();
    expect.soft(markers(), key).toEqual(['has', 'none', 'has']);
    select('a'); shown(left);
  }
  readOnly();
});

it('starts a replacement with reused group and step ids at the original pan, zoom and expansion', async () => {
  const readOnly = await openPreview('/?preview=1');
  const long = { ...grouped, steps: [...grouped.steps, ...Array.from({ length: 40 }, (_, i) => click('item' + i))] };
  await choose(long);
  const tree = () => document.querySelector<HTMLElement>('.ui-shell-cfg-tree')!;
  const viewport = () => ({ scale: tree().dataset.cfgScale, transform: tree().style.transform });
  const initial = viewport();
  fold('batch');
  tree().dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 420 }));
  expect(viewport().transform).not.toBe(initial.transform);
  tree().dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -100 }));
  expect(viewport().scale).not.toBe(initial.scale);
  await choose({ ...grouped, steps: [...grouped.steps, click('new')], shots: { a: right } });
  expect.soft(viewport()).toEqual(initial);
  expect(card('a')).toBeTruthy();
  select('a'); shown(right);
  readOnly();
});

it('preserves the online session result and picture after reopening the group', async () => {
  const app = await bootAppFixture();
  const script: Script = { ...draft, steps: [
    { id: 'batch', type: 'repeat', source: 'agent', control: { kind: 'sequence' }, children: [click('a')] },
  ], shots: { a: left } };
  app.session({
    sessionId: 'orders', revision: 1, mode: 'idle', connected: true,
    targets: [{ id: 'main', type: 'page', title: 'Orders' }], script,
    run: { id: 'completed', kind: 'script', status: 'passed', steps: { a: 'pass', batch: 'pass' }, result: { ok: true } },
  });
  const state = () => [card('a')?.dataset.cfgStatus, card('a')?.dataset.cfgShot];
  await vi.waitFor(() => expect(state()).toEqual(['pass', 'has']));
  fold('batch');
  card('batch')!.querySelector<HTMLElement>('[data-cfg-collapse]')!.click();
  expect.soft(state()).toEqual(['pass', 'has']);
  expect.soft(card('a')?.textContent).toContain('通过');
  select('a'); shown(left);
  const live = ['playback', 'screenshot', 'captureStepShot', 'locateVisual', 'locateHighlight'];
  expect(app.requests.filter(request => live.includes(request.method))).toEqual([]);
});

it('keeps the normal connected workbench editable and runnable', async () => {
  const app = await bootAppFixture();
  const timer = draft.steps[1];
  await app.load({ schema: draft.schema, app: draft.app, steps: [timer] });
  select('timer'); app.click('edit');
  const field = document.querySelector<HTMLInputElement>('[data-edit-field="params.durationMs"]')!;
  field.value = '123';
  field.dispatchEvent(new Event('input', { bubbles: true }));
  app.click('save-edit'); app.click('close-inspector');
  expect((await app.runPayload()).steps).toMatchObject([{ ...timer, params: { durationMs: 123 } }]);
  expect(app.requests.some(request => request.method === 'listTargets')).toBe(true);
});
