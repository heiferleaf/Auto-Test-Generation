import { temporaryReports } from './temporary-reports';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { WebSocketServer } from 'ws';
import { vi } from 'vitest';
import type { PlaywrightCdpAdapter } from '../../src/cdp/adapter';
import type { KernelSession } from '../../src/session/kernel-session';

const { JSDOM } = createRequire(import.meta.url)('jsdom') as { JSDOM: new (html: string, options: unknown) => any };
export const contextTestRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const contextSourceRoot = resolve(process.env.SOURCE_ROOT ?? contextTestRoot);
export const contextReportRoot = process.env.DEFAULT_CONTEXT_RUN
  ? join(contextTestRoot, 'test/reports/default-operation-context-tests-20261106', process.env.DEFAULT_CONTEXT_RUN)
  : temporaryReports();
export const sourceModule = (path: string) => join(contextSourceRoot, path).replaceAll('\\', '/');

export function evidence(name: string, value: unknown): void {
  mkdirSync(contextReportRoot, { recursive: true });
  writeFileSync(join(contextReportRoot, `${name}.json`), JSON.stringify(value, null, 2));
}

export function gate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolveEntered => { enter = resolveEntered; });
  const pending = new Promise<void>(resolvePending => { release = resolvePending; });
  return { entered, release, async wait() { enter(); await pending; } };
}

export async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Fixture boundary not reached: ${label}`)), 3000);
    })]);
  } finally { clearTimeout(timer); }
}

type Trace = {
  object: string; operation: string; detail?: string; count?: number;
  evaluation?: {
    throwOnSideEffect?: boolean; returnByValue?: boolean; awaitPromise?: boolean; timeout?: number;
    contextId?: number; uniqueContextId?: string;
  };
};
type DomFixture = ReturnType<typeof makeDom>;

function makeDom(object: string, trace: Trace[]) {
  const dom = new JSDOM(`<!doctype html><title>${object}</title>
    <style>
      #manage, #status { position: fixed; left: 10px; width: 160px; height: 32px; box-sizing: border-box }
      #manage { top: 10px; border: 1px solid }
      #status { top: 50px }
    </style>
    <button id="manage" data-testid="manage">Manage</button><div id="status">idle</div>`, {
    url: `https://${object.toLowerCase()}.fixture.invalid/`, runScripts: 'outside-only', pretendToBeVisual: true,
  });
  // JSDOM has no layout. Measure the fixture's fixed boxes, including any drawn screenshot outline.
  const doc = dom.window.document as Document;
  dom.window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const css = dom.window.getComputedStyle(this);
    if (css.position !== 'fixed') return new dom.window.DOMRect();
    return new dom.window.DOMRect(parseFloat(css.left), parseFloat(css.top), parseFloat(css.width), parseFloat(css.height));
  };
  doc.elementFromPoint = (x, y) => Array.from(doc.querySelectorAll('*')).reverse().find(el => {
    const box = el.getBoundingClientRect();
    const style = dom.window.getComputedStyle(el);
    return style.pointerEvents !== 'none' && style.visibility !== 'hidden' && style.display !== 'none' &&
      x >= box.left && x < box.right && y >= box.top && y < box.bottom;
  }) ?? null;
  // Both fixture rows fit in the viewport.
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.actionCount = 0;
  dom.window.ready = false;
  dom.window.document.querySelector('#manage').addEventListener('click', () => {
    dom.window.actionCount++;
    dom.window.document.querySelector('#status').textContent = `completed:${object}:${dom.window.actionCount}`;
    trace.push({ object, operation: 'business-click', count: dom.window.actionCount });
  });
  return dom;
}

function makePointer(dom: DomFixture) {
  const doc = dom.window.document as Document;
  let x = 0, y = 0, pressed: Element | null = null;
  return (type: 'mousemove' | 'mousedown' | 'mouseup', nextX = x, nextY = y) => {
    x = nextX;
    y = nextY;
    const target = doc.elementFromPoint(x, y);
    const send = (event: string) => target?.dispatchEvent(new dom.window.MouseEvent(event, { bubbles: true, clientX: x, clientY: y }));
    send(type);
    if (type === 'mousedown') pressed = target;
    if (type === 'mouseup') {
      if (target && target === pressed) send('click');
      pressed = null;
    }
  };
}

type ElementExpression = string | ((element: unknown, arg?: unknown) => unknown);

// JSON omits undefined values. CDP still identifies a successful evaluation
// that returned undefined, so an empty remote object cannot stand in for it.
function remoteValue(value: unknown) {
  if (value === undefined) return { type: 'undefined' };
  if (value === null) return { type: 'object', subtype: 'null', value };
  return { type: typeof value, value };
}

/** Browser/Page and native socket are controlled boundaries; production target/executor/session code stays real. */
export class ContextFixture {
  readonly trace: Trace[] = [];
  readonly a = makeDom('A', this.trace);
  readonly b = makeDom('B', this.trace);
  private readonly hostPointer = makePointer(this.a);
  private readonly guestPointer = makePointer(this.b);
  private readonly handles = new WeakMap<object, unknown>();
  readonly mainId = 'A';
  readonly webviewId = 'B';
  adapter!: PlaywrightCdpAdapter;
  session!: KernelSession;
  clickGate?: ReturnType<typeof gate>;
  captureGate?: ReturnType<typeof gate>;
  readExpressionGate?: ReturnType<typeof gate>;
  private server?: WebSocketServer;
  private closed = false;

  private async evaluate(dom: DomFixture, object: string, expression: unknown, argument?: unknown) {
    const source = typeof expression === 'function' ? `(${String(expression)})(window.__fixtureArgument)` : String(expression);
    this.trace.push({ object, operation: 'evaluate', detail: source });
    dom.window.__fixtureArgument = argument;
    return dom.window.eval(source);
  }

  private async releaseHostPointer() {
    this.hostPointer('mouseup');
    const stop = this.clickGate;
    this.clickGate = undefined;
    if (stop) await stop.wait();
  }

  // Playwright accepts handles inside arrays and plain records along with serializable values.
  private hostArgument(arg: unknown): unknown {
    if (!arg || typeof arg !== 'object') return arg;
    if (this.handles.has(arg)) return this.handles.get(arg);
    if (Array.isArray(arg)) return arg.map(item => this.hostArgument(item));
    if (Object.getPrototypeOf(arg) !== Object.prototype) return arg;
    return Object.fromEntries(Object.entries(arg).map(([key, item]) => [key, this.hostArgument(item)]));
  }

  private evaluateOn(subject: unknown, expression: ElementExpression, arg?: unknown) {
    const operation = this.a.window.eval(`(${String(expression)})`);
    return typeof operation === 'function' ? operation(subject, this.hostArgument(arg)) : operation;
  }

  // Page.evaluateHandle may return a non-element. Only an actual DOM node can be used as an ElementHandle.
  private hostHandle(subject: unknown) {
    const node = subject instanceof this.a.window.Node ? subject as Node : null;
    const evaluate = async (fn: ElementExpression, arg?: unknown) => {
      if (!this.handles.has(handle)) throw new Error('Fixture handle is disposed');
      return this.evaluateOn(subject, fn, arg);
    };
    const control = () => {
      if (!this.handles.has(handle)) throw new Error('Fixture handle is disposed');
      if (node?.nodeType !== 1) throw new Error('Expected a fixture element, got ' + Object.prototype.toString.call(subject));
      return node as Element;
    };
    const handle = {
      asElement: (): object | null => node ? handle : null,
      evaluate,
      evaluateHandle: async (fn: ElementExpression, arg?: unknown): Promise<object> => this.hostHandle(await evaluate(fn, arg)),
      waitForElementState: async (state: string) => {
        const el = control();
        if (state !== 'enabled' || !el.isConnected || el.matches(':disabled')) {
          throw new Error('Fixture control is not enabled');
        }
      },
      scrollIntoViewIfNeeded: async () => control().scrollIntoView(),
      dispose: async () => { this.handles.delete(handle); },
    };
    this.handles.set(handle, subject);
    return handle;
  }

  private locator(selector: string, index?: number) {
    const fixture = this;
    const nodes = (): Element[] => {
      const matches = Array.from((fixture.a.window.document as Document).querySelectorAll(selector));
      if (index === undefined) return matches;
      const match = matches.at(index);
      return match ? [match] : [];
    };
    const node = () => {
      const matches = nodes();
      if (matches.length > 1) throw new Error('Fixture locator matches multiple elements');
      return matches[0] ?? null;
    };
    const evaluate = (expression: ElementExpression, arg?: unknown) => {
      const el = node();
      if (!el) throw new Error('Fixture locator not found');
      return fixture.evaluateOn(el, expression, arg);
    };
    const result = {
      first: () => fixture.locator(selector, 0),
      nth: (n: number) => fixture.locator(selector, n),
      count: async () => nodes().length,
      isVisible: async () => !!node(),
      evaluate: async (expression: ElementExpression, arg?: unknown) => evaluate(expression, arg),
      evaluateAll: async (expression: ElementExpression, arg?: unknown) => fixture.evaluateOn(nodes(), expression, arg),
      evaluateHandle: async (expression: ElementExpression, arg?: unknown) => fixture.hostHandle(await evaluate(expression, arg)),
      click: async () => {
        const el = node();
        if (!el || el.matches(':disabled')) throw new Error('Fixture control unavailable');
        const box = el.getBoundingClientRect();
        const x = box.left + box.width / 2, y = box.top + box.height / 2;
        const hit = el.ownerDocument.elementFromPoint(x, y);
        if (!hit || !el.contains(hit)) throw new Error('Fixture control does not receive the pointer');
        fixture.hostPointer('mousemove', x, y);
        fixture.hostPointer('mousedown');
        await fixture.releaseHostPointer();
      },
    };
    return result;
  }

  async start(options: { noMain?: boolean; pageScreenshot?: (options?: { timeout?: number }) => Buffer } = {}) {
    // Native responses evaluate the production expressions in B's actual isolated DOM.
    // This is an owned loopback transport fixture, not a simulated successful CdpAdapter.
    this.server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>(resolveListening => this.server!.once('listening', resolveListening));
    this.server.on('connection', socket => {
      const remoteObjects = new Map<string, { value: object; group?: string }>();
      let nextObject = 0;
      function lookup(objectId: string) {
        const object = remoteObjects.get(objectId);
        if (!object) throw new Error('Unknown fixture remote object');
        return object;
      }
      // Runtime returns live objects by default. Derived handles inherit their
      // receiver's group unless callFunctionOn explicitly names another one.
      function remoteResult(value: unknown, returnByValue?: boolean, group?: string) {
        if (returnByValue || value === null || (typeof value !== 'object' && typeof value !== 'function')) {
          return { result: remoteValue(value) };
        }
        const objectId = String(++nextObject);
        remoteObjects.set(objectId, { value, group });
        return { result: { type: typeof value, objectId } };
      }
      socket.on('message', data => {
        const request = JSON.parse(String(data));
        this.trace.push({ object: 'B', operation: request.method, detail: request.params?.type });
        void (async () => {
          let result: unknown = {};
          if (request.method === 'Runtime.enable') {
            socket.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, auxData: { isDefault: false } } } }));
          } else if (request.method === 'Runtime.evaluate') {
            try {
              const { expression, throwOnSideEffect, returnByValue, awaitPromise, timeout, contextId, uniqueContextId } = request.params;
              this.trace.push({
                object: 'B', operation: throwOnSideEffect ? 'read-expression' : 'guest-expression',
                detail: expression, count: this.counts().B,
                evaluation: { throwOnSideEffect, returnByValue, awaitPromise, timeout, contextId, uniqueContextId },
              });
              const value = await this.evaluate(this.b, 'B', request.params.expression);
              result = remoteResult(value, returnByValue, request.params.objectGroup);
            }
            catch (error) { result = { exceptionDetails: { text: String(error) } }; }
          } else if (request.method === 'Runtime.callFunctionOn') {
            const object = lookup(request.params.objectId);
            const args = (request.params.arguments ?? []).map((arg: { objectId?: string; value?: unknown }) =>
              arg.objectId === undefined ? arg.value : lookup(arg.objectId).value);
            const fn = this.b.window.eval(`(${request.params.functionDeclaration})`);
            try {
              const value = await fn.apply(object.value, args);
              result = remoteResult(value, request.params.returnByValue, request.params.objectGroup ?? object.group);
            }
            catch (error) { result = { exceptionDetails: { text: String(error) } }; }
          } else if (request.method === 'Runtime.releaseObject') {
            remoteObjects.delete(request.params.objectId);
          } else if (request.method === 'Runtime.releaseObjectGroup') {
            for (const [id, object] of remoteObjects) if (object.group === request.params.objectGroup) remoteObjects.delete(id);
          } else if (request.method === 'Input.dispatchMouseEvent') {
            const events = { mouseMoved: 'mousemove', mousePressed: 'mousedown', mouseReleased: 'mouseup' } as const;
            const event = events[request.params.type as keyof typeof events];
            if (!event) throw new Error('Unsupported fixture mouse event');
            this.guestPointer(event, request.params.x, request.params.y);
          } else if (request.method !== 'Runtime.runIfWaitingForDebugger') {
            throw new Error(`Unsupported fixture method ${request.method}`);
          }
          if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ id: request.id, result }));
        })().catch(error => { socket.send(JSON.stringify({ id: request.id, error: { message: String(error) } })); });
      });
    });
    const port = (this.server.address() as { port: number }).port;
    // Keep the main frame and its default execution world stable across independent CDP sessions.
    const frame = {
      id: this.mainId, url: this.a.window.location.href, securityOrigin: this.a.window.location.origin,
      loaderId: 'document-A', mimeType: 'text/html',
    };
    const world = {
      id: 1, uniqueId: '101.102', name: '', origin: frame.securityOrigin,
      auxData: { frameId: frame.id, isDefault: true, type: 'default' },
    };
    const mainFrame = {
      page: (): unknown => page, isDetached: () => this.closed, url: () => frame.url,
      parentFrame: () => null, childFrames: () => [],
    };
    const page = Object.assign(new EventEmitter(), {
      url: mainFrame.url, title: async () => 'A', isClosed: () => this.closed,
      mainFrame: () => mainFrame, frames: () => [mainFrame],
      evaluate: (expression: unknown, argument?: unknown) => this.evaluate(this.a, 'A', expression, this.hostArgument(argument)),
      evaluateHandle: async (expression: unknown, argument?: unknown) =>
        this.hostHandle(await this.evaluate(this.a, 'A', expression, this.hostArgument(argument))),
      locator: (selector: string) => this.locator(selector),
      getByTestId: (testId: string) => this.locator(`[data-testid="${testId}"]`),
      mouse: {
        move: async (x: number, y: number) => this.hostPointer('mousemove', x, y),
        down: async () => this.hostPointer('mousedown'),
        up: () => this.releaseHostPointer(),
      },
      screenshot: async (capture?: { timeout?: number }) => {
        this.trace.push({ object: 'A', operation: 'screenshot' });
        const stop = this.captureGate;
        this.captureGate = undefined;
        if (stop) await stop.wait();
        if (options.pageScreenshot) return options.pageScreenshot(capture);
        // Deliberately marked synthetic capture bytes identify the boundary actually photographed.
        return Buffer.from(`capture:A:count=${this.counts().A}`);
      },
      context: (): unknown => context,
    });
    const context = {
      pages: () => options.noMain ? [] : [page],
      newCDPSession: async (candidate: unknown) => {
        if (candidate !== page && candidate !== mainFrame) throw new Error('Wrong Page identity probe');
        const session = new EventEmitter();
        return Object.assign(session, { send: async (method: string, params?: Record<string, unknown>) => {
          if (method === 'Page.getFrameTree') return { frameTree: { frame } };
          if (method === 'Runtime.enable') {
            session.emit('Runtime.executionContextCreated', { context: world });
            return {};
          }
          // Check the requested CDP mode here. Real Chromium enforces the side-effect guard in the live suites.
          if (method === 'Runtime.evaluate') {
            if (params?.uniqueContextId !== world.uniqueId || params.contextId !== undefined) {
              throw new Error('Expected the current default execution context');
            }
            if (typeof params?.expression !== 'string' || params.throwOnSideEffect !== true ||
                params.returnByValue !== true || params.awaitPromise === true ||
                typeof params.timeout !== 'number' || !Number.isFinite(params.timeout) || params.timeout <= 0) {
              throw new Error('Expected bounded, synchronous, side-effect-checked evaluation');
            }
            try {
              this.trace.push({ object: 'A', operation: 'read-expression', detail: params.expression, count: this.counts().A });
              const value = await this.evaluate(this.a, 'A', params.expression);
              const stop = this.readExpressionGate;
              this.readExpressionGate = undefined;
              if (stop) await stop.wait();
              return { result: remoteValue(value) };
            } catch (error) { return { exceptionDetails: { text: String(error) } }; }
          }
          if (method !== 'Target.getTargetInfo') throw new Error(`Unexpected Page CDP method ${method}`);
          this.trace.push({ object: 'A', operation: 'native-identity' });
          return { targetInfo: { targetId: 'A', type: 'page' } };
        }, detach: async () => {
          session.removeAllListeners();
          this.trace.push({ object: 'A', operation: 'identity-detach' });
        } });
      },
    };
    const browser = Object.assign(new EventEmitter(), {
      contexts: () => [context], isConnected: () => !this.closed,
      newBrowserCDPSession: async () => ({
        send: async (method: string) => {
          if (method !== 'Target.getTargets') throw new Error(`Unexpected Browser CDP method ${method}`);
          return { targetInfos: raw.map(({ id, type, title, url }) => ({ targetId: id, type, title, url })) };
        },
        detach: async () => {},
      }),
      close: async () => { this.closed = true; page.emit('close', page); browser.emit('disconnected'); },
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);
    const raw = [
      ...options.noMain ? [] : [{ id: 'A', type: 'page', title: 'A', url: page.url() }],
      { id: 'B', type: 'iframe', title: 'Hidden webview B', url: 'https://b.fixture.invalid/', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/B` },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => raw })));
    const { PlaywrightCdpAdapter: Adapter } = await import(/* @vite-ignore */ sourceModule('src/cdp/adapter.ts')) as { PlaywrightCdpAdapter: new () => PlaywrightCdpAdapter };
    const { KernelSession: Session } = await import(/* @vite-ignore */ sourceModule('src/session/kernel-session.ts')) as { KernelSession: new (adapter: PlaywrightCdpAdapter, emit: (name: string, value: unknown) => void) => KernelSession };
    this.adapter = new Adapter();
    await this.adapter.connect({ port: 39441 });
    this.session = new Session(this.adapter, (name, value) => {
      const progress = value as { stepId?: string; status?: string };
      this.trace.push({ object: 'session', operation: name, ...(name === 'step-progress' ? { detail: `${progress.stepId}:${progress.status}` } : {}) });
    });
    return this;
  }

  counts() { return { A: Number(this.a.window.actionCount), B: Number(this.b.window.actionCount) }; }
  async observe(id: string) { this.adapter.selectTarget(id); return this.adapter.snapshot(); }
  shots() { return this.session.state.script?.shots ?? {}; }
  async stop() {
    this.clickGate?.release(); this.captureGate?.release(); this.readExpressionGate?.release();
    this.session?.dispose();
    await this.adapter?.disconnect();
    if (this.server) {
      for (const socket of this.server.clients) socket.terminate();
      await new Promise<void>(resolveClosed => this.server!.close(() => resolveClosed()));
    }
    this.a.window.close(); this.b.window.close();
  }
}
