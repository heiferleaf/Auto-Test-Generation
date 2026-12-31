import { expect, it, onTestFinished, vi } from 'vitest';
import type { Script, Step } from '../src/types/step';
import { contractDom } from './helpers/independent-ui-contract';

const initialName = '核对账单';
const updatedName = '核对退货账单';
const wait = (id: string, durationMs: number): Step => ({ id, type: 'wait', source: 'agent', params: { durationMs } });
const a = wait('A', 16), b = wait('B', 31), c = wait('C', 48);
const group = (children: Step[], name = initialName): Step => ({
  id: 'G', type: 'repeat', source: 'manual', control: { kind: 'sequence', name }, children,
});

async function editGroup(steps: Step[]) {
  const app = await contractDom();
  onTestFinished(async () => {
    try { await app.close(); } finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });
  const doc = app.document;
  const node = (id: string) => doc.querySelector<HTMLElement>('[data-cfg-node="' + id + '"]');
  const field = () => doc.querySelector<HTMLInputElement>('[data-edit-field="control.name"]');
  const draft: Script = { schema: 'electron-auto-test/step/v2', app: { name: '账单复核' }, steps };
  await vi.waitFor(() => expect(doc.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
  app.import(draft);
  await vi.waitFor(() => expect(node('B')).toBeTruthy());
  node('G')!.click();
  app.click('edit');
  expect(field()?.value).toBe(initialName);

  function rename() {
    expect(field()?.disabled).toBe(false);
    expect(field()?.readOnly).toBe(false);
    app.set('control.name', updatedName);
    expect(field()?.value).toBe(updatedName);
  }

  function dragBefore(targetId: 'A' | 'C') {
    const from = node('B')!, to = node(targetId)!;
    // jsdom 无布局。B 落在 A 上缘表示进入 G 的首位，落在顶层 C 上缘表示移到 G 后。
    const box = (top: number) => new app.dom.window.DOMRect(20, top, 200, 40);
    const y = targetId === 'A' ? 50 : 210;
    Object.defineProperty(from, 'getBoundingClientRect', { configurable: true, value: () => box(130) });
    Object.defineProperty(to, 'getBoundingClientRect', { configurable: true, value: () => box(y) });
    function mouse(element: HTMLElement, type: string, clientY: number) {
      element.dispatchEvent(new app.dom.window.MouseEvent(type, {
        bubbles: true, cancelable: true, button: 0, buttons: type === 'mouseup' ? 0 : 1, clientX: 120, clientY,
      }));
    }
    mouse(from, 'mousedown', 150);
    mouse(from, 'mousemove', targetId === 'A' ? 137 : 163);
    mouse(to, 'mousemove', y + 4);
    mouse(to, 'mouseup', y + 4);
  }

  function messages() {
    const feedback = new Map<Element, string>();
    const walker = doc.createTreeWalker(doc.body, app.dom.window.NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      let parent = walker.currentNode.parentElement;
      const region = parent?.closest('[role="alert"],[role="status"],[aria-live],[data-banner],[data-run-notice],[data-save-notice],[data-edit-area]');
      if (!parent || !region || parent.closest('style,script,button,select,textarea,[hidden],[aria-hidden="true"]')) continue;
      for (; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') break;
      }
      if (!parent) feedback.set(region, (feedback.get(region) ?? '') + walker.currentNode.textContent!.trim());
    }
    return [...feedback.values()];
  }

  async function exportAndRun(expected: Step[]) {
    const saved: Script = await app.exported();
    expect(saved.steps).toEqual(expected);
    const runs = () => app.requests.filter(request => request.method === 'playback');
    expect(runs()).toHaveLength(0);
    app.click('run-all');
    await vi.waitFor(() => {
      expect(runs()).toHaveLength(1);
      expect(doc.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(false);
    });
    expect(runs().map(request => request.args[0].steps)).toEqual([expected]);
  }
  return { app, field, rename, dragBefore, messages, exportAndRun };
}

it('组里只有 A、组外只有 B 时，拖入 B 立即确认详情，不能丢掉 B', async () => {
  const ui = await editGroup([group([a]), b]);
  ui.dragBefore('A');
  expect(ui.field()?.value).toBe(initialName);
  ui.app.click('save-edit');
  await ui.exportAndRun([group([b, a])]);
});

it.each([
  { title: '拖入', before: [group([a]), b, c], target: 'A', moved: [group([b, a]), c] },
  { title: '拖出', before: [group([a, b]), c], target: 'C', moved: [group([a]), b, c] },
  { title: '组内调序', before: [group([a, b]), c], target: 'A', moved: [group([b, a]), c] },
] as const)('组详情打开时$title B，再改名确认，导出和运行保留新位置及顺序', async ({ before, target, moved }) => {
  const ui = await editGroup([...before]);
  ui.dragBefore(target);
  expect((await ui.app.exported()).steps).toEqual(moved);
  expect(ui.field()?.value).toBe(initialName);
  ui.rename();
  ui.app.click('save-edit');
  await ui.exportAndRun([group(moved[0].children!, updatedName), ...moved.slice(1)]);
});

it('组名尚未应用时先提示处理编辑，拒绝拖入，保留输入及原稿，确认后可重新拖入', async () => {
  const original = [group([a]), b, c];
  const ui = await editGroup(original);
  ui.rename();
  const previous = ui.messages();
  ui.dragBefore('A');
  await vi.waitFor(() => {
    const feedback = ui.messages().filter(text => !previous.includes(text));
    expect(feedback.some(text => /先.{0,16}(?:应用|保存|确定|确认|取消|处理|完成)|(?:保存|确定|确认|应用).{0,10}(?:取消|关闭|放弃)/.test(text)),
      JSON.stringify(feedback)).toBe(true);
  });
  expect(ui.field()?.value).toBe(updatedName);
  expect((await ui.app.exported()).steps).toEqual(original);
  expect(ui.field()?.value).toBe(updatedName);
  ui.app.click('save-edit');
  expect((await ui.app.exported()).steps).toEqual([group([a], updatedName), b, c]);
  ui.dragBefore('A');
  await ui.exportAndRun([group([b, a], updatedName), c]);
});
