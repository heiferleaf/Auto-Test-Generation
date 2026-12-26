import { EventEmitter } from 'node:events';
import { chromium, type CDPSession } from 'playwright';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { PlaywrightFrameTarget, PlaywrightPageTarget, WebviewCdpTarget } from '../src/cdp/webview-session';
import { independentDom } from './helpers/independent-dom';

const expression = 'window.parcelAccepted';
const lostContext = /上下文|文档|执行环境|页面.*(?:失效|变化|切换)|context|document|navigation/i;
const origin = 'https://orders.test';

async function expectStale(read: Promise<boolean>) {
  await expect(read).rejects.toThrow(lostContext);
  await expect(read).rejects.not.toThrow(/超时|结果未确认|timed?\s*out|unconfirmed/i);
}

function world(id: number, uniqueId: string, isDefault: boolean) {
  return { id, uniqueId, origin, name: isDefault ? '' : 'Electron Isolated Context',
    auxData: { frameId: 'parcel-frame', isDefault, type: isDefault ? 'default' : 'isolated' } };
}

type World = ReturnType<typeof world>;
type Evaluate = { expression: string; contextId?: number; uniqueContextId?: string; throwOnSideEffect?: boolean };
type Wire = { send(method: string, params?: Evaluate): Promise<unknown> };

// Both worlds see the same form. Only the page's own global holds the actual receipt.
// JSDOM evaluates the controlled expressions. Side-effect enforcement is covered in live Electron.
class GuestProtocol extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  readonly reads: Evaluate[] = [];
  readonly dom = independentDom('<input value="Parcel 17"><button>Submit</button>', origin);
  accepted = true;
  onRead?: () => void;

  constructor(public contexts: World[]) { super(); }

  push(packet: unknown) { this.emit('message', JSON.stringify(packet)); }
  announce(context: World) {
    this.push({ method: 'Runtime.executionContextCreated', params: { context } });
  }

  send(raw: string, callback?: (error?: Error) => void) {
    const { id, method, params } = JSON.parse(raw);
    queueMicrotask(() => {
      callback?.();
      if (method === 'Runtime.enable') {
        for (const context of this.contexts) this.announce(context);
      } else if (method === 'Runtime.evaluate') {
        return this.evaluate(id, params);
      } else if (!['Runtime.runIfWaitingForDebugger', 'Runtime.releaseObjectGroup', 'Runtime.releaseObject'].includes(method)) {
        return this.push({ id, error: { message: 'Unexpected protocol request ' + method } });
      }
      this.push({ id, result: {} });
    });
  }

  private evaluate(id: number, params: Evaluate) {
    const business = params.expression.includes(expression);
    if (business) this.reads.push(params);
    const current = this.contexts.find(c => params.uniqueContextId !== undefined
      ? c.uniqueId === params.uniqueContextId
      : params.contextId !== undefined ? c.id === params.contextId : c.auxData.isDefault);
    if (!current) return this.push({ id, error: { message: 'Execution context not found' } });
    this.dom.window.parcelAccepted = current.auxData.isDefault ? this.accepted : !this.accepted;
    let value: unknown;
    try { value = this.dom.window.eval(params.expression); }
    catch (error) { return this.push({ id, result: { exceptionDetails: { text: String(error) } } }); }
    // The old renderer already produced the value before navigation overtook its reply.
    if (business) this.onRead?.();
    this.push({ id, result: { result: { type: typeof value, value } } });
  }

  close() { this.readyState = WebSocket.CLOSED; this.emit('close', 1000, Buffer.alloc(0)); }
  terminate() { this.close(); }
}

function guest(...contexts: World[]) {
  const socket = new GuestProtocol(contexts);
  class SocketConstructor { constructor() { return socket; } }
  const target = new WebviewCdpTarget('guest', 'ws://fixture/guest', SocketConstructor as unknown as new () => WebSocket);
  onTestFinished(() => {
    try { target.dispose(); }
    finally { socket.dom.window.close(); }
  });
  return { target, socket };
}

function expectWorlds(reads: Evaluate[], ...expected: World[]) {
  expect(reads.map(read => read.uniqueContextId)).toEqual(expected.map(context => context.uniqueId));
  for (const read of reads) {
    expect(read).not.toHaveProperty('contextId');
    expect(read.throwOnSideEffect).toBe(true);
  }
}

describe('independent webview expressions use the current document default world', () => {
  it.each([false, true])('reads the page receipt when the preload world arrives first = %s', async preloadFirst => {
    const page = world(preloadFirst ? 9 : 2, '101.102', true);
    const preload = world(preloadFirst ? 2 : 9, '103.104', false);
    const { target, socket } = guest(...(preloadFirst ? [preload, page] : [page, preload]));
    await expect(target.readExpression(expression)).resolves.toBe(true);
    socket.accepted = false;
    await expect(target.readExpression(expression)).resolves.toBe(false);
    expectWorlds(socket.reads, page, page);
  });

  it('does not send the expression to a lone isolated world or an implicit fallback', async () => {
    const { target, socket } = guest(world(7, '901.902', false));
    await expect(target.readExpression(expression)).rejects.toThrow(lostContext);
    expect(socket.reads).toEqual([]);
  });

  it.each(['reuse', 'replace'] as const)('rejects a late success after navigation and context ID %s', async mode => {
    const old = world(7, '111.112', true);
    const next = world(mode === 'reuse' ? old.id : 12, '121.122', true);
    const { target, socket } = guest(old);
    socket.onRead = () => {
      socket.onRead = undefined;
      if (mode === 'reuse') {
        socket.push({ method: 'Runtime.executionContextDestroyed', params: {
          executionContextId: old.id, executionContextUniqueId: old.uniqueId,
        } });
      } else socket.push({ method: 'Runtime.executionContextsCleared', params: {} });
      socket.accepted = false;
      socket.contexts = [next];
      socket.announce(next);
    };
    await expectStale(target.readExpression(expression));
    expectWorlds(socket.reads, old);
    await expect(target.readExpression(expression)).resolves.toBe(false);
    expectWorlds(socket.reads, old, next);
  });
});

// Hold only the successful business reply. Chromium still discovers the frame, selects
// the execution world, performs the read and announces document changes over real CDP.
describe.runIf(process.env.EXPRESSION_OBSERVATION_LIVE === '1')('same-URL navigation during an expression read', () => {
  it.each(['page', 'frame'] as const)('rejects the previous document on the same Playwright %s', async surface => {
    const browser = await chromium.launch({ headless: true, executablePath: process.env.INDEPENDENT_CHROME_EXE });
    onTestFinished(() => browser.close());
    const page = await browser.newPage();
    const context = page.context();
    let revised = false;
    await page.route(origin + '/**', route => {
      const child = new URL(route.request().url()).pathname === '/detail';
      const selected = child === (surface === 'frame');
      const html = '<!doctype html><input value="Parcel 17"><button>Submit</button>' +
        '<script>window.parcelAccepted = ' + (selected !== revised) + '</script>' +
        (child ? '' : '<iframe name="detail" src="/detail"></iframe>');
      return route.fulfill({ contentType: 'text/html', body: html });
    });
    await page.goto(origin + '/desk');
    const frame = surface === 'page' ? page.mainFrame() : page.frame({ name: 'detail' })!;
    const url = frame.url();
    const watcher = await context.newCDPSession(page);
    const { frameTree } = await watcher.send('Page.getFrameTree');
    const frameId = surface === 'page' ? frameTree.frame.id : frameTree.childFrames![0].frame.id;
    let active: string | undefined;
    const retired: string[] = [];
    watcher.on('Runtime.executionContextCreated', ({ context: world }) => {
      if (world.auxData?.isDefault && world.auxData.frameId === frameId) active = world.uniqueId;
    });
    watcher.on('Runtime.executionContextDestroyed', event => retired.push(event.executionContextUniqueId));
    watcher.on('Runtime.executionContextsCleared', () => { if (active) retired.push(active); });
    await watcher.send('Runtime.enable');
    expect(active).toBeTruthy();
    const original = active;

    let replaceOnRead = false;
    const receipts: unknown[] = [];
    const connect = context.newCDPSession.bind(context);
    const intercept = vi.spyOn(context, 'newCDPSession').mockImplementation(async owner => {
      const session = await connect(owner);
      const wire = session as unknown as Wire;
      const send = wire.send.bind(wire);
      wire.send = async (method, params) => {
        const result = await send(method, params);
        if (method === 'Runtime.evaluate' && params?.expression.includes(expression)) {
          receipts.push(result);
          if (replaceOnRead) {
            replaceOnRead = false;
            revised = true;
            await frame.goto(url);
          }
        }
        return result;
      };
      return session;
    });
    try {
      const bind = () => surface === 'page'
        ? new PlaywrightPageTarget('desk', page)
        : new PlaywrightFrameTarget('detail', frame);
      const target = bind();
      await expect(target.readExpression(expression)).resolves.toBe(true);
      receipts.length = 0;
      replaceOnRead = true;
      await expectStale(target.readExpression(expression));
      expect(receipts).toHaveLength(1);
      expect(receipts).toMatchObject([{ result: { type: 'boolean', value: true } }]);
      expect(retired).toContain(original);
      expect(active).toBeTruthy();
      expect(active).not.toBe(original);
      expect(page.isClosed()).toBe(false);
      expect(frame.isDetached()).toBe(false);
      expect(surface === 'page' ? page.mainFrame() : page.frame({ name: 'detail' })).toBe(frame);
      expect(frame.url()).toBe(url);
      expect(await frame.evaluate(expression)).toBe(false);
      await expect(bind().readExpression(expression)).resolves.toBe(false);
    } finally {
      intercept.mockRestore();
      await watcher.detach();
    }
  }, 30_000);
});

describe.runIf(process.env.EXPRESSION_OBSERVATION_LIVE === '1')('bounded expression reads on a same-origin frame', () => {
  it.each(['host check', 'connection', 'result'] as const)('recovers after a stalled %s', async phase => {
    const browser = await chromium.launch({ headless: true, executablePath: process.env.INDEPENDENT_CHROME_EXE });
    onTestFinished(() => browser.close());
    const page = await browser.newPage();
    const context = page.context();
    await page.route(origin + '/**', route => route.fulfill({ contentType: 'text/html',
      body: new URL(route.request().url()).pathname === '/desk'
        ? '<iframe name="detail" src="/detail"></iframe>'
        : '<input value="Parcel 17"><script>window.parcelAccepted = true</script>',
    }));
    await page.goto(origin + '/desk');
    const frame = page.frame({ name: 'detail' })!;
    expect(await frame.evaluate(expression)).toBe(true);

    // Only the test client's receipt is delayed. Chromium and its event loop keep running.
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let delayed = 0, released = false;
    async function hold() {
      if (released) return;
      delayed++;
      try { await barrier; }
      finally { delayed--; }
    }
    function resume() { released = true; release(); }

    // A host check may read the frame element directly or inspect its owning document.
    const restore: Array<() => void> = [];
    function delayCheck(owner: object, name: string) {
      const methods = owner as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const invoke = methods[name].bind(owner);
      const spy = vi.spyOn(methods, name).mockImplementation(async (...args) => {
        const result = await invoke(...args);
        await hold();
        return result;
      });
      restore.push(() => spy.mockRestore());
    }
    if (phase === 'host check') {
      delayCheck(frame, 'frameElement');
      for (const owner of [page, page.mainFrame(), frame]) {
        delayCheck(owner, 'evaluate');
        delayCheck(owner, 'evaluateHandle');
      }
    }

    const live = new Set<CDPSession>();
    const sent: string[] = [];
    const fresh = 'window.revisedParcel === 17';
    const connect = context.newCDPSession.bind(context);
    const intercept = vi.spyOn(context, 'newCDPSession').mockImplementation(async owner => {
      const session = await connect(owner);
      live.add(session);
      const detach = session.detach.bind(session);
      session.detach = async () => { await detach(); live.delete(session); };
      const wire = session as unknown as Wire;
      const send = wire.send.bind(wire);
      wire.send = async (method, params) => {
        const source = method === 'Runtime.evaluate' && [expression, fresh].find(code => params?.expression.includes(code));
        if (source) sent.push(source);
        const result = await send(method, params);
        if (phase === 'result' && source === expression) await hold();
        if (phase === 'host check' && !source && method === 'Runtime.evaluate') await hold();
        return result;
      };
      if (phase === 'connection') await hold();
      return session;
    });
    try {
      const target = new PlaywrightFrameTarget('detail', frame);
      async function readWhileStalled() {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            target.readExpression(expression).then(
              value => ({ status: 'accepted' as const, value }),
              (error: unknown) => ({ status: 'rejected' as const, error }),
            ),
            new Promise<{ status: 'still pending' }>(resolve => {
              timer = setTimeout(() => resolve({ status: 'still pending' }), 5000);
            }),
          ]);
        } finally { clearTimeout(timer); }
      }
      function expectReadLimit(result: Awaited<ReturnType<typeof readWhileStalled>>) {
        expect(result).toMatchObject({ status: 'rejected' });
        if (result.status !== 'rejected') return;
        const reason = result.error instanceof Error ? result.error.message : String(result.error);
        expect(reason).toMatch(/读取|只读|表达式|求值|宿主|连接|上下文|CDP|read|evaluat|expression|host|connect|context/i);
        expect(reason).toMatch(/超时|限时|时限|未完成|未结束|未返回|未释放|仍在|在途|进行中|正忙|繁忙|占用|timed?\s*out|deadline|pending|in progress|busy/i);
        expect(reason).not.toMatch(/未确认|结果不确定|写入|轮询|等待条件|条件等待|条件超时|条件未满足|waitUntil|polling|waiting for (?:a )?condition|unconfirmed|unknown outcome/i);
      }
      expectReadLimit(await readWhileStalled());
      expect(delayed, 'the selected response must still be withheld at the deadline').toBeGreaterThan(0);
      if (phase === 'connection') {
        const retries = await Promise.all(Array.from({ length: 4 }, readWhileStalled));
        for (const retry of retries) expectReadLimit(retry);
        expect(delayed, 'one unresolved connection to the same frame').toBe(1);
      }
      const dispatched = phase === 'result' ? [expression] : [];
      expect(sent).toEqual(dispatched);
      resume();
      await vi.waitFor(() => {
        expect(delayed).toBe(0);
        expect(live.size).toBe(0);
      }, { timeout: 2500 });
      await page.evaluate('window.revisedParcel = 17');
      await frame.evaluate('window.parcelAccepted = false; window.revisedParcel = 18');
      expect(await page.evaluate(fresh)).toBe(true);
      expect(await frame.evaluate(fresh)).toBe(false);
      await expect(target.readExpression(fresh)).resolves.toBe(false);
      expect(sent).toEqual([...dispatched, fresh]);
      await vi.waitFor(() => expect(live.size).toBe(0));
    } finally {
      resume();
      intercept.mockRestore();
      for (const undo of restore) undo();
    }
  }, 30_000);
});

it.runIf(process.env.EXPRESSION_OBSERVATION_LIVE === '1')(
  'does not substitute sibling C when A disappears while locating the still-connected frame B',
  async () => {
    const browser = await chromium.launch({ headless: true, executablePath: process.env.INDEPENDENT_CHROME_EXE });
    onTestFinished(() => browser.close());
    const condition = 'window.ready';
    const context = await browser.newContext();

    // Calibrate on a stable page and exercise each reply boundary before the condition.
    // A new page per attempt keeps DOM order, creation order and frame identity independent.
    async function attempt(removeAfter: number) {
      const page = await context.newPage();
      const restore: Array<() => void> = [];
      let observer: CDPSession | undefined;
      try {
        await page.route(origin + '/**', route => route.fulfill({ contentType: 'text/html',
          body: new URL(route.request().url()).pathname === '/desk'
            ? '<script>window.ready = true</script>' + ['A', 'B', 'C'].map(name =>
              `<iframe width="240" height="140" name="${name}" src="/parcel"></iframe>`).join('')
            : '<input value="Parcel"><button>Submit</button><script>window.ready = window.name !== "B"</script>',
        }));
        await page.goto(origin + '/desk');
        const b = page.frame({ name: 'B' })!, c = page.frame({ name: 'C' })!;
        const state = () => page.evaluate(() => Array.from(document.querySelectorAll('iframe'), el =>
          [el.name, (el.contentWindow as Window & { ready: boolean }).ready]));
        expect(await state()).toEqual([['A', true], ['B', false], ['C', true]]);
        observer = await context.newCDPSession(page);
        // Identify B in a separate CDP session by its name, never by sibling index.
        const defaults = new Set<string>();
        observer.on('Runtime.executionContextCreated', ({ context: world }) => {
          if (world.auxData?.isDefault) defaults.add(world.uniqueId);
        });
        await observer.send('Runtime.enable');
        const worlds = await Promise.all([...defaults].map(async uniqueContextId => {
          const { result } = await observer!.send('Runtime.evaluate', {
            uniqueContextId, expression: 'window.name', returnByValue: true,
          });
          return { uniqueContextId, name: result.value };
        }));
        const parcel = worlds.filter(world => world.name === 'B');
        expect(parcel).toHaveLength(1);
        const bWorld = parcel[0].uniqueContextId;
        expect(bWorld).toBeTruthy();
        const sent: Evaluate[] = [];
        let replies = 0, locating = true;
        let removal: Promise<boolean> | undefined;
        async function beforeDelivery() {
          if (!locating || sent.length || removal || ++replies !== removeAfter) return;
          // The original API has finished reading its answer. The target has not yet received it.
          removal = observer!.send('Runtime.evaluate', {
            expression: 'document.querySelector("iframe[name=A]").remove(); document.querySelectorAll("iframe").length === 2',
            returnByValue: true,
          }).then(reply => reply.result.value === true);
          await removal;
        }

        // Observe both Playwright and CDP discovery. No particular method or packet order is required.
        const handles = new WeakSet<object>();
        function instrument(owner: object, name: string) {
          const api = owner as Record<string, (...args: unknown[]) => Promise<unknown>>;
          const invoke = api[name].bind(owner);
          const spy = vi.spyOn(api, name).mockImplementation(async (...args) => {
            const result = await invoke(...args);
            if ((name === 'frameElement' || name === 'evaluateHandle') &&
                result && typeof result === 'object' && !handles.has(result)) {
              handles.add(result);
              instrument(result, 'evaluate');
            }
            await beforeDelivery();
            return result;
          });
          restore.push(() => spy.mockRestore());
        }
        for (const owner of [page, page.mainFrame(), b]) {
          instrument(owner, 'evaluate');
          instrument(owner, 'evaluateHandle');
        }
        instrument(b, 'frameElement');
        const connect = context.newCDPSession.bind(context);
        const intercept = vi.spyOn(context, 'newCDPSession').mockImplementation(async owner => {
          const session = await connect(owner);
          const wire = session as unknown as Wire;
          const send = wire.send.bind(wire);
          wire.send = async (method, params) => {
            if (method === 'Runtime.evaluate' && params?.expression.includes(condition)) sent.push({ ...params });
            const result = await send(method, params);
            await beforeDelivery();
            return result;
          };
          await beforeDelivery();
          return session;
        });
        restore.push(() => intercept.mockRestore());
        const read = () => new PlaywrightFrameTarget('parcel-B', b).readExpression(condition);
        const result = await read().then(value => ({ value }), (error: unknown) => ({ error }));
        locating = false;
        const firstCount = sent.length;
        expect(firstCount).toBeLessThanOrEqual(1);
        const removed = removal !== undefined;
        if (removed) expect(await removal).toBe(true);
        expect(await state()).toEqual(removed ? [['B', false], ['C', true]] : [['A', true], ['B', false], ['C', true]]);
        expect(page.frame({ name: 'B' })).toBe(b);
        expect(page.frame({ name: 'C' })).toBe(c);
        expect(b.isDetached()).toBe(false);
        if ('error' in result) {
          expect(removed, String(result.error)).toBe(true);
          expect(String(result.error)).toMatch(/宿主|框架|目标|身份|定位|变化|已变|失效|切换|子页|页面|重新观察|frame|target|changed|stale|context|文档|上下文/i);
          expect(String(result.error)).not.toMatch(/超时|结果未确认|timed?\s*out|unconfirmed/i);
        } else {
          expect(firstCount).toBe(1);
          expect(result.value, 'only B is false, removal after reply ' + removeAfter).toBe(false);
        }
        await b.evaluate('window.ready = true');
        await c.evaluate('window.ready = false');
        await expect(read()).resolves.toBe(true);
        expect(sent).toHaveLength(firstCount + 1);
        for (const request of sent) {
          expect(request, 'B only, removal after reply ' + removeAfter)
            .toMatchObject({ uniqueContextId: bWorld, throwOnSideEffect: true });
          expect(request).not.toHaveProperty('contextId');
        }
        return { replies, removed };
      } finally {
        for (const undo of restore) undo();
        try { await observer?.detach(); }
        finally { await page.close(); }
      }
    }

    const stable = await attempt(0);
    expect(stable.replies).toBeGreaterThan(0);
    let exercised = 0;
    for (let index = 1; index <= stable.replies; index++) {
      if ((await attempt(index)).removed) exercised++;
    }
    expect(exercised).toBeGreaterThan(0);
  }, 60_000,
);
