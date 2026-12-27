import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { chromium, type Browser, type Frame, type Page } from 'playwright';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { enumerateTargets, findTarget, type TargetEntry } from '../src/cdp/targets';
import { runCli } from '../src/cli';
import type { Script } from '../src/types/step';
import { independentDom } from './helpers/independent-dom';
import { independentFrameRealm, type FrameTransport } from './helpers/independent-frame-realm';

const raw = [{ id: 'orders-window', type: 'page', title: '订单主页', url: 'https://orders.test/' }];

// Model an attached page with verified native identity. The supplied renderer read can
// outlive its requested timeout, for example if an already dispatched CDP reply stalls.
function orderWindow(transport?: FrameTransport) {
  const { window } = independentDom('<title>订单主页</title>', 'https://orders.test/');
  onTestFinished(() => window.close());
  const elements = new Map<Frame, HTMLIFrameElement>();
  const children: Frame[] = [];
  const { parent: main, evaluate } = independentFrameRealm(window, transport,
    element => children.find(frame => elements.get(frame) === element));
  const page = {
    ...main, url: () => window.document.URL,
    isClosed: () => false, title: async () => raw[0].title, mainFrame: () => main,
    frames: () => [main, ...children], context: () => context,
  } as unknown as Page;
  const context = {
    pages: () => [page],
    newCDPSession: async () => ({
      send: async () => ({ targetInfo: { targetId: raw[0].id, type: 'page' } }),
      detach: async () => {},
    }),
  };
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context], isConnected: () => true, close: async () => {},
    newBrowserCDPSession: async () => ({
      send: async () => ({ targetInfos: raw.map(({ id, ...info }) => ({ ...info, targetId: id })) }),
      detach: async () => {},
    }),
  }) as unknown as Browser;
  const handles: { frame: Frame; dispose: () => Promise<void> }[] = [];
  function reload(frame: Frame) {
    const element = elements.get(frame)!;
    element.src = 'https://orders.test/item';
    const doc = element.contentDocument!;
    doc.open();
    doc.write('<!doctype html><title>订单明细</title><body></body>');
    doc.close();
    return doc;
  }
  function addFrame(read = async () => '订单明细') {
    const element: HTMLIFrameElement = window.document.createElement('iframe');
    element.name = '订单明细';
    window.document.body.append(element);
    const frame = {
      page: () => page, isDetached: () => !children.includes(frame),
      parentFrame: () => main, name: () => element.name, url: () => element.contentDocument!.URL,
      frameElement: async () => {
        const dispose = vi.fn(async () => {});
        handles.push({ frame, dispose });
        return {
          evaluate: async (callback: (element: HTMLIFrameElement) => unknown, arg?: unknown) => {
            const doc = element.contentDocument!;
            doc.title = await read();
            return evaluate(element, callback, arg);
          },
          dispose,
        };
      },
      locator: () => ({ evaluate: read }),
    } as unknown as Frame;
    elements.set(frame, element);
    reload(frame);
    children.push(frame);
    return frame;
  }
  return { browser, page, children, addFrame, handles, elements, reload };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const choice = '<select aria-label="配送"><option value="pickup">自提</option><option value="post">邮寄</option></select>';
const staleDocument = /(?:页面|文档|子页|子框架|上下文|目标|归属|身份|界面).{0,30}(?:更换|重建|变化|变更|已变|改变|重载|重新加载|销毁|切换|失效|移除|丢失|替换|脱离|不再|不一致|不匹配|不明|无法确认)|(?:无法|不能|未能)(?:核实|确认|验证).{0,20}(?:页面|文档|子页|归属|身份)|(?:frame|document|context|target|page).{0,35}(?:destroyed|navigat|changed|replaced|detached|stale|mismatch|invalid)|stale (?:frame|document|target)/i;

function layoutOrder(doc: Document) {
  const view = doc.defaultView!;
  const frame = doc.querySelector('iframe');
  const marker = doc.querySelector('p')!;
  const choice = doc.querySelector('select')!;
  const viewport = new view.DOMRect(0, 0, frame ? 640 : 220, frame ? 300 : 110);
  const boxes = new Map<HTMLElement, DOMRect>([
    [marker, new view.DOMRect(20, 10, 160, 28)],
    [choice, new view.DOMRect(20, 50, 160, 32)],
  ]);
  if (frame) boxes.set(frame, new view.DOMRect(250, 10, 220, 110));
  Object.defineProperties(view, { innerWidth: { value: viewport.width }, innerHeight: { value: viewport.height } });
  Object.defineProperties(view.HTMLElement.prototype, {
    getBoundingClientRect: { value(this: HTMLElement) { return boxes.get(this) ?? viewport; } },
    getClientRects: { value(this: HTMLElement) { return [this.getBoundingClientRect()]; } },
    clientWidth: { get(this: HTMLElement) { return this.getBoundingClientRect().width; } },
    clientHeight: { get(this: HTMLElement) { return this.getBoundingClientRect().height; } },
    offsetWidth: { get(this: HTMLElement) { return this.getBoundingClientRect().width; } },
    offsetHeight: { get(this: HTMLElement) { return this.getBoundingClientRect().height; } },
  });
  doc.elementFromPoint = (x, y) => {
    const inside = (box: DOMRect) => x >= box.left && x < box.right && y >= box.top && y < box.bottom;
    if (!inside(viewport)) return null;
    for (const [node, box] of boxes) if (node.isConnected && inside(box)) return node;
    return doc.body;
  };
}

// Measure the transport boundary of the real input event in the successful run.
// Replacing the document just before the same request reaches the renderer does
// not depend on a fixed number of identity checks or on their implementation.
async function replaySelection(byBusinessLine: boolean, reloadAt?: string) {
  let armed = false;
  const requests: string[] = [];
  const active = new AsyncLocalStorage<string>();
  let writeAt: string | undefined;
  let reloadedAt: string | undefined;
  const events: string[] = [];
  const controls: HTMLSelectElement[] = [];
  function mount(doc: Document, source: string) {
    doc.body.insertAdjacentHTML('beforeend', '<p>订单 A17</p>' + choice);
    const control = doc.querySelector('select')!;
    controls.push(control);
    const view = doc.defaultView!;
    // jsdom has no paint tree. This fixture has one visible marker above one select.
    view.Element.prototype.checkVisibility = function () { return this.isConnected; };
    Object.defineProperty(view.HTMLElement.prototype, 'innerText', {
      get(this: HTMLElement) {
        return this === doc.body ? Array.from(this.children, row => row.textContent).join('\n') : this.textContent;
      },
    });
    layoutOrder(doc);
    for (const type of ['input', 'change']) {
      control.addEventListener(type, () => {
        if (source === '原页' && type === 'input') writeAt = active.getStore();
        events.push([source, type, control.value].join('/'));
      });
    }
  }
  function transport(surface: 'host' | 'child'): FrameTransport {
    return (payload, deliver) => {
      if (!armed) return deliver();
      const request = surface + ':' + payload;
      requests.push(request);
      if (request === reloadAt && reloadedAt === undefined) {
        reloadedAt = request;
        mount(reload(frame), '新页');
      }
      return active.run(request, deliver);
    };
  }
  const { browser, addFrame, elements, reload } = orderWindow(transport('host'));
  const frame = addFrame();
  const element = elements.get(frame)!;
  const original = element.contentDocument!;
  const address = frame.url();
  mount(element.ownerDocument, '宿主');
  mount(original, '原页');
  const child = independentFrameRealm(() => element.contentDocument!.defaultView!, transport('child'));
  Object.assign(frame, child.parent, {
    title: async () => element.contentDocument!.title,
  });
  vi.spyOn(chromium, 'connectOverCDP').mockResolvedValueOnce(browser);
  vi.stubGlobal('fetch', async () => Response.json(raw));
  const adapter = new PlaywrightCdpAdapter();
  try {
    await adapter.connect({ port: 9432 });
    const targets = adapter.listTargets();
    const detail = targets.find(target => target.type === 'webview')!;
    expect(detail.title).toBe('订单明细');
    const select = { type: 'select', source: 'agent', locator: { role: 'combobox', name: '配送' }, params: { value: 'post' } } as const;
    const script: Script = {
      schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps: [
        { ...select, id: 'choose', target: byBusinessLine ? { frameText: '订单 A17', timeoutMs: 500 } : detail.id },
        { ...select, id: 'continue', target: raw[0].id },
      ],
    };
    const host = element.ownerDocument;
    expect(host.elementFromPoint(100, 66) === controls[0]).toBe(true);
    expect(host.elementFromPoint(350, 76) === element).toBe(true);
    expect(original.elementFromPoint(100, 66) === controls[1]).toBe(true);
    armed = true;
    // Deliberately shift the RPC order. A lookup by ordinal would now intercept a different request.
    if (reloadAt !== undefined) expect(await frame.evaluate(() => document.title)).toBe(detail.title);
    const result = await runCli({ adapter, script });
    armed = false;
    const desired = reloadAt ?? writeAt;
    expect(requests.filter(request => request === desired).length, '选择写入必须对应唯一传输请求').toBe(1);
    if (reloadAt !== undefined) {
      expect(reloadedAt === reloadAt, '两轮须命中同一渲染上下文、调用方式和请求内容').toBe(true);
      expect(element.contentDocument !== original, '测试必须实际重载同一 iframe').toBe(true);
      expect(element.contentDocument!.title).toBe(detail.title);
      expect(frame.url()).toBe(address);
      expect(element.contentDocument!.querySelector('select') === controls[2]).toBe(true);
      expect(element.contentDocument!.elementFromPoint(100, 66) === controls[2]).toBe(true);
    }
    return { result, events, writeAt, values: controls.map(control => control.value) };
  } finally {
    active.disable();
    await adapter.disconnect();
  }
}

describe('同源子页面发现不阻塞其它页面，也不复用旧目标', () => {
  it('传输夹具在原文档执行普通对象句柄的表达式和回调，换页后两者均失效', async () => {
    const { addFrame, elements, reload } = orderWindow();
    const frame = addFrame();
    const element = elements.get(frame)!;
    const realm = independentFrameRealm(() => element.contentDocument!.defaultView!).parent;
    const handle = await realm.evaluateHandle(() => ({ doc: document }));
    try {
      expect(handle.asElement()).toBeNull();
      expect(await handle.evaluate('document.title')).toBe('订单明细');
      expect(await handle.evaluate(value => (value as { doc: Document }).doc === document)).toBe(true);
      const replacement = reload(frame);
      await expect(handle.evaluate('document.title = "误写"')).rejects.toThrow(/context/i);
      await expect(handle.evaluate(() => { document.title = '误写'; })).rejects.toThrow(/context/i);
      expect(replacement.title).toBe('订单明细');
    } finally { await handle.dispose(); }
  });

  it.each([false, true])('下拉选择送达前同一 iframe 同址重载时，不写入新文档，也不继续后续步骤（按业务行定位 %s）', async byBusinessLine => {
    const control = await replaySelection(byBusinessLine);
    expect(control.result).toEqual({ ok: true });
    expect(control.values).toEqual(['post', 'post']);
    expect(control.events).toEqual(['原页/input/post', '原页/change/post', '宿主/input/post', '宿主/change/post']);
    expect(control.writeAt).toBeDefined();
    const raced = await replaySelection(byBusinessLine, control.writeAt);
    expect.soft(raced.values).toEqual(['pickup', 'pickup', 'pickup']);
    expect.soft(raced.events).toEqual([]);
    expect(raced.result).toMatchObject({ ok: false, failedStepId: 'choose', error: expect.stringMatching(staleDocument) });
    expect(raced.result.error).not.toMatch(/TypeError|ReferenceError|SyntaxError/);
  });

  it('同一 Frame 加载同地址同标题的新文档后，旧编号失效，新编号仅指向当前文档', async () => {
    const { browser, addFrame, reload, elements } = orderWindow();
    const frame = addFrame();
    const element = elements.get(frame)!;
    const firstDocument = element.contentDocument!;
    const address = frame.url();
    const first = await enumerateTargets(browser, raw);
    const { id: originalId, title } = first.find(entry => entry.frame === frame)!.info;
    expect(originalId).toMatch(/\S/);
    expect(title).toBe('订单明细');
    const unchanged = await enumerateTargets(browser, raw, undefined, first);
    expect(findTarget(unchanged, originalId)?.frame).toBe(frame);

    const current = reload(frame);
    expect(element.contentDocument).toBe(current);
    expect(current).not.toBe(firstDocument);
    expect(frame.url()).toBe(address);
    expect(current.title).toBe(title);
    const refreshed = await enumerateTargets(browser, raw, undefined, unchanged);
    expect(findTarget(refreshed, originalId)).toBeUndefined();
    const replacement = refreshed.filter(entry => entry.frame === frame);
    expect(replacement).toHaveLength(1);
    const next = replacement[0].info.id;
    expect(next).toMatch(/\S/);
    expect(next).not.toBe(originalId);
    expect(findTarget(refreshed, next)?.frame).toBe(frame);
    const again = await enumerateTargets(browser, raw, undefined, refreshed);
    expect(findTarget(again, originalId)).toBeUndefined();
    expect(findTarget(again, next)?.frame).toBe(frame);
  });

  it('每次刷新只读取一次每个子页，成功和异常均释放宿主元素句柄', async () => {
    const { browser, addFrame, handles } = orderWindow();
    const available = vi.fn(async () => '订单明细');
    const inaccessible = vi.fn(async () => { throw new Error('Frame detached during evaluation'); });
    const ready = addFrame(available);
    const absent = addFrame(inaccessible);
    const entries = await enumerateTargets(browser, raw);
    expect(entries.some(entry => entry.frame === ready)).toBe(true);
    expect(entries.some(entry => entry.frame === absent)).toBe(false);
    expect(available).toHaveBeenCalledTimes(1);
    expect(inaccessible).toHaveBeenCalledTimes(1);
    for (const frame of [ready, absent]) {
      const owned = handles.filter(handle => handle.frame === frame);
      expect(owned).toHaveLength(1);
      expect(owned[0].dispose).toHaveBeenCalledTimes(1);
    }
  });

  it('一秒后可取得主页面和正常的同级子页面，重复刷新不堆积探测或接纳迟到结果', async () => {
    vi.useFakeTimers();
    const { browser, page, addFrame, handles } = orderWindow();
    let release!: (title: string) => void;
    const delayed = new Promise<string>(resolve => { release = resolve; });
    const read = vi.fn(() => delayed);
    const stalled = addFrame(read);
    const ready = addFrame();
    const published: TargetEntry[][] = [];
    const pending: Promise<void>[] = [];
    for (let round = 1; round <= 3; round++) {
      pending.push(enumerateTargets(browser, raw, undefined, published.at(-1)).then(entries => {
        published.push(entries);
      }));
      await vi.advanceTimersByTimeAsync(1001);
      expect.soft(published.length, '第 ' + round + ' 次刷新应已返回').toBe(round);
      const entries = published[round - 1];
      if (entries) {
        expect.soft(findTarget(entries, raw[0].id)?.page).toBe(page);
        expect.soft(entries.some(entry => entry.frame === ready)).toBe(true);
        expect.soft(entries.some(entry => entry.frame === stalled)).toBe(false);
      }
    }
    expect.soft(read).toHaveBeenCalledTimes(1);
    release('迟到的标题');
    await Promise.all(pending);
    await vi.advanceTimersByTimeAsync(0);
    for (const handle of handles) expect(handle.dispose).toHaveBeenCalledTimes(1);
    for (const entries of published) {
      expect(findTarget(entries, raw[0].id)?.page).toBe(page);
      expect(entries.some(entry => entry.frame === ready)).toBe(true);
      expect.soft(entries.some(entry => entry.frame === stalled)).toBe(false);
    }
    // A late success no longer describes this document. An inaccessible frame must stay
    // absent on the next refresh, and a later successful read can make it available again.
    read.mockRejectedValueOnce(new Error('Frame inaccessible'));
    const inaccessible = await enumerateTargets(browser, raw, undefined, published.at(-1));
    expect(inaccessible.some(entry => entry.frame === stalled)).toBe(false);
    expect(inaccessible.some(entry => entry.frame === ready)).toBe(true);
    read.mockResolvedValueOnce('恢复的订单');
    const recovered = await enumerateTargets(browser, raw, undefined, inaccessible);
    expect(recovered.some(entry => entry.frame === stalled)).toBe(true);
    expect(read).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])('原生清单与回退路径切换时同名替换不能接收旧 ID，首次有清单为 %s', async startRaw => {
    const { browser, children, addFrame } = orderWindow();
    let previous: TargetEntry[] = [];
    const retired = new Set<string>();
    for (let generation = 0; generation < 2; generation++) {
      children.length = 0;
      const current = addFrame();
      const issued = new Set<string>();
      for (const native of [startRaw, !startRaw]) {
        previous = await enumerateTargets(browser, native ? raw : undefined, undefined, previous);
        for (const id of retired) expect.soft(findTarget(previous, id)?.info.id, '旧标识已失效').toBeUndefined();
        const frames = previous.filter(entry => entry.info.type === 'webview');
        expect(frames).toHaveLength(1);
        expect(frames[0].frame).toBe(current);
        issued.add(frames[0].info.id);
      }
      expect.soft(issued.size, '原对象跨路径使用同一标识').toBe(1);
      for (const id of issued) retired.add(id);
    }
  });
});
