import { EventEmitter } from 'node:events';
import { chromium, errors, type Browser } from 'playwright';
import { PNG } from 'pngjs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import { KernelSession } from '../src/session/kernel-session';
import type { Script, Step } from '../src/types/step';
import { independentDom } from './helpers/independent-dom';
import { independentFrameRealm, layoutFlatDocument, type FrameTransport } from './helpers/independent-frame-realm';

type Surface = 'page' | 'frame';
type Entry = 'cli' | 'session';
type Write = 'select' | 'eval' | 'fill';
const losses = {
  closed: 'Target page, context or browser has been closed',
  destroyed: 'Execution context was destroyed, most likely because of a navigation.',
  crashed: 'page.evaluate: Target crashed',
  timeout: 'locator.fill: Timeout 5000ms exceeded.',
};
type Fault = keyof typeof losses | 'confirmed' | 'missing' | 'syntax' | 'replaced' | 'preparation' | 'lookupTimeout' | 'covered';
const uncertain = /结果未确认|结果不确定|(?:result|outcome).{0,16}(?:unconfirmed|unknown|uncertain)/i;
// The prohibition must govern the repeated write itself, not an earlier "不要等待".
const repeatWrite = /(?:自动|直接|盲目|立即|手动)*(?:重试|重发|重跑|重放|(?:再|再次|重新|重复)(?:提交|发送|派发|执行|写入|尝试|操作))/;
const noRetry = new RegExp('(?:勿|不要|不可|禁止|不能|不得|不允许|严禁)' + repeatWrite.source);
const encouragesRetry = new RegExp('(?<!不)(?:可以|允许|建议|仍可|也可|但可|请|务必)' + repeatWrite.source);
const reasons = {
  closed: /关闭|断开|断连|连接.{0,4}(?:中断|失效|丢失)|closed|disconnect/i,
  destroyed: /上下文.{0,8}(?:销毁|失效)|context was destroyed/i,
  crashed: /崩溃|crashed/i,
  timeout: /超时|timeout|timed out/i,
};
const form = `<select id="state"><option value="new">New</option><option value="done">Done</option></select>
  <button id="commit">Commit</button><button id="next">Next</button>
  <div id="editor" role="textbox" tabindex="0" aria-label="Memo"></div><output>draft</output>`;
const png = PNG.sync.write(new PNG({ width: 640, height: 360 }));

// Locator methods create their handles in the corresponding Playwright realm.
// An element captured by evaluateHandle stays bound if the selector later changes.
type Realm = ReturnType<typeof independentFrameRealm>['parent'];
type Handle = Awaited<ReturnType<Realm['evaluateHandle']>>;
function locators(realm: Realm, doc: Document, beforeLookup?: () => void) {
  const fill = (handle: Handle, text: string) => handle.evaluate((element, value) => {
    if (!(element instanceof HTMLInputElement)) throw new Error('Expected a native input');
    element.focus();
    element.value = String(value);
    element.dispatchEvent(new InputEvent('input', { bubbles: true, data: element.value }));
  }, text);
  function withFocus(handle: Handle): Handle {
    const evaluateHandle = handle.evaluateHandle;
    Object.assign(handle, {
      evaluateHandle: async (...args: Parameters<typeof evaluateHandle>): Promise<Handle> =>
        withFocus(await evaluateHandle(...args)),
    });
    if (handle.asElement()) {
      Object.assign(handle, {
        focus: () => handle.evaluate(element => (element as HTMLElement).focus()),
        fill: (text: string) => fill(handle, text),
      });
    }
    return handle;
  }
  const create = realm.evaluateHandle;
  realm.evaluateHandle = async (...args) => withFocus(await create(...args));
  function locate(css: string, index?: number) {
    const nodes = () => { beforeLookup?.(); return [...doc.querySelectorAll(css)]; };
    async function withSubject<T>(kind: 'one' | 'all' | 'fill', operation: (handle: Handle) => Promise<T>) {
      // Resolving a locator inside an already dispatched fill is not a preflight read.
      if (kind !== 'fill') beforeLookup?.();
      const subject = await realm.evaluateHandle(arg => {
        const { css, index, all } = arg as { css: string; index?: number; all: boolean };
        const matches = [...document.querySelectorAll(css)];
        if (all) return index === undefined ? matches : matches.slice(index, index + 1);
        if (index === undefined && matches.length > 1) throw new Error('Ambiguous fixture control');
        const match = matches[index ?? 0];
        if (!match) throw new Error('Fixture control not found');
        return match;
      }, { css, index, all: kind === 'all' });
      try { return await operation(subject); }
      finally { await subject.dispose(); }
    }
    return {
      first: () => locate(css, 0), nth: (n: number) => locate(css, n),
      count: async () => index === undefined ? nodes().length : Number(!!nodes()[index]),
      isVisible: async () => !!nodes()[index ?? 0]?.getClientRects().length,
      fill: (text: string) => withSubject('fill', handle => fill(handle, text)),
      evaluate: (...args: Parameters<Handle['evaluate']>) => withSubject('one', handle => handle.evaluate(...args)),
      evaluateAll: (...args: Parameters<Handle['evaluate']>) => withSubject('all', handle => handle.evaluate(...args)),
      evaluateHandle: (...args: Parameters<Handle['evaluateHandle']>) => withSubject('one', handle => handle.evaluateHandle(...args)),
    };
  }
  return locate;
}

// The two documents intentionally expose the same controls. Record writes outside
// both documents and lose a reply only after the corresponding event was observed.
async function replay(surface: Surface, entry: Entry, action: Write, fault: Fault) {
  const { window } = independentDom('<title>Desk</title>' + form +
    '<iframe name="order" style="border:0"></iframe>', 'https://desk.test/');
  const adapter = new PlaywrightCdpAdapter();
  let kernel: KernelSession;
  onTestFinished(async () => {
    try { kernel?.dispose(); await adapter.disconnect(); }
    finally { window.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });
  const iframe: HTMLIFrameElement = window.document.querySelector('iframe');
  iframe.src = 'https://desk.test/order';
  const detail = iframe.contentDocument!;
  detail.open();
  detail.write('<!doctype html><title>Order</title>' + form);
  detail.close();
  const documents: Record<Surface, Document> = { page: window.document, frame: detail };
  const selected = documents[surface];
  const original = selected.querySelector('select')!;
  const native = fault === 'timeout' || fault === 'lookupTimeout';
  if (native) selected.getElementById('editor')!.outerHTML = '<input id="editor" value="draft">';
  const events: string[] = [];
  const captures: number[] = [];
  const highlights: number[] = [];
  const insertions: string[] = [];
  let selections = 0;
  let lost: string | undefined;
  function interrupt(phase: string, reason: keyof typeof losses): never {
    lost = phase;
    if (reason === 'timeout') throw new errors.TimeoutError(losses.timeout);
    throw new Error(losses[reason]);
  }
  const receiptLost = fault === 'closed' || fault === 'destroyed' || fault === 'crashed' || fault === 'timeout';
  const wire = (name: Surface): FrameTransport => async (_, deliver) => {
    const before = events.length;
    const result = await deliver();
    if (!lost && events.length > before && receiptLost) {
      interrupt(name + ':' + events.at(-1), fault);
    }
    return result;
  };
  for (const name of ['page', 'frame'] as const) {
    const doc = documents[name];
    const view = doc.defaultView!;
    const bounds = new view.DOMRect(0, 0, name === 'page' ? 640 : 240, name === 'page' ? 360 : 200);
    const controls = [...doc.querySelectorAll('select,button,#editor')];
    layoutFlatDocument(doc, bounds, node => {
      if (node === iframe) return new view.DOMRect(300, 40, 240, 200);
      const index = controls.findIndex(control => control.id === node.id);
      return index < 0 ? undefined : new view.DOMRect(10, 10 + 40 * index, 160, 30);
    });
    Object.defineProperty(view.HTMLElement.prototype, 'scrollIntoView', { value() {} });
    class IntersectionEntry {
      constructor(private readonly visible: boolean) {}
      get isVisible() { return this.visible; }
    }
    Object.assign(view, {
      IntersectionObserverEntry: IntersectionEntry,
      IntersectionObserver: class {
        readonly trackVisibility = true;
        private readonly targets = new Set<Element>();
        constructor(readonly notify: (entries: object[]) => void) {}
        observe(target: Element) {
          this.targets.add(target);
          const rect = target.getBoundingClientRect();
          const x = Math.max(rect.left, bounds.left), y = Math.max(rect.top, bounds.top);
          const width = Math.max(0, Math.min(rect.right, bounds.right) - x);
          const height = Math.max(0, Math.min(rect.bottom, bounds.bottom) - y);
          const isIntersecting = width > 0 && height > 0;
          const intersectionRect = new view.DOMRect(x, y, width, height);
          // The opaque foreground panel can cover only one control, far from the frame center.
          const covered = [...doc.querySelectorAll<HTMLElement>('body *')].some(panel => {
            if (target.contains(panel) || panel.contains(target)) return false;
            const other = panel.getBoundingClientRect();
            const left = Math.max(x, other.left), right = Math.min(x + width, other.right);
            const top = Math.max(y, other.top), bottom = Math.min(y + height, other.bottom);
            return left < right && top < bottom && view.getComputedStyle(panel).opacity !== '0' &&
              doc.elementFromPoint((left + right) / 2, (top + bottom) / 2) === panel;
          });
          const entry = Object.assign(new IntersectionEntry(isIntersecting && target.checkVisibility() && !covered), {
            target, isIntersecting, boundingClientRect: rect, intersectionRect, rootBounds: bounds,
            intersectionRatio: isIntersecting ? width * height / (rect.width * rect.height) : 0,
          });
          queueMicrotask(() => { if (this.targets.has(target)) this.notify([entry]); });
        }
        disconnect() { this.targets.clear(); }
      },
    });
    for (const type of ['input', 'change', 'click']) doc.addEventListener(type, event => {
      const control = event.target as HTMLElement;
      if (control.tagName === 'SELECT') events.push(name + ':' + type + ':' + (control as HTMLSelectElement).value);
      else events.push(name + ':' + type + ':' + control.id);
    }, true);
  }

  if (fault === 'covered') {
    // Only the child select is covered in host coordinates. The rest of the iframe is exposed.
    const page = documents.page;
    const panel = page.createElement('aside');
    panel.style.cssText = 'position:fixed;left:310px;top:50px;width:160px;height:30px;z-index:1;background:white';
    page.body.append(panel);
    expect(detail.elementFromPoint(90, 25) === original).toBe(true);
    expect(page.elementFromPoint(390, 65) === panel).toBe(true);
    expect(page.elementFromPoint(390, 80) === iframe).toBe(true);
    expect(page.elementFromPoint(90, 25) === page.querySelector('select')).toBe(true);
    expect(page.elementFromPoint(640, 100)).toBeNull();
  }

  // Model an application that applies textupdate to its own visible draft.
  // The keyboard transport has no authority to mark the application as updated.
  const view = selected.defaultView!;
  class Editor extends view.EventTarget {
    text = 'draft';
    selectionStart = 5;
    selectionEnd = 5;
    updateSelection(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end; }
    updateText(start: number, end: number, text: string) { this.text = this.text.slice(0, start) + text + this.text.slice(end); }
  }
  Object.assign(view, { EditContext: Editor });
  const editor = new Editor();
  const host = selected.getElementById('editor')!;
  if (!native) Object.assign(host, { editContext: editor });
  host.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      editor.updateSelection(0, editor.text.length);
      selections++;
    }
  });
  editor.addEventListener('textupdate', event => {
    const text = (event as Event & { text: string }).text;
    editor.updateText(editor.selectionStart, editor.selectionEnd, text);
    editor.updateSelection(editor.text.length, editor.text.length);
    selected.querySelector('output')!.textContent = editor.text;
    events.push(surface + ':textupdate:' + editor.text);
  });
  const keyboard = {
    async press(key: string) {
      if (!/^(?:ControlOrMeta|Control|Meta)\+(?:A|KeyA)$/i.test(key)) throw new Error('Unexpected key ' + key);
      selected.activeElement!.dispatchEvent(new view.KeyboardEvent('keydown', { key: 'a', ctrlKey: true }));
      if (fault === 'preparation') interrupt('selection', 'closed');
    },
    async insertText(text: string) {
      insertions.push(text);
      if (selected.activeElement !== host) throw new Error('Input sent without focusing the editor');
      editor.dispatchEvent(Object.assign(new view.Event('textupdate'), { text }));
      if (!lost && (fault === 'closed' || fault === 'destroyed')) interrupt('insertText', fault);
    },
  };

  const main = independentFrameRealm(window, wire('page'), element => element === iframe ? child : null);
  const detailRealm = independentFrameRealm(detail.defaultView!, wire('frame')).parent;
  const pageLocator = locators(main.parent, documents.page, fault !== 'lookupTimeout' ? undefined : () => {
    lost = 'lookup';
    throw new errors.TimeoutError('locator.evaluateAll: Timeout 5000ms exceeded.');
  });
  const frameLocator = locators(detailRealm, detail);
  const page: object = Object.assign(new EventEmitter(), {
    ...main.parent, keyboard, locator: pageLocator,
    isClosed: () => false, title: async () => 'Desk', url: () => window.document.URL,
    mainFrame: () => main.parent, frames: () => [main.parent, child], context: () => context,
    screenshot: async () => {
      captures.push(events.length);
      // Only the fixture's target overlay covers the control in this document.
      // A plain viewport capture cannot trigger the replacement.
      const box = (action === 'fill' ? host : original).getBoundingClientRect();
      const outline = [...selected.querySelectorAll<HTMLElement>('[style]')].some(element => {
        if (!['absolute', 'fixed'].includes(element.style.position)) return false;
        const rect = element.getBoundingClientRect();
        return rect.left <= box.left && rect.top <= box.top && rect.right >= box.right && rect.bottom >= box.bottom;
      });
      if (outline) {
        highlights.push(events.length);
        if (fault === 'replaced' && original.isConnected) original.replaceWith(original.cloneNode(true));
      }
      return png;
    },
  });
  Object.assign(main.parent, { page: () => page, isDetached: () => false, url: () => window.document.URL, parentFrame: () => null });
  const child = {
    ...detailRealm, locator: frameLocator,
    name: () => iframe.name, title: async () => detail.title, url: () => detail.URL, isDetached: () => !iframe.isConnected,
    page: () => page, parentFrame: () => main.parent,
    frameElement: async () => ({
      evaluate: (read: (el: HTMLIFrameElement) => unknown, arg?: unknown) => main.evaluate(iframe, read, arg),
      dispose: async () => {},
    }),
  };
  const context = {
    pages: () => [page],
    newCDPSession: async () => ({
      send: async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'host', type: 'page' } };
        throw new Error('Unexpected CDP method ' + method);
      },
      detach: async () => {},
    }),
  };
  const browser = Object.assign(new EventEmitter(), { contexts: () => [context], isConnected: () => true, close: async () => {} });
  vi.spyOn(chromium, 'connectOverCDP').mockResolvedValueOnce(browser as unknown as Browser)
    .mockRejectedValue(new Error('Unexpected second connection'));
  vi.stubGlobal('fetch', async () => ({ ok: false }));
  await adapter.connect({ port: 9432 });
  const targets = adapter.listTargets();
  const desk = targets.find(item => item.type === 'page')!.id;
  const order = targets.find(item => item.type === 'webview' && item.title === 'Order')!.id;
  expect(order).not.toBe(desk);
  const target = surface === 'page' ? desk : order;
  const first: Step = action === 'eval'
    ? { id: 'write', type: action, source: 'agent', target, params: {
      code: fault === 'syntax' ? 'document.getElementById("commit").click(;' : 'document.getElementById("commit").click()',
    } }
    : { id: 'write', type: action, source: 'agent', target,
      locator: { css: fault === 'missing' ? '#absent' : action === 'select' ? '#state' : '#editor' },
      params: { value: 'done' } };
  const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'Desk' }, steps: [
    first, { id: 'advance', type: 'eval', source: 'agent', target: desk, params: { code: 'document.getElementById("next").click()' } },
  ] };
  kernel = new KernelSession(adapter, () => {});
  const result = entry === 'session' ? await kernel.playback(script) : await runCli({ adapter, script });
  const wrote = receiptLost || fault === 'confirmed';
  const effect = action === 'select' ? [surface + ':input:done', surface + ':change:done']
    : [surface + (action === 'eval' ? ':click:commit' : native ? ':input:editor' : ':textupdate:done')];
  const expected = wrote ? [...effect] : [];
  if (fault === 'confirmed') expected.push('page:click:next');
  if (fault === 'replaced' || (action !== 'eval' && wrote)) {
    expect(highlights.includes(0), JSON.stringify({ result, captures, highlights })).toBe(entry === 'session');
  }
  expect(events, JSON.stringify(result)).toEqual(expected);
  const editedContext = action === 'fill' && !native;
  expect(insertions, JSON.stringify(result)).toEqual(editedContext && wrote ? ['done'] : []);
  if (native) expect((host as HTMLInputElement).value).toBe(wrote ? 'done' : 'draft');
  if (fault === 'preparation') expect(selections).toBe(1);
  expect(lost).toBe(receiptLost ? editedContext ? 'insertText' : surface + ':' + effect.at(-1)
    : fault === 'preparation' ? 'selection' : fault === 'lookupTimeout' ? 'lookup' : undefined);
  expect(original.isConnected).toBe(fault !== 'replaced');
  for (const [name, doc] of Object.entries(documents)) {
    expect(doc.querySelector('select')!.value).toBe(name === surface && wrote && action === 'select' ? 'done' : 'new');
    expect(doc.querySelector('output')!.textContent).toBe(name === surface && wrote && editedContext ? 'done' : 'draft');
  }
  if (fault === 'replaced') expect(original.value).toBe('new');
  if (action === 'select' && wrote) expect(captures.includes(0)).toBe(entry === 'session');
  if (receiptLost) expect.soft(captures.filter(count => count > 0), '失联后不能另拍当前界面').toEqual([]);
  if (entry === 'session') {
    const { run, mode } = kernel.state;
    expect(mode).toBe('idle');
    expect(run?.result).toMatchObject(result);
    expect(run?.steps).toEqual(fault === 'confirmed' ? { write: 'pass', advance: 'pass' } : { write: 'fail' });
    expect.soft(run?.status, result.error).toBe(fault === 'confirmed' ? 'passed' : receiptLost ? 'unknown' : 'failed');
  }
  if (fault === 'confirmed') {
    expect(result).toMatchObject({ ok: true });
    return;
  }
  expect(result).toMatchObject({ ok: false, failedStepId: 'write', error: expect.stringMatching(/\S/) });
  if (receiptLost) {
    expect.soft(result.error).toMatch(reasons[fault]);
    expect.soft(result.error).toMatch(uncertain);
    expect.soft(result.error).toMatch(noRetry);
    expect.soft(result.error).not.toMatch(encouragesRetry);
    expect.soft(result.error).not.toMatch(/未(?:发出|派发|执行)(?:任何)?(?:业务)?(?:动作|写入)|仅有读取|只读操作/);
  } else {
    expect(result.error).not.toMatch(uncertain);
    if (fault === 'missing') expect(result.error).toMatch(/未找到|找不到|不存在|not found|no match/i);
    if (fault === 'syntax') expect(result.error).toMatch(/语法|syntax|unexpected token/i);
    if (fault === 'replaced') expect(result.error).toMatch(/替换|变化|变更|改变|脱离|失效|移除|replaced|detached|changed/i);
    if (fault === 'preparation') expect(result.error).toMatch(reasons.closed);
    if (fault === 'lookupTimeout') expect(result.error).toMatch(reasons.timeout);
    if (fault === 'covered') expect(result.error).toMatch(/遮挡|阻挡|挡住|覆盖|不可见|无法命中|拦截|obscured|covered|occluded/i);
  }
}

describe.each(['page', 'frame'] as const)('%s 写操作回执', surface => {
  describe.each(['cli', 'session'] as const)('%s', entry => {
    for (const action of ['select', 'eval', 'fill'] as const) {
      it.each(['confirmed', 'closed', 'destroyed'] as const)(action + ' 的回执为 %s 时按实际派发阶段报告',
        fault => replay(surface, entry, action, fault));
    }
    it('目标缺失时未派发选择', () => replay(surface, entry, 'select', 'missing'));
    it('可信脚本语法错误时明确失败', () => replay(surface, entry, 'eval', 'syntax'));
    it('编辑准备失联时未发出正文', () => replay(surface, entry, 'fill', 'preparation'));
  });
  it('预拍中同名控件被替换时不能改写新控件', () => replay(surface, 'session', 'select', 'replaced'));
});

it('可信脚本触发提交后页面崩溃，回执未确认', () => replay('page', 'session', 'eval', 'crashed'));
it('普通文本框已收到填写事件后回执超时，禁止重发', () => replay('page', 'cli', 'fill', 'timeout'));
it('普通文本框定位超时时未派发填写', () => replay('page', 'cli', 'fill', 'lookupTimeout'));
it('父页只挡住子页下拉框时不写入同名控件或继续后继步骤', () => replay('frame', 'cli', 'select', 'covered'));
