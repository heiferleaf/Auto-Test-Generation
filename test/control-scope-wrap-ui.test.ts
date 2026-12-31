// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runScript } from '../src/executor/executor';
import type { Script, Step } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';
import { makeMockKernel } from './mock-kernel';

const click = (id: string): Step => ({ id, source: 'agent', type: 'click', locator: { testId: id } });
const sequence = (id: string, ...children: Step[]): Step => ({
  id, type: 'wait', control: { kind: 'sequence', name: id }, source: 'manual', children,
});
function draft(): Script {
  const choice: Step = {
    id: 'choice', type: 'wait', source: 'manual',
    control: { kind: 'if', condition: { kind: 'exists', locator: { testId: 'ready' } } },
    children: [sequence('path-7', click('a'), click('b')), sequence('path-2', click('c'), click('d'))],
  };
  const loop: Step = {
    id: 'batch', type: 'wait', source: 'manual', control: { kind: 'while', loopCount: 2 },
    children: [choice, click('next')],
  };
  const checked: Step = {
    ...sequence('checked', click('submit')), expect: { kind: 'exists', locator: { testId: 'receipt' } },
  };
  return {
    schema: 'electron-auto-test/step/v2', app: { name: '订单', version: '2.3' }, note: '核对本次回执',
    steps: [click('open'), loop, checked, click('finish')],
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  document.body.replaceChildren();
});

const selected = () => Array.from(document.querySelectorAll<HTMLElement>('[data-cfg-selected="true"][data-cfg-node]'),
  node => node.dataset.cfgNode).sort();

function select(ids: string[]) {
  ids.forEach((id, index) => {
    const node = document.querySelector<HTMLElement>('[data-cfg-node="' + id + '"]');
    expect(node, '可在流图中选中 ' + id).toBeTruthy();
    node!.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: index > 0 }));
  });
  expect(selected()).toEqual([...ids].sort());
}

function messages() {
  const result = new Set<string>();
  const walker = document.createTreeWalker(document.querySelector('#app')!, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.textContent?.trim();
    let node = walker.currentNode.parentElement;
    if (!text || !node?.closest('[role="alert"], [role="status"], [aria-live], [data-banner], [data-run-notice], [data-save-notice], [data-edit-area]')) continue;
    if (node.closest('style, script, select, textarea, [hidden], [aria-hidden="true"]')) continue;
    for (; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') break;
    }
    if (!node) result.add(text);
  }
  return result;
}

it.each([
  { action: 'wrap-sequence', ids: ['c', 'a'], reason: /分支|执行范围/ },
  { action: 'wrap-while', ids: ['open', 'next'], reason: /循环|执行范围/ },
  { action: 'wrap-if', ids: ['submit', 'finish'], reason: /校验|断言|期望|执行范围/ },
  { action: 'wrap-sequence', ids: ['path-7', 'path-2'], reason: /分支/ },
  { action: 'unpack', ids: ['path-7'], reason: /分支/ },
  { action: 'unpack', ids: ['path-2'], reason: /分支/ },
])('工作台拒绝 $action $ids，提示原因、保留原稿和选择，不保存也不运行', async ({ action, ids, reason }) => {
  const app = await bootAppFixture();
  const input = draft();
  await app.load(input);
  select(ids);
  const start = app.requests.length;
  const store = vi.spyOn(Storage.prototype, 'setItem');
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const button = document.querySelector<HTMLButtonElement>('[data-action="' + action + '"]')!;
  const before = messages();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    if (!button.disabled) app.click(action);
    await vi.waitFor(() => {
      const feedback = [...messages()].filter(text => button.disabled || !before.has(text));
      expect(feedback.some(text => reason.test(text) &&
        /不能|不可|不支持|无法|不允许|禁止|只能|请|仅能|需要|必须|不得|可在|先选|拒绝|不应|不宜|不可以/.test(text)),
      '同一条可见提示应说明拒绝原因，实际为 ' + JSON.stringify(feedback)).toBe(true);
    });
    // 连同点击之后排队的延迟写入一起检查。
    await vi.advanceTimersByTimeAsync(2000);
  } finally {
    vi.useRealTimers();
  }
  expect.soft(selected()).toEqual([...ids].sort());
  expect.soft(app.requests.slice(start).map(({ method }) => method)
    .filter(method => !['listTargets', 'locateVisual', 'locateHighlight', 'screenshot', 'captureStepShot', 'session.state'].includes(method))).toEqual([]);
  expect.soft(store.mock.calls.filter(([key, value]) =>
    /draft|script|稿件|脚本/i.test(key) || /electron-auto-test\/step|"steps"|"path-7"/.test(value))).toEqual([]);
  expect.soft(download).not.toHaveBeenCalled();
  expect(input).toEqual(draft());
  // 单独点运行，读出将提交的整稿，避免只看仍留在 DOM 的旧卡片。
  const { shots, ...submitted } = await app.runPayload();
  expect(submitted).toEqual(draft());
  expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(1);
});

it('工作台在假分支内反向多选编组，新组仍留在假分支，执行整稿时按原顺序逐轮派发', async () => {
  const app = await bootAppFixture();
  await app.load(draft());
  select(['d', 'c']);
  app.click('wrap-sequence');
  expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
  const submission = await app.runPayload();
  expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(1);
  const packed = submission.steps[1]?.children?.[0]?.children?.[1]?.children?.[0];
  expect(packed?.control?.kind).toBe('sequence');
  expect(packed?.target).toBeUndefined();
  expect(packed?.expect).toBeUndefined();
  expect(packed?.control?.condition).toBeUndefined();
  expect(packed?.children).toEqual([click('c'), click('d')]);
  const expected = draft();
  expected.steps[1].children![0].children![1].children = [packed!];
  const { shots, ...saved } = submission;
  expect(saved).toEqual(expected);
  const card = document.querySelector('[data-cfg-node="' + packed!.id + '"]');
  expect(card?.closest('[data-cfg-branch]')?.getAttribute('data-cfg-branch')).toBe('false');
  for (const ready of [true, false]) {
    const kernel = makeMockKernel();
    const events: string[] = [];
    kernel.query.mockImplementation(async locator => {
      events.push('?' + locator.testId);
      return locator.testId === 'receipt' || (locator.testId === 'ready' && ready) ? { visible: true } : null;
    });
    kernel.click.mockImplementation(async locator => { events.push('!' + locator.testId); });
    await runScript(kernel as unknown as CdpAdapter, submission);
    const round = ready ? ['?ready', '!a', '!b', '!next'] : ['?ready', '!c', '!d', '!next'];
    expect(events).toEqual(['!open', ...round, ...round, '!submit', '?receipt', '!finish']);
  }
});
