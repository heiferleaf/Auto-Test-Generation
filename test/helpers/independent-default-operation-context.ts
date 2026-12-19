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

type Trace = { object: string; operation: string; detail?: string; count?: number };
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
  private readonly elements = new WeakMap<object, Element>();
  readonly mainId = 'A';
  readonly webviewId = 'B';
  adapter!: PlaywrightCdpAdapter;
  session!: KernelSession;
  clickGate?: ReturnType<typeof gate>;
  captureGate?: ReturnType<typeof gate>;
  evaluationGate?: { includes: string; gate: ReturnType<typeof gate> };
  private server?: WebSocketServer;
  private closed = false;

  private async evaluate(dom: DomFixture, object: string, expression: unknown, argument?: unknown) {
    const source = typeof expression === 'function' ? `(${String(expression)})(window.__fixtureArgument)` : String(expression);
    this.trace.push({ object, operation: 'evaluate', detail: source });
    dom.window.__fixtureArgument = argument;
    const value = dom.window.eval(source);
    const stop = this.evaluationGate;
    if (stop && source.includes(stop.includes)) {
      this.evaluationGate = undefined;
      await stop.gate.wait();
    }
    return value;
  }

  private async releaseHostPointer() {
    this.hostPointer('mouseup');
    const stop = this.clickGate;
    this.clickGate = undefined;
    if (stop) await stop.wait();
  }

  private locator(selector: string) {
    const fixture = this;
    const node = (): Element | null => fixture.a.window.document.querySelector(selector);
    const evaluate = (el: Element | null, expression: ElementExpression, arg?: unknown) => {
      if (!el) throw new Error('Fixture locator not found');
      const value = typeof arg === 'object' && arg !== null ? fixture.elements.get(arg) ?? arg : arg;
      const operation = fixture.a.window.eval(`(${String(expression)})`);
      return typeof operation === 'function' ? operation(el, value) : operation;
    };
    const result = {
      first: () => result, nth: () => result,
      count: async () => node() ? 1 : 0,
      isVisible: async () => !!node(),
      evaluate: async (expression: ElementExpression, arg?: unknown) => evaluate(node(), expression, arg),
      evaluateHandle: async (expression: ElementExpression, arg?: unknown) => {
        const pinned = evaluate(node(), expression, arg) as HTMLElement;
        if (!(pinned instanceof fixture.a.window.HTMLElement)) throw new Error('Expected fixture element handle');
        const handle = {
          evaluate: async (fn: ElementExpression, value?: unknown) => evaluate(pinned, fn, value),
          waitForElementState: async (state: string) => {
            if (state !== 'enabled' || !pinned.isConnected || pinned.matches(':disabled')) throw new Error('Fixture control is not enabled');
          },
          scrollIntoViewIfNeeded: async () => pinned.scrollIntoView(),
          dispose: async () => { fixture.elements.delete(handle); },
        };
        fixture.elements.set(handle, pinned);
        return handle;
      },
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
      const remoteObjects = new Map<string, { value: object; group: string }>();
      let nextObject = 0;
      socket.on('message', data => {
        const request = JSON.parse(String(data));
        this.trace.push({ object: 'B', operation: request.method, detail: request.params?.type });
        void (async () => {
          let result: unknown = {};
          if (request.method === 'Runtime.enable') {
            socket.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, auxData: { isDefault: false } } } }));
          } else if (request.method === 'Runtime.evaluate') {
            try {
              const value = await this.evaluate(this.b, 'B', request.params.expression);
              if (request.params.returnByValue === false && value !== null && ['function', 'object'].includes(typeof value)) {
                const objectId = String(++nextObject);
                remoteObjects.set(objectId, { value, group: request.params.objectGroup });
                result = { result: { type: typeof value, objectId } };
              } else result = { result: remoteValue(value) };
            }
            catch (error) { result = { exceptionDetails: { text: String(error) } }; }
          } else if (request.method === 'Runtime.callFunctionOn') {
            const object = remoteObjects.get(request.params.objectId);
            if (!object) throw new Error('Unknown fixture remote object');
            const fn = this.b.window.eval(`(${request.params.functionDeclaration})`);
            try { result = { result: remoteValue(await fn.call(object.value)) }; }
            catch (error) { result = { exceptionDetails: { text: String(error) } }; }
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
    const page = {
      url: () => 'https://a.fixture.invalid/', title: async () => 'A', isClosed: () => false,
      evaluate: (expression: unknown, argument?: unknown) => this.evaluate(this.a, 'A', expression, argument),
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
      context: () => context,
    };
    const context = {
      pages: () => options.noMain ? [] : [page],
      newCDPSession: async (candidate: unknown) => {
        if (candidate !== page) throw new Error('Wrong Page identity probe');
        return { send: async (method: string) => {
          if (method !== 'Target.getTargetInfo') throw new Error(`Unexpected Page CDP method ${method}`);
          this.trace.push({ object: 'A', operation: 'native-identity' });
          return { targetInfo: { targetId: 'A', type: 'page' } };
        }, detach: async () => { this.trace.push({ object: 'A', operation: 'identity-detach' }); } };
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
      close: async () => { this.closed = true; browser.emit('disconnected'); },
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
    this.clickGate?.release(); this.captureGate?.release(); this.evaluationGate?.gate.release();
    this.session?.dispose();
    await this.adapter?.disconnect();
    if (this.server) {
      for (const socket of this.server.clients) socket.terminate();
      await new Promise<void>(resolveClosed => this.server!.close(() => resolveClosed()));
    }
    this.a.window.close(); this.b.window.close();
  }
}
