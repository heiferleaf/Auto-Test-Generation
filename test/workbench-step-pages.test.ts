// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runScript } from '../src/executor/executor';
import type { Script, Step } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';
import { makeMockKernel } from './mock-kernel';

const picture = (color: string) => 'data:image/png;base64,' +
  readFileSync('test/fixtures/independent-png/' + color + '-2x1-stored.png').toString('base64');
const firstPicture = picture('red'), lastPicture = picture('blue');
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { testId: id } });
const rows = (count: number, prefix = 'row') => Array.from({ length: count }, (_, index) => click(prefix + (index + 1)));
const draft = (steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: '审批' }, steps });
const node = (id: string) => document.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`);
const cards = () => Array.from(document.querySelectorAll<HTMLElement>('[data-cfg-node]'));
const nav = () => document.querySelector<HTMLElement>('[data-step-pages]');
const button = (action: string) => document.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!;
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

let retireListeners: () => void;
beforeEach(() => {
  const listeners = vi.spyOn(window, 'addEventListener');
  retireListeners = () => {
    for (const [type, listener, options] of listeners.mock.calls) window.removeEventListener(type, listener, options);
  };
});
afterEach(() => {
  retireListeners();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, '', '/');
  document.body.replaceChildren();
});

async function openFile(script: Script) {
  button('import').click();
  const input = document.querySelector<HTMLInputElement>('[data-import-file]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [
    { name: 'review.json', text: async () => JSON.stringify(script) },
  ] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await vi.waitFor(() => expect(node(script.steps[0].id)).toBeTruthy());
}

function observeDownloads() {
  const files: Blob[] = [];
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(file: Blob) { files.push(file); return 'blob:review'; }
    static revokeObjectURL() {}
  });
  const downloads = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  return {
    downloads,
    async exportFile(): Promise<Script> {
      const before = files.length;
      button('export').click();
      await vi.waitFor(() => expect(downloads).toHaveBeenCalledTimes(before + 1));
      expect(files).toHaveLength(before + 1);
      const json = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = reject;
        reader.readAsText(files[before]);
      });
      return JSON.parse(json);
    },
  };
}

// Count groups once in the original preorder. Each continuation can repeat only its enclosing groups.
type Entry = { id: string; groups: string[]; branches: string[] };
function preorder(steps: Step[], groups: string[] = [], branches: string[] = []): Entry[] {
  return steps.flatMap(step => [
    { id: step.id, groups, branches },
    ...(step.children ?? []).flatMap((child, index) => preorder([child], [...groups, step.id],
      step.control?.kind === 'if' ? [...branches, String(index === 0)] : branches)),
  ]);
}

function pageRange(order: Entry[]) {
  const pager = nav();
  expect(pager, '长稿应能看到范围和翻页入口').toBeTruthy();
  expect(pager!.closest('[hidden]')).toBeNull();
  const text = pager!.textContent ?? '';
  const range = text.match(new RegExp('(\\d+)\\D+(\\d+)\\D+' + order.length + '(?!\\d)'));
  expect(range, '起止序号和总数应与原稿一致，实际为 ' + text).toBeTruthy();
  const start = Number(range![1]), end = Number(range![2]);
  expect(start).toBeGreaterThanOrEqual(1);
  expect(end).toBeGreaterThanOrEqual(start);
  expect(end).toBeLessThanOrEqual(order.length);
  // 工作台规范「长脚本」按原稿前序计数，每页至多 128 个节点，续页祖先另计。
  expect(end - start + 1).toBeLessThanOrEqual(128);
  return { start, end };
}

function page(order: Entry[]) {
  const { start, end } = pageRange(order);
  for (const action of ['steps-first', 'steps-prev', 'steps-next', 'steps-last']) {
    const control = button(action);
    expect(control, action).toBeTruthy();
    expect(control.closest('[hidden]')).toBeNull();
    expect(control.disabled, action).toBe(action === 'steps-first' || action === 'steps-prev' ? start === 1 : end === order.length);
  }
  const slice = order.slice(start - 1, end);
  const context = slice[0].groups;
  const rendered = cards();
  expect(rendered.map(card => card.dataset.cfgNode)).toEqual([...context, ...slice.map(entry => entry.id)]);
  for (const [index, expected] of slice.entries()) {
    const card = rendered[context.length + index];
    const groups: string[] = [], branches: string[] = [];
    for (let parent = card.parentElement; parent; parent = parent.parentElement) {
      if (parent.dataset.cfgNode) groups.unshift(parent.dataset.cfgNode);
      if (parent.dataset.cfgBranch) branches.unshift(parent.dataset.cfgBranch);
    }
    expect({ groups, branches }, expected.id).toEqual({ groups: expected.groups, branches: expected.branches });
  }
  return { start, end };
}

async function turn(action: 'first' | 'last' | 'prev' | 'next', order: Entry[]) {
  const control = button('steps-' + action);
  expect(control.disabled).toBe(false);
  control.click();
  await tick();
  return page(order);
}

async function walk(order: Entry[]) {
  const first = page(order);
  expect(first.start).toBe(1);
  let current = first;
  while (current.end < order.length) {
    const next = await turn('next', order);
    expect(next.start).toBe(current.end + 1);
    current = next;
  }
  return { first, last: current };
}

it('常用小稿和刚好 128 个节点的稿件完整展示，不出现翻页控件', async () => {
  await bootAppFixture();
  for (const steps of [rows(3, 'small'), rows(128)]) {
    await openFile(draft(steps));
    expect(cards().map(card => card.dataset.cfgNode)).toEqual(steps.map(step => step.id));
    expect(document.querySelector('[data-step-pages]:not([hidden]), [data-action^="steps-"]:not([hidden])')).toBeNull();
  }
});

it('扁平长稿逐页可达，首尾不越界，翻页不保存、不运行，换另一份长稿回首页', async () => {
  const app = await bootAppFixture();
  const script = draft(rows(263)), order = preorder(script.steps);
  await openFile(script);
  const { downloads, exportFile } = observeDownloads();
  const storage = vi.spyOn(Storage.prototype, 'setItem');
  const before = app.requests.length;
  const { first, last } = await walk(order);
  button('steps-next').click();
  button('steps-last').click();
  expect(page(order)).toEqual(last);
  const previous = await turn('prev', order);
  expect(previous.end).toBe(last.start - 1);
  expect(await turn('first', order)).toEqual(first);
  button('steps-first').click();
  button('steps-prev').click();
  expect(page(order)).toEqual(first);
  expect(await turn('last', order)).toEqual(last);
  expect(downloads).not.toHaveBeenCalled();
  expect(storage.mock.calls.filter(([, value]) => /"steps"|"row1"|electron-auto-test\/step/.test(value))).toEqual([]);
  expect(app.requests.slice(before).map(r => r.method).filter(m => !['listTargets', 'session.state'].includes(m))).toEqual([]);
  expect((await exportFile()).steps).toEqual(script.steps);
  const next = draft(rows(263, 'other'));
  await openFile(next);
  expect(page(preorder(next.steps)).start).toBe(1);
  expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
});

it('末页悬停尚未到时就换稿，旧计时器不能唤起新稿同标识步骤的配图', async () => {
  const app = await bootAppFixture();
  const prior = draft([...rows(130), click('marker'), click('shared')]);
  prior.shots = { marker: firstPicture, shared: lastPicture };
  const replacement = draft([click('new-start'), { ...click('shared'), locator: { testId: 'replacement' } }, ...rows(130)]);
  replacement.shots = { shared: firstPicture };
  await openFile(prior);
  await turn('last', preorder(prior.steps));
  const hover = (id: string) => node(id)!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
  const preview = () => document.querySelector<HTMLElement>('[data-stage]')?.dataset.previewStep;
  const pictures = () => Array.from(document.querySelectorAll('[data-stage] img'), img => img.getAttribute('src'));
  // 工作台规范「已停止、闲置 / 悬停」约 400 ms。100 ms 时换稿，450 ms 核对正常悬停，
  // 换稿后再过 600 ms 确认已越过旧计时器的触发时间。
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    hover('marker');
    await vi.advanceTimersByTimeAsync(450);
    expect(preview()).toBe('marker');
    expect(pictures()).toEqual([firstPicture]);
    node('marker')!.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
    hover('shared');
    await vi.advanceTimersByTimeAsync(100);
    expect(preview()).toBe('marker');
    await openFile(replacement);
    expect(node('shared')).toBeTruthy();
    expect(preview()).not.toBe('shared');
    expect(pictures()).toEqual([]);
    await vi.advanceTimersByTimeAsync(600);
    expect(preview()).not.toBe('shared');
    expect(pictures()).toEqual([]);
    hover('shared');
    await vi.advanceTimersByTimeAsync(450);
    expect(preview()).toBe('shared');
    expect(pictures()).toEqual([firstPicture]);
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it('同稿反复选步、翻页只浏览时不重新序列化完整脚本或全部步骤数组', async () => {
  await bootAppFixture();
  const script = draft(rows(263, 'review-row-')), order = preorder(script.steps);
  script.shots = { 'review-row-1': firstPicture, 'review-row-2': lastPicture, 'review-row-263': lastPicture };
  await openFile(script);
  await selectPicture('review-row-1', firstPicture);
  // Restrict observation to browsing after initialization. Ignore unrelated RPCs, locator and UI state JSON.
  const stringify = vi.spyOn(JSON, 'stringify');
  try {
    await selectPicture('review-row-2', lastPicture);
    await selectPicture('review-row-1', firstPicture);
    expect((await turn('last', order)).end).toBe(order.length);
    await selectPicture('review-row-263', lastPicture);
    expect((await turn('first', order)).start).toBe(1);
    await selectPicture('review-row-2', lastPicture);
    await tick();
    const fullDraftCalls = stringify.mock.calls.filter(([value]) => {
      const candidates = Array.isArray(value) ? [value] : [value?.steps, value?.script?.steps];
      return candidates.some(steps => Array.isArray(steps) && steps.length === script.steps.length &&
        script.steps.every((step, i) => steps[i]?.id === step.id && steps[i]?.type === step.type));
    });
    expect(fullDraftCalls.length).toBe(0);
  } finally {
    stringify.mockRestore();
  }
});

function approval(value: string): Script {
  const memo: Step = { id: 'memo', type: 'fill', source: 'agent', locator: { testId: 'memo', name: '说明' }, params: { value } };
  const fallback: Step = {
    id: 'fallback', type: 'repeat', source: 'agent', control: { kind: 'sequence', name: '逐份补件' },
    children: [...rows(256), memo],
  };
  const gate: Step = {
    id: 'gate', type: 'repeat', source: 'agent',
    control: { kind: 'if', name: '是否齐全', condition: { kind: 'exists', locator: { testId: 'ready' } } },
    children: [click('approve'), fallback],
  };
  const loop: Step = {
    id: 'batch', type: 'repeat', source: 'agent', control: { kind: 'while', name: '核验批次', loopCount: 2 },
    children: [gate],
  };
  return { ...draft([click('open'), loop]), shots: { open: firstPicture, memo: lastPicture } };
}

async function selectPicture(id: string, picture: string) {
  node(id)!.click();
  expect(node(id)?.dataset.cfgSelected).toBe('true');
  expect(node(id)?.dataset.cfgShot).toBe('has');
  await vi.waitFor(() => expect(Array.from(document.querySelectorAll('[data-stage] img'), img => img.getAttribute('src')))
    .toEqual([picture]));
}

function editMemo(value: string) {
  button('edit').click();
  const input = document.querySelector<HTMLInputElement>('[data-edit-field="params.value"]')!;
  expect(input.value).toBe('原说明');
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function available(action: string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>(`[data-action="${action}"]`)).filter(control => {
    if (control.matches(':disabled') || control.closest('[hidden], [inert], [aria-disabled="true"]')) return false;
    for (let el: HTMLElement | null = control; el; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  });
}

it.each(['unpack', 'wrap-sequence'])('首页选区离开后不能操作，返回恢复选中标记并只对原对象执行 %s', async action => {
  const app = await bootAppFixture();
  const pair = [click('left'), click('right')];
  const group: Step = {
    id: 'front', type: 'repeat', source: 'agent', control: { kind: 'sequence', name: '初审' }, children: pair,
  };
  const before = click('before'), tail = rows(130);
  const unpack = action === 'unpack';
  const script = draft([before, ...(unpack ? [group] : pair), ...tail]);
  await openFile(script);
  const { exportFile } = observeDownloads();
  const order = preorder(script.steps);
  const selection = unpack ? ['front'] : ['left', 'right'];
  const selected = () => cards().filter(el => el.dataset.cfgSelected === 'true').map(el => el.dataset.cfgNode);
  selection.forEach((id, index) => node(id)!.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: index > 0 })));
  expect(selected()).toEqual(selection);
  expect(available(action)).toHaveLength(1);
  await turn('last', order);
  for (const id of selection) expect(node(id)).toBeNull();
  expect(selected()).toEqual([]);
  for (const hiddenAction of ['unpack', 'wrap-sequence', 'wrap-if', 'wrap-while', 'edit']) {
    expect(available(hiddenAction), hiddenAction).toHaveLength(0);
  }
  expect((await exportFile()).steps).toEqual(script.steps);
  await turn('first', order);
  expect(selected()).toEqual(selection);
  const controls = available(action);
  expect(controls).toHaveLength(1);
  controls[0].click();
  const saved = await exportFile();
  if (unpack) expect(saved.steps).toEqual([before, ...pair, ...tail]);
  else {
    const packed = saved.steps[1];
    expect(packed.control?.kind).toBe('sequence');
    expect(packed.children).toEqual(pair);
    expect(saved.steps).toEqual([before, packed, ...tail]);
  }
  expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
});

it('循环中的长假分支保留祖先和方向，选中末步改稿、往返、导出后仍可按两种条件运行整稿', async () => {
  const app = await bootAppFixture();
  const original = approval('原说明'), order = preorder(original.steps);
  await openFile(original);
  const { downloads, exportFile } = observeDownloads();
  await selectPicture('open', firstPicture);
  const { first, last } = await walk(order);
  for (const [id, label] of [['batch', '核验批次'], ['gate', '是否齐全'], ['fallback', '逐份补件']]) {
    expect(node(id)?.textContent).toContain(label);
  }
  expect(node('approve')).toBeNull();
  expect(node('gate')?.querySelector('[data-cfg-branch="true"]')?.textContent ?? '').not.toMatch(/空分支|无步骤|没有步骤/);
  await selectPicture('memo', lastPicture);
  expect(node('memo')?.textContent).toContain('原说明');
  editMemo('确认补件');
  app.click('save-edit');
  expect(node('memo')?.textContent).toContain('确认补件');
  app.click('close-inspector');
  expect(await turn('first', order)).toEqual(first);
  await selectPicture('open', firstPicture);
  expect(await turn('last', order)).toEqual(last);
  expect(node('memo')?.textContent).toContain('确认补件');
  await selectPicture('memo', lastPicture);
  expect(downloads).not.toHaveBeenCalled();
  expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
  const expected = approval('确认补件');
  const saved = await exportFile();
  expect(saved.steps).toEqual(expected.steps);
  expect(saved.shots).toMatchObject(expected.shots!);
  const submitted = await app.runPayload();
  const runs = app.requests.filter(request => request.method === 'playback');
  expect(runs).toHaveLength(1);
  expect(runs[0].args[1]).toBeNull();
  expect(submitted.steps).toEqual(expected.steps);

  // Execute the actual serialized request on fresh state for each outcome.
  for (const ready of [false, true]) {
    const kernel = makeMockKernel(), events: string[] = [];
    kernel.query.mockImplementation(async locator => {
      events.push('?' + locator.testId);
      return ready && locator.testId === 'ready' ? { visible: true } : null;
    });
    kernel.click.mockImplementation(async locator => { events.push(locator.testId); });
    kernel.fill.mockImplementation(async (locator, value) => { events.push(locator.testId + '=' + value); });
    await runScript(kernel as unknown as CdpAdapter, submitted);
    const branch = ready ? ['approve'] : [...rows(256).map(step => step.id), 'memo=确认补件'];
    expect(events).toEqual(['open', '?ready', ...branch, '?ready', ...branch]);
  }
});

// 工作台规范「E 失败修复」「F 步骤多时的可读性」要求用户能直接看到失败步。
// 整个过程不发 step-progress，也不代替用户手工翻到失败页或展开组。
it.each(['首屏运行', '共享会话恢复', '首屏折叠组后运行'])('%s仅有失败终态时自动显示第 200 个动作并保留整稿', async path => {
  const app = await bootAppFixture();
  const folded = path === '首屏折叠组后运行';
  const actions = rows(263);
  const script = draft(folded ? [{ id: 'batch', type: 'repeat', source: 'agent',
    control: { kind: 'sequence', name: '逐条审核' }, children: actions }] : actions);
  const order = preorder(script.steps);
  const failedStepId = actions[199].id;
  const position = order.findIndex(item => item.id === failedStepId) + 1;
  const result = { ok: false, failedStepId };
  const { exportFile } = observeDownloads();
  if (path === '共享会话恢复') {
    app.session({ sessionId: 'review', connected: true, revision: 1, mode: 'idle', script,
      targets: [{ id: 'main', type: 'page', title: '审批' }],
      run: { id: 'failed-run', kind: 'script', status: 'failed', result, steps: { [failedStepId]: 'fail' } } });
  } else {
    await openFile(script);
    expect(page(order).start).toBe(1);
    expect(node(failedStepId)).toBeNull();
    if (folded) {
      expect(node('row1')).toBeTruthy();
      node('batch')!.querySelector<HTMLElement>('[data-cfg-collapse]')!.click();
      expect(node('batch')?.dataset.cfgCollapsed).toBe('true');
      expect(node('row1')).toBeNull();
    }
    app.state.playbackResult = result;
    expect((await app.runPayload()).steps).toEqual(script.steps);
  }
  await vi.waitFor(() => expect(node(failedStepId)?.dataset.cfgStatus).toBe('fail'));
  const { start, end } = page(order);
  expect(start).toBeLessThanOrEqual(position);
  expect(end).toBeGreaterThanOrEqual(position);
  expect(node(failedStepId)!.closest('[hidden], [aria-hidden="true"], [data-cfg-collapsed="true"]')).toBeNull();
  if (folded) expect(node('batch')?.dataset.cfgCollapsed).toBe('false');
  expect((await exportFile()).steps).toEqual(script.steps);
  expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(path === '共享会话恢复' ? 0 : 1);
});

it('共享窗口首次接入时仅凭运行快照展示正在执行的第 200 步，不再次运行', async () => {
  const app = await bootAppFixture();
  const script = draft(rows(263));
  const steps = Object.fromEntries(script.steps.slice(0, 199).map(step => [step.id, 'pass']));
  app.session({
    sessionId: 'review', connected: true, revision: 201, mode: 'running', script,
    targets: [{ id: 'main', type: 'page', title: '审批' }],
    run: { id: 'active-run', kind: 'script', status: 'running', steps: { ...steps, row200: 'running' } },
  });
  await vi.waitFor(() => expect(node('row200')?.dataset.cfgStatus).toBe('running'));
  const { start, end } = pageRange(preorder(script.steps));
  expect(start).toBeLessThanOrEqual(200);
  expect(end).toBeGreaterThanOrEqual(200);
  expect(node('row200')!.closest('[hidden], [aria-hidden="true"]')).toBeNull();
  await tick();
  expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
});

it('已运行的稿件翻页保留原步骤结果，编辑后只翻页不能代替确定', async () => {
  const app = await bootAppFixture();
  const script = approval('原说明'), order = preorder(script.steps);
  const passed = order.filter(entry => entry.id !== 'approve').map(entry => [entry.id, 'pass']);
  app.session({
    sessionId: 'review', connected: true, revision: 1, mode: 'idle', script,
    targets: [{ id: 'main', type: 'page', title: '审批' }],
    run: { id: 'finished', kind: 'script', status: 'passed', result: { ok: true }, steps: Object.fromEntries(passed) },
  });
  await vi.waitFor(() => expect(node('open')?.dataset.cfgStatus).toBe('pass'));
  expect(node('approve')?.dataset.cfgStatus).toBe('pending');
  await turn('last', order);
  expect(node('memo')?.dataset.cfgStatus).toBe('pass');
  await turn('first', order);
  expect(node('open')?.dataset.cfgStatus).toBe('pass');
  expect(node('approve')?.dataset.cfgStatus).toBe('pending');
  await turn('last', order);
  expect(node('memo')?.dataset.cfgStatus).toBe('pass');
  await selectPicture('memo', lastPicture);
  const changed = '尚未确认的新说明';
  editMemo(changed);
  const { downloads, exportFile } = observeDownloads();
  await turn('first', order);
  expect(node('memo')).toBeNull();
  expect(document.querySelector('[data-detail-open="true"] [data-edit-field="params.value"]')).toBeNull();
  expect(available('save-edit')).toHaveLength(0);
  expect(downloads).not.toHaveBeenCalled();
  expect((await exportFile()).steps).toEqual(script.steps);
  await turn('last', order);
  expect(node('memo')?.dataset.cfgSelected).toBe('true');
  const field = document.querySelector<HTMLInputElement>('[data-detail-open="true"] [data-edit-field="params.value"]');
  expect(field?.value).toBe(changed);
  expect((await exportFile()).steps).toEqual(script.steps);
  expect(available('save-edit')).toHaveLength(1);
  app.click('save-edit');
  // 工作台规范 S3 要求旧稿的通过状态不能冒充修改后脚本的运行结果。
  expect(node('memo')?.dataset.cfgStatus).toBe('pending');
  expect((await exportFile()).steps).toEqual(approval(changed).steps);
  await turn('first', order);
  expect(node('open')?.dataset.cfgStatus).toBe('pending');
  await turn('last', order);
  expect(node('memo')?.dataset.cfgStatus).toBe('pending');
  expect(node('memo')?.textContent).toContain(changed);
  expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
});

it('只读预览也能翻页查看原图，选中或双击末步均不开放执行或连接', async () => {
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
  window.history.replaceState({}, '', '/?preview=1');
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const socket = vi.fn(), fetch = vi.fn();
  vi.stubGlobal('WebSocket', socket);
  vi.stubGlobal('fetch', fetch);
  await import('../src/ui/app');
  await vi.waitFor(() => expect(button('import')).toBeTruthy());
  const script = approval('存档原文'), order = preorder(script.steps);
  await openFile(script);
  const readOnly = () => {
    const actions = Array.from(document.querySelectorAll<HTMLElement>('[data-action]'), el => el.dataset.action!);
    expect(actions.filter(action => /run|playback|replay|execute|^try|trial|record|pick|connect|capture|screenshot|edit/i.test(action))).toEqual([]);
    expect(document.querySelector('[data-edit-field], [data-target-select]')).toBeNull();
    expect(socket).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  };
  readOnly();
  await selectPicture('open', firstPicture);
  const { first } = await walk(order);
  await selectPicture('memo', lastPicture);
  expect(node('memo')?.textContent).toContain('存档原文');
  readOnly();
  node('memo')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  await tick();
  readOnly();
  await turn('prev', order);
  expect(await turn('first', order)).toEqual(first);
  await selectPicture('open', firstPicture);
  readOnly();
});
