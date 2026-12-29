import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright';
import { expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { independentDom } from './helpers/independent-dom';
import { sourceModule } from './helpers/independent-rd0305-source';

const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ sourceModule('src/cdp/adapter.ts')) as typeof import('../src/cdp/adapter');
const { runAssertion } = await import(/* @vite-ignore */ sourceModule('src/executor/assert.ts')) as typeof import('../src/executor/assert');
const { runScript } = await import(/* @vite-ignore */ sourceModule('src/executor/executor.ts')) as typeof import('../src/executor/executor');

const id = 'shipment-panel';
const host = { id: 'dispatch-desk', type: 'page', title: 'Dispatch desk', url: 'https://example.invalid/desk' };
const panelUrl = 'https://example.invalid/panel';
type Route = 'first' | 'second';
type Owner = 'visible' | 'absent' | 'different-document' | 'hidden';
type Probes = { host: string[]; guest: string[]; errors: string[]; pageEvaluations: number };

// Only the parent Page is a Playwright double. The adapter discovers the guest
// over HTTP and communicates with its renderer through a real loopback socket.
function provideHost(owner: Owner, execute: (source: string) => unknown, probes: Probes) {
  const { window } = independentDom('<title>Dispatch desk</title><webview style="display:block;position:absolute;' +
    'left:10px;top:10px;width:160px;height:32px;opacity:1;visibility:visible"></webview>', host.url);
  const doc: Document = window.document;
  const view = doc.querySelector<HTMLElement>('webview')!;
  if (owner === 'hidden') view.style.opacity = '0';
  // JSDOM has no layout engine. Model this fixture's unbordered boxes, including
  // a zero-area box for display:none and retained hit testing at opacity:0.
  const layout = (el: HTMLElement) => {
    const css = window.getComputedStyle(el);
    if (!el.isConnected || css.display === 'none') return new window.DOMRect();
    if (el !== view) return new window.DOMRect(0, 0, window.innerWidth, window.innerHeight);
    return new window.DOMRect(parseFloat(css.left), parseFloat(css.top), parseFloat(css.width), parseFloat(css.height));
  };
  for (const el of [doc.documentElement, doc.body, view]) {
    Object.defineProperties(el, {
      clientWidth: { get: () => layout(el).width }, clientHeight: { get: () => layout(el).height },
      offsetWidth: { get: () => layout(el).width }, offsetHeight: { get: () => layout(el).height },
      getBoundingClientRect: { value: () => layout(el) },
      getClientRects: { value: () => el.clientWidth && el.clientHeight ? [layout(el)] : [] },
      checkVisibility: { value: (opts: Record<string, boolean> = {}) => {
        if (!el.isConnected || !el.clientWidth || !el.clientHeight) return false;
        for (let node: HTMLElement | null = el; node; node = node.parentElement) {
          const css = window.getComputedStyle(node);
          if (css.display === 'none' || css.contentVisibility === 'hidden') return false;
          if ((opts.checkOpacity || opts.opacityProperty) && parseFloat(css.opacity) === 0) return false;
          if ((opts.checkVisibilityCSS || opts.visibilityProperty) && css.visibility === 'hidden') return false;
        }
        return true;
      } },
    });
  }
  Object.assign(view, { executeJavaScript: async (source: string) => {
    try {
      const value = await execute(source);
      if (typeof value === 'string') probes.host.push(value);
      return value;
    } catch (error) { probes.errors.push('webview: ' + String(error)); throw error; }
  } });
  doc.elementFromPoint = (x, y) => {
    const box = view.getBoundingClientRect();
    const css = window.getComputedStyle(view);
    if (css.visibility === 'hidden' || css.pointerEvents === 'none') return null;
    return x >= box.left && x < box.right && y >= box.top && y < box.bottom ? view : null;
  };
  doc.elementsFromPoint = (x, y) => doc.elementFromPoint(x, y) === view ? [view, doc.body, doc.documentElement] : [];
  const evaluate = async (fn: unknown, ...args: unknown[]) => {
    probes.pageEvaluations++;
    try {
      return await (typeof fn === 'function' ? window.eval('(' + String(fn) + ')')(...args) : window.eval(String(fn)));
    } catch (error) { probes.errors.push('parent: ' + String(error)); throw error; }
  };
  const page = {
    url: () => host.url, title: async () => doc.title, isClosed: () => false,
    context: () => context, evaluate,
    locator: (selector: string) => ({
      evaluateAll: async (fn: unknown, arg?: unknown) => evaluate(fn, [...doc.querySelectorAll(selector)], arg),
    }),
  };
  const context = {
    pages: () => [page],
    newCDPSession: async (candidate: unknown) => {
      if (candidate !== page) throw new Error('Unknown parent page');
      return {
        send: async (method: string) => {
          if (method !== 'Target.getTargetInfo') throw new Error('Unsupported identity probe ' + method);
          return { targetInfo: { targetId: host.id, type: host.type, title: doc.title, url: host.url } };
        },
        detach: async () => {},
      };
    },
  };
  const connect = vi.spyOn(chromium, 'connectOverCDP').mockImplementation(async () => {
    let live = true;
    const browser = Object.assign(new EventEmitter(), {
      contexts: () => [context], isConnected: () => live,
      close: async () => { live = false; browser.emit('disconnected'); },
    });
    return browser as unknown as Browser;
  });
  return {
    hide() {
      view.style.opacity = '0';
      expect(view.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })).toBe(false);
    },
    checkLayout() {
      expect([view.clientWidth, view.clientHeight]).toEqual([160, 32]);
      expect(view.getBoundingClientRect()).toMatchObject({ x: 10, y: 10, width: 160, height: 32 });
      expect(view.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })).toBe(owner !== 'hidden');
      expect(doc.elementFromPoint(90, 26)).toBe(view);
      expect(doc.elementFromPoint(200, 26)).toBeNull();
    },
    close() { connect.mockRestore(); window.close(); },
  };
}

async function openDebuggerFixture(owner: Owner = 'visible') {
  const discovery: { route?: Route; status: number; beforeEvaluation?: () => Promise<void>; dropIdentity?: boolean } = { route: 'first', status: 200 };
  const titleReads: string[] = [];
  const writeRequests: string[] = [];
  const probes: Probes = { host: [], guest: [], errors: [], pageEvaluations: 0 };
  function panel(route: Route, entry: string) {
    const { window } = independentDom('<title>' + route + '</title>', panelUrl);
    Object.defineProperty(window, 'navigation', { value: { currentEntry: { id: entry, url: panelUrl } } });
    Object.defineProperty(window.document, 'title', { get() { titleReads.push(route); return route; } });
    return window;
  }
  const panels = { first: panel('first', 'entry-1'), second: panel('second', 'entry-2') };
  // Same displayed title and URL as the first debugger, but a different navigation.
  const unrelated = panel('first', 'entry-3');
  const server = createServer((req, res) => {
    const origin = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port;
    const path = req.url?.replace(/\/$/, '');
    if (path === '/json/version') return void res.end(JSON.stringify({ webSocketDebuggerUrl: origin + '/browser' }));
    if (path === '/json' || path === '/json/list') {
      if (discovery.status !== 200) return void res.writeHead(discovery.status).end('Discovery temporarily unavailable');
      const guest = { id, type: 'webview', title: 'Shipment panel', url: panelUrl, parentId: host.id,
        webSocketDebuggerUrl: origin + '/' + discovery.route };
      return void res.end(JSON.stringify([...(owner === 'absent' ? [] : [host]), ...(discovery.route ? [guest] : [])]));
    }
    res.writeHead(404).end();
  });
  const sockets = new WebSocketServer({ server });
  const handshakes = { first: 0, second: 0 };
  const active = { first: new Set<WebSocket>(), second: new Set<WebSocket>() };
  sockets.on('connection', (peer, req) => {
    const channel = req.url?.slice(1);
    if (channel === 'first' || channel === 'second') {
      handshakes[channel]++;
      active[channel].add(peer);
      peer.once('close', () => active[channel].delete(peer));
    }
    peer.on('message', async wire => {
      const { id: requestId, method, params } = JSON.parse(wire.toString());
      let result: unknown = {};
      if (channel === 'browser') {
        if (method === 'Browser.getVersion') result = { product: 'Chrome/140.0.0.0', userAgent: 'Fixture Chromium/140.0.0.0' };
        if (method === 'Target.getBrowserContexts') result = { browserContextIds: [] };
        if (method === 'Target.getTargetInfo') result = { targetInfo: { targetId: 'browser', type: 'browser' } };
      } else if (method === 'Runtime.enable') {
        peer.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, auxData: { isDefault: true } } } }));
      } else if (method === 'Runtime.evaluate' && (channel === 'first' || channel === 'second')) {
        try {
          const before = titleReads.length;
          if (params.expression.includes('document.body.append(')) writeRequests.push(channel);
          const value = await panels[channel].eval(params.expression);
          if (typeof value === 'string') probes.guest.push(value);
          if (discovery.dropIdentity && value === 'entry-1') {
            discovery.dropIdentity = false;
            return peer.terminate();
          }
          // Pause the assertion's title read, never the navigation-identity probe.
          if (titleReads.length !== before) await discovery.beforeEvaluation?.();
          result = { result: { type: typeof value, value } };
        } catch (error) {
          probes.errors.push('panel: ' + String(error));
          result = { exceptionDetails: { text: String(error) } };
        }
      }
      if (peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify({ id: requestId, result }));
    });
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const port = (server.address() as AddressInfo).port;
  const parent = owner === 'absent' ? undefined : provideHost(owner, source => {
    if (!discovery.route) throw new Error('The webview has closed');
    const renderer = owner === 'different-document' ? unrelated : panels[discovery.route];
    return renderer.eval(source);
  }, probes);
  const counts = () => [handshakes.first, handshakes.second, active.first.size, active.second.size];
  async function checkOwner(adapter: InstanceType<typeof PlaywrightCdpAdapter>, route: Route) {
    parent?.checkLayout();
    const start = { host: probes.host.length, guest: probes.guest.length };
    const title = await adapter.eval('document.title').catch((error: unknown) => {
      throw new Error('Owner verification failed: ' + JSON.stringify(probes), { cause: error });
    });
    const entry = route === 'first' ? 'entry-1' : 'entry-2';
    expect(probes.errors).toEqual([]);
    expect(probes.guest.slice(start.guest)).toContain(entry);
    expect(probes.host.slice(start.host)).toContain(entry);
    expect(title).toBe(route);
  }
  const panelText = () => panels.first.document.body.textContent;
  return { port, discovery, counts, titleReads, writeRequests, probes, checkOwner, panelText, hide: () => parent?.hide(),
    checkLayout: () => parent?.checkLayout(), async close() {
    parent?.close();
    for (const panel of [...Object.values(panels), unrelated]) panel.close();
    for (const peer of sockets.clients) peer.terminate();
    await new Promise<void>(resolve => sockets.close(() => resolve()));
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  } };
}

it.each(['visible', 'lose identity', 'hide after accept'])('verifies the visible owner before either guest write (%s)', async scenario => {
  const interrupt = scenario === 'lose identity';
  const hide = scenario === 'hide after accept';
  const fixture = await openDebuggerFixture();
  const adapter = new PlaywrightCdpAdapter();
  const progress: string[] = [];
  try {
    fixture.checkLayout();
    await adapter.connect({ port: fixture.port });
    fixture.discovery.dropIdentity = interrupt;
    const failure = await runScript(adapter, {
      schema: 'electron-auto-test/step/v2', app: { name: 'Dispatch desk' },
      steps: ['accept', 'submit'].map(label => ({
        id: label, source: 'agent', target: id, type: 'eval', params: { code: '(document.body.append("' + label + '"), document.title)' },
      })),
    }, (step, status) => {
      progress.push(step + ':' + status);
      if (hide && step === 'accept' && status === 'pass') fixture.hide();
    }).then(() => null, (error: unknown) => error);
    expect(fixture.probes.errors).toEqual([]);
    expect(fixture.probes.guest).toContain('entry-1');
    expect(fixture.discovery.dropIdentity).toBe(false);
    const expected = interrupt ? [] : hide ? ['first'] : ['first', 'first'];
    expect(fixture.writeRequests).toEqual(expected);
    expect(fixture.panelText()).toBe(interrupt ? '' : hide ? 'accept' : 'acceptsubmit');
    expect(fixture.titleReads).toEqual(expected);
    if (interrupt) {
      expect(progress).toEqual(['accept:running', 'accept:fail']);
      expect(failure).toMatchObject({ stepId: 'accept' });
      expect.soft(String(failure)).toMatch(/断开|关闭|连接中断|disconnect|closed/i);
      expect.soft(String(failure)).toMatch(/(?:读取|定位|查询|检查).{0,16}(?:失败|中断|断开)|(?:无法|未能)(?:读取|定位|查询)|read failed/i);
      expect.soft(String(failure)).not.toMatch(/结果未确认|结果不确定|已派发|已写入|已执行|outcome unknown|result unknown/i);
    } else if (hide) {
      expect(progress).toEqual(['accept:running', 'accept:pass', 'submit:running', 'submit:fail']);
      expect(failure).toMatchObject({ stepId: 'submit' });
      expect(String(failure)).toMatch(/宿主|不可见|无法确认|owner|embedder|not visible/i);
      expect(String(failure)).not.toMatch(/结果未确认|结果不确定|outcome unknown|result unknown/i);
    } else {
      expect(failure).toBeNull();
      expect(fixture.probes.host).toContain('entry-1');
    }
  } finally {
    try { await adapter.disconnect(); } finally { await fixture.close(); }
  }
}, 10_000);

it.each(['absent', 'different-document', 'hidden'] as const)(
  'rejects a guest with a %s owner before evaluating the requested title', async owner => {
    const fixture = await openDebuggerFixture(owner);
    const adapter = new PlaywrightCdpAdapter();
    try {
      fixture.checkLayout();
      await adapter.connect({ port: fixture.port });
      expect(adapter.listTargets().map(t => t.id)).toContain(id);
      adapter.selectTarget(id);
      await expect(adapter.eval('document.title')).rejects.toThrow(/宿主|不可见|无法确认|owner|embedder|not visible/i);
      expect(fixture.titleReads).toEqual([]);
      expect(fixture.probes.errors).toEqual([]);
      if (owner === 'different-document') {
        expect(fixture.probes.guest).toContain('entry-1');
        expect(fixture.probes.host).toContain('entry-3');
      }
    } finally {
      try { await adapter.disconnect(); } finally { await fixture.close(); }
    }
  }, 10_000);

it('reuses a native guest debugger on refresh and retires replaced, removed, and disconnected peers', async () => {
  const fixture = await openDebuggerFixture();
  const { port, discovery, counts } = fixture;
  const adapter = new PlaywrightCdpAdapter();
  const phases: Record<string, number[]> = {};
  const observe = async (name: string, expected: number[]) => {
    // A peer may receive a close event after the public call has returned.
    try { await vi.waitFor(() => expect(counts()).toEqual(expected), { interval: 15, timeout: 600 }); } catch { /* Keep later measurements too. */ }
    phases[name] = counts();
  };
  const expected = {
    attached: [1, 0, 1, 0], refreshed: [1, 0, 1, 0], concurrent: [1, 0, 1, 0],
    replaced: [1, 1, 0, 1], removed: [1, 1, 0, 0], returned: [1, 2, 0, 1],
    disconnected: [1, 2, 0, 0], reconnected: [1, 3, 0, 1], finished: [1, 3, 0, 0],
  };
  try {
    await adapter.connect({ port });
    adapter.selectTarget(id);
    await fixture.checkOwner(adapter, 'first');
    await observe('attached', expected.attached);
    for (let i = 0; i < 4; i++) await adapter.refreshTargets();
    expect(await adapter.eval('document.title')).toBe('first');
    await observe('refreshed', expected.refreshed);
    await Promise.all([adapter.refreshTargets(), adapter.refreshTargets(), adapter.refreshTargets()]);
    expect(await adapter.eval('document.title')).toBe('first');
    await observe('concurrent', expected.concurrent);
    discovery.route = 'second';
    await adapter.refreshTargets();
    await fixture.checkOwner(adapter, 'second');
    await observe('replaced', expected.replaced);
    discovery.route = undefined;
    expect((await adapter.refreshTargets()).map(t => t.id)).not.toContain(id);
    await observe('removed', expected.removed);
    discovery.route = 'second';
    await adapter.refreshTargets();
    adapter.selectTarget(id);
    expect(await adapter.eval('document.title')).toBe('second');
    await observe('returned', expected.returned);
    await adapter.disconnect();
    await observe('disconnected', expected.disconnected);
    await adapter.connect({ port });
    adapter.selectTarget(id);
    expect(await adapter.eval('document.title')).toBe('second');
    await observe('reconnected', expected.reconnected);
    await adapter.disconnect();
    await observe('finished', expected.finished);
    expect(phases, 'WS handshakes first/second, then live peers first/second').toEqual(expected);
  } finally {
    try { await adapter.disconnect(); } finally { await fixture.close(); }
  }
}, 20_000);

it('reports a 503 during discovery without retiring the healthy guest serving an assertion', async () => {
  const fixture = await openDebuggerFixture();
  const adapter = new PlaywrightCdpAdapter();
  let arrived!: () => void, release!: () => void;
  const received = new Promise<void>(resolve => { arrived = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  try {
    await adapter.connect({ port: fixture.port });
    adapter.selectTarget(id);
    await fixture.checkOwner(adapter, 'first');
    fixture.discovery.beforeEvaluation = async () => { arrived(); await paused; };
    const assertion = runAssertion(adapter, { kind: 'titleIs', value: 'first' }).then(value => value, error => String(error));
    await Promise.race([received, assertion.then(result => {
      throw new Error('Assertion finished without reaching the title read: ' + JSON.stringify(result));
    })]);
    fixture.discovery.status = 503;
    const refresh = await adapter.refreshTargets().then(value => ({ value }), error => ({ error: String(error) }));
    expect.soft(refresh, 'the observer must receive a discovery error').toEqual({ error: expect.stringMatching(/503|discov|发现|枚举/i) });
    expect.soft(adapter.listTargets().map(t => t.id)).toContain(id);
    release();
    expect.soft(await assertion, 'the in-flight CDP reply from the original peer').toEqual({ passed: true });
    fixture.discovery.status = 200;
    fixture.discovery.beforeEvaluation = undefined;
    for (let i = 0; i < 3; i++) expect((await adapter.refreshTargets()).map(t => t.id)).toContain(id);
    adapter.selectTarget(id);
    expect(await adapter.eval('document.title')).toBe('first');
    expect(fixture.counts(), 'same debugger address before the outage and after recovery').toEqual([1, 0, 1, 0]);
  } finally {
    release();
    try { await adapter.disconnect(); } finally { await fixture.close(); }
  }
}, 10_000);
