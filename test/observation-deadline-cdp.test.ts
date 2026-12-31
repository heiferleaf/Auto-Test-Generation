import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { chromium, type Browser } from 'playwright';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import type { Script, Step } from '../src/types/step';
import { pollObservation } from '../src/util/observation';
import { ContextFixture, gate } from './helpers/independent-default-operation-context';
import { independentDom } from './helpers/independent-dom';
import { independentFrameRealm, type FrameTransport } from './helpers/independent-frame-realm';

const timeoutMs = 37.5;
const expired = { ok: false, failedStepId: 'receipt', error: expect.stringMatching(/超时|时限|期限|timed?\s*out|deadline/i) };
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const script = (...steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps });

function clock() {
  vi.useFakeTimers({ now: 0, toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
}

function observe<T>(request: Promise<T>) {
  const returned = vi.fn();
  void request.then(value => returned(value), error => returned(error));
  return {
    pending() { expect(returned).not.toHaveBeenCalled(); },
    result() { expect(returned, '到期后仍未返回').toHaveBeenCalledOnce(); return request; },
  };
}

// The parent and child have different documents and default worlds. Hold an actual
// parent response only after discovery, without depending on renderer source text.
async function detailPage(block: 'frameElement' | 'host') {
  const { window } = independentDom('<title>Orders</title><iframe name="Detail"></iframe>', 'https://orders.test/');
  const frame: HTMLIFrameElement = window.document.querySelector('iframe');
  frame.src = 'https://orders.test/detail';
  const doc = frame.contentDocument!;
  doc.open();
  doc.write('<!doctype html><title>Detail</title><button id="receipt">Accepted 417</button>');
  doc.close();
  const view = doc.defaultView!;
  view.HTMLElement.prototype.getBoundingClientRect = () => new view.DOMRect(10, 10, 100, 30);
  view.HTMLElement.prototype.getClientRects = function () { return [this.getBoundingClientRect()] as unknown as DOMRectList; };
  const posted = vi.fn();
  doc.querySelector('button')!.addEventListener('click', posted);
  const adapter = new PlaywrightCdpAdapter();
  const hold = gate();
  onTestFinished(async () => {
    hold.release();
    try { if (vi.isFakeTimers()) await tick(10_001); }
    finally {
      vi.useRealTimers();
      try { await adapter.disconnect(); }
      finally { window.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
    }
  });
  const requests: string[] = [];
  const handles = new Set<object>();
  let armed = false, delayed = false;
  async function reply(surface: string, deliver: () => unknown) {
    if (armed) requests.push(surface);
    const value = await deliver();
    if (armed && !delayed && block === surface) {
      delayed = true;
      await hold.wait();
    }
    return value;
  }
  const wire = (surface: string): FrameTransport => (_, deliver) => reply(surface, deliver);
  const { parent: main, evaluate } = independentFrameRealm(window, wire('host'));
  const page: object = Object.assign(new EventEmitter(), {
    ...main, isClosed: () => false, title: async () => 'Orders', url: () => window.document.URL,
    mainFrame: () => main, frames: () => [main, child], context: () => context,
  });
  const child = {
    ...independentFrameRealm(() => view, wire('child')).parent,
    name: () => frame.name, title: async () => doc.title, url: () => doc.URL, isDetached: () => !frame.isConnected,
    page: () => page, parentFrame: () => main,
    frameElement: () => reply('frameElement', () => {
      const handle = {
        evaluate: (read: (element: HTMLIFrameElement) => unknown, arg?: unknown) => evaluate(frame, read, arg),
        dispose: async () => { handles.delete(handle); },
      };
      handles.add(handle);
      return handle;
    }),
  };
  const worlds = [
    { id: 'host', url: window.document.URL, realm: window },
    { id: 'detail', url: doc.URL, realm: view },
  ];
  const context = {
    pages: () => [page],
    newCDPSession: async () => {
      if (armed) requests.push('connect');
      const session = new EventEmitter();
      const remote = new Set<string>();
      handles.add(session);
      return Object.assign(session, {
        send: async (method: string, params?: { contextId?: number; uniqueContextId?: string; expression: string; objectId?: string }) => {
          if (method === 'Runtime.releaseObject' && params?.objectId) {
            remote.delete(params.objectId);
            return {};
          }
          if (armed) requests.push(method);
          if (method === 'DOM.describeNode' && params?.objectId && remote.has(params.objectId)) {
            return { node: { nodeName: 'IFRAME', nodeType: 1, backendNodeId: 3, frameId: 'detail' } };
          }
          if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'host', type: 'page' } };
          if (method === 'Page.getFrameTree') return { frameTree: {
            frame: { id: 'host', url: window.document.URL, loaderId: 'main' },
            childFrames: [{ frame: { id: 'detail', parentId: 'host', url: doc.URL, loaderId: 'order' } }],
          } };
          if (method === 'Runtime.enable') {
            worlds.forEach(({ id }, index) => session.emit('Runtime.executionContextCreated', { context: {
              id: index + 1, uniqueId: '100.' + index, origin: window.location.origin, name: '',
              auxData: { frameId: id, isDefault: true, type: 'default' },
            } }));
            return {};
          }
          if (method === 'Runtime.evaluate' && params) {
            const world = worlds.find((_, index) => params.uniqueContextId !== undefined
              ? params.uniqueContextId === '100.' + index : (params.contextId ?? 1) === index + 1);
            if (!world) throw new Error('Unknown execution world');
            const value = world.realm.eval(params.expression);
            if (value === frame) {
              remote.add('iframe');
              return { result: { type: 'object', subtype: 'node', className: 'HTMLIFrameElement', objectId: 'iframe' } };
            }
            return { result: { type: typeof value, value } };
          }
          throw new Error('Unexpected CDP request ' + method);
        },
        detach: async () => { remote.clear(); session.removeAllListeners(); handles.delete(session); },
      });
    },
  };
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context], isConnected: () => true, close: async () => {},
  });
  vi.spyOn(chromium, 'connectOverCDP').mockResolvedValueOnce(browser as unknown as Browser);
  vi.stubGlobal('fetch', async () => ({ ok: false }));
  await adapter.connect({ port: 9432 });
  const target = adapter.listTargets().find(item => item.type === 'webview');
  expect(target?.title).toBe('Detail');
  armed = true;
  clock();
  return { adapter, target: target!.id, posted, requests, handles, hold, delayed: () => delayed };
}

const checks: Step[] = [
  { id: 'receipt', type: 'wait', source: 'agent', params: { key: 'Accepted 417', durationMs: timeoutMs } },
  { id: 'receipt', type: 'waitUntil', source: 'agent', params: { timeoutMs, assertion: { kind: 'exists', locator: { css: '#receipt' } } } },
  { id: 'receipt', type: 'waitUntil', source: 'agent', params: { timeoutMs, assertion: { kind: 'textContains', locator: { css: '#receipt' }, value: 'Accepted 417' } } },
  { id: 'receipt', type: 'waitUntil', source: 'agent', params: { timeoutMs, assertion: { kind: 'expr', value: 'document.title === "Detail"' } } },
];

describe.each(checks.map(check => ({ check, label: check.params?.assertion?.kind ?? 'wait' })))('已绑定同源子页 $label', ({ check }) => {
  it.each([
    { block: 'frameElement', at: 37 }, { block: 'frameElement', at: 37.625 },
    { block: 'host', at: 37 }, { block: 'host', at: 39 },
  ] as const)('$block 在 $at ms 回答，仅在等待期限内继续读取', async ({ block, at }) => {
    const f = await detailPage(block);
    const work = observe(runCli({ adapter: f.adapter, script: script(
      { ...check, target: f.target },
      { id: 'post', type: 'eval', target: f.target, source: 'agent', params: { code: 'document.getElementById("receipt").click()' } },
    ) }));
    await tick(37);
    work.pending();
    expect(f.delayed(), f.requests.join(' / ')).toBe(true);
    expect(f.posted).not.toHaveBeenCalled();
    const before = f.requests.length;
    await tick(at - 37);
    if (at >= 38) expect(await work.result()).toMatchObject(expired);
    f.hold.release();
    await tick(2);
    const result = await work.result();
    await tick(10_001);
    if (at < timeoutMs) {
      expect(result).toEqual({ ok: true });
      expect(f.posted).toHaveBeenCalledOnce();
    } else {
      expect(result).toMatchObject(expired);
      expect(f.requests.slice(before)).toEqual([]);
      expect(f.posted).not.toHaveBeenCalled();
    }
    expect(f.handles.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

const previous = readFileSync(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url));
const current = readFileSync(new URL('./fixtures/independent-png/blue-2x1-stored.png', import.meta.url));

async function camera() {
  const f = new ContextFixture();
  const held = gate();
  let released = false;
  onTestFinished(async () => {
    held.release();
    try { if (vi.isFakeTimers()) await tick(10_001); }
    finally {
      vi.useRealTimers();
      try { await f.stop(); }
      finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
    }
  });
  await f.start({ pageScreenshot: () => released ? previous : current });
  f.captureGate = held;
  const judge = vi.fn(async () => ({ passed: true }));
  const captures = () => f.trace.filter(event => event.operation === 'screenshot').length;
  function wait() {
    const check: Step = { id: 'receipt', type: 'waitUntil', target: 'A', source: 'agent',
      params: { timeoutMs, assertion: { kind: 'visionPrompt', value: '是否显示回执？' } } };
    return observe(runCli({ adapter: f.adapter, script: script(check), ctx: { judge: { judge } } }));
  }
  clock();
  return { adapter: f.adapter, wait, captures, judge, release() { released = true; held.release(); } };
}

it('视觉等待中的截图及时返回，只取图和判定一次', async () => {
  const f = await camera();
  const check = f.wait();
  await tick(37);
  check.pending();
  expect(f.captures()).toBe(1);
  expect(f.judge).not.toHaveBeenCalled();
  f.release();
  await tick(1);
  expect(await check.result()).toEqual({ ok: true });
  expect(f.captures()).toBe(1);
  expect(f.judge).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('视觉等待中的截图挂起，到期后可立即独立取图，旧图迟到不再判定', async () => {
  const f = await camera();
  const check = f.wait();
  await tick(37);
  check.pending();
  expect(f.captures()).toBe(1);
  await tick(1);
  expect(await check.result()).toMatchObject(expired);
  const fresh = observe(f.adapter.captureRunScene({ target: 'A' }));
  await tick(500);
  expect(await fresh.result()).toEqual(current);
  expect(f.captures()).toBe(2);
  f.release();
  await tick(10_001);
  expect(f.captures()).toBe(2);
  expect(f.judge).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('等待中的视觉取图排在已有截图之后，到期后即使前一张返回也不再拍摄', async () => {
  const f = await camera();
  const existing = observe(f.adapter.screenshot({ target: 'A' }));
  await tick(0);
  expect(f.captures()).toBe(1);
  const check = f.wait();
  await tick(37);
  check.pending();
  existing.pending();
  await tick(1);
  expect(await check.result()).toMatchObject(expired);
  f.release();
  await tick(10_001);
  expect(await existing.result()).toEqual(previous);
  expect(f.captures()).toBe(1);
  expect(f.judge).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('无框运行配图超时后不重复请求同一页，底层回复后才能再拍新图', async () => {
  const f = new ContextFixture();
  const held = gate();
  onTestFinished(async () => {
    held.release();
    try { if (vi.isFakeTimers()) await tick(10_001); }
    finally {
      vi.useRealTimers();
      try { await f.stop(); }
      finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
    }
  });
  // The trace records dispatch before the gate. Only an actual reply reaches
  // pageScreenshot, so an expired caller cannot impersonate camera recovery.
  const replies = vi.fn(() => current).mockReturnValueOnce(previous);
  await f.start({ pageScreenshot: replies });
  f.captureGate = held;
  const dispatched = () => f.trace.filter(e => e.object === 'A' && e.operation === 'screenshot').length;
  const frame = () => {
    let png: Buffer | undefined;
    return observe(pollObservation(5000, async () => {
      png = await f.adapter.captureRunScene({ target: 'A' });
      return { passed: true };
    }, () => new Error('运行配图超时')).then(() => png));
  };
  clock();
  const first = frame();
  await tick(4999);
  first.pending();
  expect(dispatched()).toBe(1);
  await tick(1);
  await expect(first.result()).rejects.toThrow(/超时|时限|期限|time.?out|timed out|deadline/i);
  for (let attempt = 0; attempt < 2; attempt++) {
    const repeated = frame();
    await tick(5000);
    await expect(repeated.result()).rejects.toThrow(
      /超时|时限|期限|等待|未结束|未完成|未返回|未回复|仍在|忙|timeout|timed out|deadline|pending|busy|in flight/i,
    );
    expect(dispatched()).toBe(1);
    expect(replies).not.toHaveBeenCalled();
  }
  held.release();
  await tick(10_001);
  expect(dispatched()).toBe(1);
  expect(replies).toHaveBeenCalledOnce();
  const restored = frame();
  await tick(500);
  expect(await restored.result()).toEqual(current);
  expect(dispatched()).toBe(2);
  expect(replies).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
