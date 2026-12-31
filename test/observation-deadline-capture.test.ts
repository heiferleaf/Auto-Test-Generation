import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { chromium, type Browser } from 'playwright';
import { PNG } from 'pngjs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import { KernelSession } from '../src/session/kernel-session';
import type { Step } from '../src/types/step';
import { gate } from './helpers/independent-default-operation-context';
import { independentDom } from './helpers/independent-dom';
import { independentFrameRealm } from './helpers/independent-frame-realm';

const png = readFileSync(new URL('./fixtures/independent-png/blue-2x1-stored.png', import.meta.url));
const viewport = new PNG({ width: 400, height: 300 });
for (let y = 100; y < 180; y++) for (let x = 100; x < 260; x++) viewport.data.writeUInt32BE(0x1534feff, (400 * y + x) * 4);
const scene = PNG.sync.write(viewport);
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const timeoutMs = 1000;
const expired = { ok: false, failedStepId: 'receipt', error: expect.stringMatching(/超时|时限|期限|timed?\s*out|deadline/i) };

// Hold a successful browser reply. Record every new browser operation separately from cleanup.
async function invoiceDesk({ stallVisibility = false } = {}) {
  const { window } = independentDom('<title>Desk</title><button id="post">Post</button><iframe name="Invoice" style="border:0"></iframe>', 'https://desk.test/');
  const frame: HTMLIFrameElement = window.document.querySelector('iframe');
  frame.src = 'https://desk.test/item';
  const doc = frame.contentDocument!;
  doc.open();
  doc.write('<!doctype html><title>Invoice</title><p>invoice 202</p>');
  doc.close();
  const view = doc.defaultView!;
  const adapter = new PlaywrightCdpAdapter();
  let kernel: KernelSession;
  const hold = gate();
  onTestFinished(async () => {
    hold.release();
    try { if (vi.isFakeTimers()) await tick(10_001); }
    finally {
      vi.useRealTimers();
      try { kernel?.dispose(); await adapter.disconnect(); }
      finally {
        for (const observer of observers) observer.disconnect();
        window.close(); vi.restoreAllMocks(); vi.unstubAllGlobals();
      }
    }
  });
  const posted = vi.fn();
  window.document.querySelector('#post').addEventListener('click', posted);
  const live = new Set<object>();
  const observers = new Set<{ disconnect(): void }>();
  let pageReads = 0;
  let observing = false;
  const signals: AbortSignal[] = [];
  const NativeController = view.AbortController;
  view.AbortController = class extends NativeController {
    constructor() { super(); signals.push(this.signal); }
  };
  for (const w of [window, view]) {
    const top = w === window;
    // A stalled renderer cannot deliver its own fallback timer either. The
    // executor's clock still advances and a cancellation can reach this realm.
    if (stallVisibility) w.setTimeout = () => -1;
    const bounds = new w.DOMRect(0, 0, top ? 400 : 160, top ? 300 : 80);
    Object.defineProperties(w, { innerWidth: { value: bounds.width }, innerHeight: { value: bounds.height } });
    w.Element.prototype.checkVisibility = function () { pageReads++; return this.isConnected; };
    Object.defineProperties(w.HTMLElement.prototype, {
      getBoundingClientRect: { value(this: Element) {
        pageReads++;
        if (this === frame) return new w.DOMRect(100, 100, 160, 80);
        return this.matches('button,p') ? new w.DOMRect(10, 10, 60, 30) : bounds;
      } },
      getClientRects: { value(this: Element) { return [this.getBoundingClientRect()]; } },
      ...Object.fromEntries(['clientWidth', 'offsetWidth', 'clientHeight', 'offsetHeight'].map(key => [key, {
        get(this: Element) { return this.getBoundingClientRect()[key.endsWith('Width') ? 'width' : 'height']; },
      }])),
      innerText: { get(this: Element) {
        pageReads++;
        return this === w.document.body ? Array.from(this.children, node => node.textContent).join('\n') : this.textContent;
      } },
    });
    w.document.elementFromPoint = (x: number, y: number) => top && x >= 100 && y >= 100 ? frame
      : x >= 10 && x < 70 && y >= 10 && y < 40 ? w.document.querySelector('p,button') : w.document.body;
    w.IntersectionObserverEntry = class { get isVisible() { return true; } };
    w.IntersectionObserver = class {
      readonly trackVisibility = true;
      readonly targets = new Set<Element>();
      constructor(readonly notify: (entries: object[]) => void) {}
      observe(target: Element) {
        observing = true;
        this.targets.add(target);
        observers.add(this);
        live.add(this);
        if (stallVisibility) return;
        const rect = target.getBoundingClientRect();
        queueMicrotask(() => this.notify([{ target, isIntersecting: true, isVisible: true, intersectionRatio: 1,
          boundingClientRect: rect, intersectionRect: rect, rootBounds: bounds }]));
      }
      unobserve(target: Element) { this.targets.delete(target); if (!this.targets.size) this.disconnect(); }
      disconnect() { this.targets.clear(); observers.delete(this); live.delete(this); }
    };
  }
  const requests: string[] = [];
  let block = '', held = false;
  async function reply<T>(kind: string, result: T) {
    requests.push(kind);
    if (kind === block && !held) { held = true; await hold.wait(); }
    return result;
  }
  function track<T extends { dispose(): Promise<void> }>(handle: T) {
    live.add(handle);
    const dispose = handle.dispose;
    handle.dispose = async () => { await dispose(); live.delete(handle); };
    return handle;
  }
  // A handle returned by another handle owns a distinct renderer reference.
  type Realm = ReturnType<typeof independentFrameRealm>['parent'];
  type Handle = Awaited<ReturnType<Realm['evaluateHandle']>>;
  let receiver: Handle | undefined;
  function trackHandle(handle: Handle): Handle {
    const nested = handle.evaluateHandle;
    const evaluate = handle.evaluate;
    return track(Object.assign(handle, {
      evaluate: (...args: Parameters<typeof evaluate>) => {
        const previous = receiver;
        receiver = handle;
        try { return evaluate(...args); }
        finally { receiver = previous; }
      },
      evaluateHandle: async (...args: Parameters<typeof nested>): Promise<Handle> => trackHandle(await nested(...args)),
    }));
  }
  function trackRealm(realm: Realm) {
    const create = realm.evaluateHandle;
    realm.evaluateHandle = async (...args) => trackHandle(await create(...args));
  }
  const main = independentFrameRealm(window, (_, deliver) => reply('host', deliver()), element => element === frame ? child : null);
  trackRealm(main.parent);
  Object.assign(main.parent, { isDetached: () => false, page: () => page, url: () => window.document.URL, parentFrame: () => null });
  const locate = (count: number) => {
    const locator = { count: () => reply('count', count), first: (): object => locator, screenshot: () => reply('element shot', png) };
    return locator;
  };
  const page: object = Object.assign(new EventEmitter(), {
    ...main.parent, isClosed: () => false, title: async () => 'Desk', url: () => window.document.URL,
    mainFrame: () => main.parent, frames: () => [main.parent, child], context: () => context,
    evaluateHandle: async (...args: Parameters<typeof main.parent.evaluateHandle>) => {
      const handle = await main.parent.evaluateHandle(...args);
      Object.assign(handle, { screenshot: () => reply('element shot', png) });
      return handle.asElement() ? reply('element', handle) : handle;
    },
    locator: (css: string) => locate(window.document.querySelectorAll(css).length),
    getByText: (text: string) => locate(Number(text === 'Post')),
    screenshot: ({ clip }: { clip?: { x: number; y: number; width: number; height: number } } = {}) => {
      if (!clip) return reply('page shot', scene);
      const cut = new PNG({ width: clip.width, height: clip.height });
      PNG.bitblt(viewport, cut, clip.x, clip.y, clip.width, clip.height, 0, 0);
      return reply('page shot', PNG.sync.write(cut));
    },
  });
  const readings: boolean[] = [];
  let measured: { handle: Handle; signal: AbortSignal } | undefined;
  const detailRealm = independentFrameRealm(view, async (_, deliver) => {
    const handle = receiver;
    const original = measured;
    const armed = original && !original.signal.aborted;
    const reads = pageReads;
    const priorSignals = signals.length;
    observing = false;
    const result = await deliver();
    if (result && typeof result === 'object' && 'matchesText' in result && typeof result.matchesText === 'boolean') {
      readings.push(result.matchesText);
    }
    // Only the original measuring handle can retire its already-armed signal.
    // A second call, a fresh controller or another DOM read is still a request.
    if (observing && handle) {
      const active = signals.filter(signal => !signal.aborted);
      if (active.length === 1) measured = { handle, signal: active[0] };
    } else if (armed && original.handle === handle && original.signal.aborted
        && priorSignals === signals.length && reads === pageReads) {
      return reply('cancel observation', result);
    }
    return reply(observing ? 'measure' : 'child', result);
  }).parent;
  trackRealm(detailRealm);
  const child = {
    ...detailRealm,
    name: () => frame.name, title: async () => doc.title, url: () => doc.URL, isDetached: () => !frame.isConnected,
    page: () => page, parentFrame: () => main.parent,
    frameElement: () => reply('frameElement', track({
      evaluate: (read: (element: HTMLIFrameElement) => unknown, arg?: unknown) => main.evaluate(frame, read, arg),
      dispose: async () => {},
    })),
  };
  const delayedProtocol: string[] = [];
  const context = {
    pages: () => [page],
    newCDPSession: async () => {
      const session = new EventEmitter();
      live.add(session);
      const delayed = block === 'connect' && !held;
      return reply('connect', Object.assign(session, {
        send: async (method: string) => {
          if (delayed) delayedProtocol.push(method);
          if (method === 'Target.getTargetInfo') return reply(method, { targetInfo: { targetId: 'host', type: 'page' } });
          throw new Error('Unsupported fixture request ' + method);
        },
        detach: async () => {
          if (delayed) delayedProtocol.push('detach');
          live.delete(session);
          session.removeAllListeners();
        },
      }));
    },
  };
  const raw = { id: 'host', type: 'page', title: 'Desk', url: window.document.URL };
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context], isConnected: () => true, close: async () => {},
    newBrowserCDPSession: async () => ({
      send: async () => ({ targetInfos: [{ ...raw, targetId: raw.id }] }), detach: async () => {},
    }),
  });
  vi.spyOn(chromium, 'connectOverCDP').mockResolvedValueOnce(browser as unknown as Browser)
    .mockRejectedValue(new Error('Unexpected second connection'));
  vi.stubGlobal('fetch', async () => Response.json([raw]));
  await adapter.connect({ port: 9432 });
  // Discovery can retain a document for the lifetime of this connection.
  const connected = new Set(live);
  const pending = () => [...live].filter(resource => !connected.has(resource));
  kernel = new KernelSession(adapter, () => {});
  const targets = adapter.listTargets();
  const host = targets.find(item => item.type === 'page')!.id;
  const detail = targets.find(item => item.type === 'webview')!.id;
  const judge = vi.fn(async ({ image }: { image: Buffer }) => {
    const pixels = PNG.sync.read(image);
    return { passed: image.equals(png) || pixels.width === 160 && pixels.height === 80
      && pixels.data.every((value, index) => value === [0x15, 0x34, 0xfe, 0xff][index % 4]) };
  });
  requests.length = 0;
  vi.useFakeTimers({ now: 0, toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const done = vi.fn();
  function run(wait: Step) {
    const request = runCli({ adapter, ctx: { judge: { judge } }, script: {
      schema: 'electron-auto-test/step/v2', app: { name: 'Desk' }, steps: [
        wait, { id: 'post', source: 'agent', type: 'eval', target: host, params: { code: 'document.getElementById("post").click()' } },
      ],
    } });
    void request.then(done);
  }
  return { adapter, kernel, host, detail, requests, readings, delayedProtocol, pending, hold, posted, judge, doc, run, done,
    observers, pageReads: () => pageReads,
    held: () => held, block: (kind: string) => { block = kind; } };
}

const cases = [
  { label: '完整文字与 CSS', locator: { css: '#post', text: 'Post', textExact: true }, block: 'element' },
  { label: '完整文字', locator: { text: 'Post', textExact: true }, block: 'host' },
  { label: 'CSS', locator: { css: '#post' }, block: 'count' },
  { label: '子页量测', locator: undefined, block: 'measure' },
  { label: '子页截图', locator: undefined, block: 'page shot' },
  { label: '业务行复核', locator: undefined, block: 'element' },
  { label: '业务行宿主复核', locator: undefined, block: 'frameElement' },
];
describe.each(cases)('$label', ({ locator, block }) => {
  it.each([false, true])('等待回执，回复是否迟到 %s', async late => {
    const f = await invoiceDesk();
    const binding = !locator && (block === 'element' || block === 'frameElement');
    if (binding) {
      f.readings.length = 0;
      f.run({ id: 'receipt', source: 'agent', type: 'wait', target: { frameText: 'invoice 202' },
        params: { durationMs: timeoutMs, key: 'accepted' } });
      await tick(1);
      expect(f.requests, JSON.stringify(f.done.mock.calls)).toContain('frameElement');
      expect(f.readings).toContain(false);
      expect(f.done).not.toHaveBeenCalled();
      f.doc.body.insertAdjacentHTML('beforeend', '<p>accepted</p>');
      f.block(block);
    } else {
      f.block(block);
      f.run({ id: 'receipt', source: 'agent', type: 'waitUntil', target: locator ? f.host : f.detail,
        params: { timeoutMs, assertion: { kind: 'visionPrompt', value: 'Is the receipt visible?', locator } } });
    }
    await tick(timeoutMs - 1 - Date.now());
    expect(f.held(), JSON.stringify([f.requests, f.done.mock.calls])).toBe(true);
    expect(f.done).not.toHaveBeenCalled();
    expect(f.judge).not.toHaveBeenCalled();
    expect(f.posted).not.toHaveBeenCalled();
    const before = f.requests.length;
    const reads = f.pageReads();
    const textChecks = f.readings.length;
    if (late) {
      await tick(1);
      expect(f.done).toHaveBeenCalledWith(expect.objectContaining(expired));
    }
    f.hold.release();
    if (!late) {
      await tick(0);
      expect(f.done, '回执已在截止前返回').toHaveBeenCalledWith({ ok: true });
      expect(f.posted).toHaveBeenCalledOnce();
    }
    await tick(10_001);
    expect(f.done).toHaveBeenCalledTimes(1);
    expect(f.done, f.requests.join('/')).toHaveBeenCalledWith(late ? expect.objectContaining(expired) : { ok: true });
    const success = !late && !binding;
    expect(f.posted).toHaveBeenCalledTimes(late ? 0 : 1);
    expect(f.judge).toHaveBeenCalledTimes(success ? 1 : 0);
    expect(f.pending()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    if (late && !binding && !locator) {
      expect.soft([[], ['cancel observation']]).toContainEqual(f.requests.slice(before));
      expect(f.pageReads()).toBe(reads);
      expect(f.readings).toHaveLength(textChecks);
    } else if (late) expect.soft(f.requests.slice(before)).toEqual([]);
    if (!binding && !locator) expect.soft(f.requests.filter(kind => kind === 'measure')).toHaveLength(late ? 1 : 2);
    expect(f.requests.filter(kind => kind.endsWith(' shot'))).toEqual(success || block === 'page shot'
      ? [locator ? 'element shot' : 'page shot'] : []);
  });
});

it('同源子页量测的可见性观察一直没有回调，到期即撤销观察并释放本轮句柄', async () => {
  const f = await invoiceDesk({ stallVisibility: true });
  f.run({ id: 'receipt', source: 'agent', type: 'waitUntil', target: f.detail, params: {
    timeoutMs, assertion: { kind: 'visionPrompt', value: 'Is the receipt visible?' },
  } });
  await tick(timeoutMs - 1);
  expect(f.observers.size).toBeGreaterThan(0);
  expect(f.done).not.toHaveBeenCalled();
  const reads = f.pageReads();
  const before = f.requests.length;
  await tick(1);
  expect(f.done).toHaveBeenCalledWith(expect.objectContaining(expired));
  expect(f.observers.size).toBe(0);
  expect(f.pending()).toHaveLength(0);
  await tick(10_001);
  expect(f.done).toHaveBeenCalledOnce();
  // A document cleanup call can settle the original read. Check the page's
  // actual layout/text work separately so a cleanup is never counted as a retry.
  expect(f.pageReads()).toBe(reads);
  expect(f.readings).toEqual([]);
  expect(f.requests.slice(before)).not.toContain('frameElement');
  expect(f.requests.filter(kind => kind.endsWith(' shot'))).toEqual([]);
  expect(f.judge).not.toHaveBeenCalled();
  expect(f.posted).not.toHaveBeenCalled();
  expect(f.observers.size).toBe(0);
  expect(f.pending()).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('收到正确的元素图但判定始终为假时，等到截止且不提交', async () => {
  const f = await invoiceDesk();
  f.judge.mockResolvedValue({ passed: false });
  f.run({ id: 'receipt', source: 'agent', type: 'waitUntil', target: f.host, params: {
    timeoutMs, assertion: { kind: 'visionPrompt', value: 'Is the receipt visible?', locator: { css: '#post', text: 'Post', textExact: true } },
  } });
  await tick(timeoutMs - 1);
  expect(f.done).not.toHaveBeenCalled();
  expect(f.judge.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(f.posted).not.toHaveBeenCalled();
  await tick(1);
  expect(f.done).toHaveBeenCalledWith(expect.objectContaining(expired));
  const captures = f.requests.filter(kind => kind.endsWith(' shot'));
  expect(captures.every(kind => kind === 'element shot')).toBe(true);
  for (const [{ image }] of f.judge.mock.calls) expect(image).toEqual(png);
  await tick(10_001);
  expect(f.judge).toHaveBeenCalledTimes(captures.length);
  expect(f.requests.filter(kind => kind.endsWith(' shot'))).toEqual(captures);
  expect(f.posted).not.toHaveBeenCalled();
  expect(f.pending()).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([false, true])('表达式建连失联时不再取失败图，旧回复不得覆盖运行状态，另开运行 %s', async fresh => {
  const f = await invoiceDesk();
  f.block('connect');
  const image = gate();
  onTestFinished(() => image.release());
  const capture = vi.spyOn(f.adapter, 'captureRunScene').mockImplementation(async () => { await image.wait(); return png; });
  const run = f.kernel.playback({ schema: 'electron-auto-test/step/v2', app: { name: 'Desk' }, steps: [
    { id: 'receipt', source: 'agent', type: 'waitUntil', target: f.host,
      params: { timeoutMs: 4800, assertion: { kind: 'expr', value: 'document.title === "Desk"' } } },
    { id: 'post', source: 'agent', type: 'eval', target: f.host, params: { code: 'document.getElementById("post").click()' } },
  ] });
  void run.then(f.done);
  await tick(4799);
  expect(f.held()).toBe(true);
  expect(f.requests.filter(kind => kind === 'connect')).toHaveLength(1);
  expect(f.done).not.toHaveBeenCalled();
  await tick(1);
  expect.soft(capture).not.toHaveBeenCalled();
  expect.soft(f.done).toHaveBeenCalledWith(expect.objectContaining(expired));
  expect.soft(f.kernel.state.run?.steps).toEqual({ receipt: 'fail' });
  image.release();
  await tick(0);
  const previous = structuredClone(f.kernel.state.run!);
  expect(previous.steps).toEqual({ receipt: 'fail' });
  expect(f.posted).not.toHaveBeenCalled();
  if (fresh) {
    capture.mockRestore();
    const finished = vi.fn();
    const next = f.kernel.playback({ schema: 'electron-auto-test/step/v2', app: { name: 'Desk' }, steps: [
      { id: 'fresh', source: 'agent', type: 'eval', target: f.host, params: { code: 'document.getElementById("post").click()' } },
    ] });
    void next.then(finished, finished);
    await tick(1000);
    expect(finished).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    expect(f.kernel.state.run?.id).not.toBe(previous.id);
    expect(f.kernel.state.run?.steps).toEqual({ fresh: 'pass' });
    expect(f.posted).toHaveBeenCalledOnce();
  }
  const latest = structuredClone(f.kernel.state.run!);
  f.hold.release();
  await tick(10_001);
  expect(f.done).toHaveBeenCalledOnce();
  expect(f.done).toHaveBeenCalledWith(expect.objectContaining(expired));
  expect(f.kernel.state.run).toEqual(latest);
  expect(f.posted).toHaveBeenCalledTimes(fresh ? 1 : 0);
  expect(f.delayedProtocol).toEqual(['detach']);
  expect(f.pending()).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});
