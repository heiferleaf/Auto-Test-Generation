import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright';
import { describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import type { Script } from '../src/types/step';
import { JSDOM } from './helpers/dom';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';
import { independentDom } from './helpers/independent-dom';
import { useOrderSession } from './helpers/independent-order-session';
import { browserLive, launchContractBrowser } from './helpers/independent-ui-browser';
import { browserExport, browserImport } from './helpers/independent-ui-contract';

const connection = { port: 9222 };
const onePress = ['pointerdown', 'mousedown', 'click'];

// jsdom 的 click() 不会派发按下事件。逐项发送，并在业务按钮本身记录实际收到的事件。
function observeButton(button: HTMLElement) {
  const view = button.ownerDocument.defaultView!;
  const events: string[] = [];
  for (const type of onePress) button.addEventListener(type, event => events.push(event.type));
  return {
    events,
    press() {
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        const Input = type.startsWith('pointer') && view.PointerEvent ? view.PointerEvent : view.MouseEvent;
        button.dispatchEvent(new Input(type, { bubbles: true, cancelable: true, button: 0 }));
      }
    },
  };
}

it.each(['页面退出', '页面拒绝安装监听'])('%s时点选必须明确失败，恢复后同一连接可以重新点选', async failure => {
  const adapter = new PlaywrightCdpAdapter();
  const { window } = new JSDOM('<button data-testid="accept">接单</button>', { runScripts: 'outside-only' });
  const button = window.document.querySelector('button')!;
  button.getBoundingClientRect = () => new window.DOMRect(20, 20, 120, 36);
  const business = observeButton(button);
  const hits = vi.fn();
  try {
    prepareTransportConnection(async expression => window.eval(expression));
    vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('Unexpected CDP connection'));
    await adapter.connect(connection);
    expect(adapter.listTargets()).toMatchObject([{ id: 'main' }]);
    const browser: Browser = await vi.mocked(chromium.connectOverCDP).mock.results.at(-1)!.value;
    const page = browser.contexts()[0].pages()[0];
    let restore: () => void;
    if (failure === '页面退出') {
      // The CDP connection survives. Both discovery endpoints and the old page agree it is gone.
      const contexts = vi.spyOn(browser, 'contexts').mockReturnValue([]);
      const closed = vi.spyOn(page, 'isClosed').mockReturnValue(true);
      const evaluate = vi.spyOn(page, 'evaluate').mockRejectedValue(new Error('Target closed'));
      const session = await browser.newBrowserCDPSession();
      const targets = vi.spyOn(session, 'send').mockResolvedValue({ targetInfos: [] });
      const discovery = vi.spyOn(browser, 'newBrowserCDPSession').mockResolvedValue(session);
      const discover = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async () => Response.json([]));
      restore = () => {
        for (const mock of [contexts, closed, evaluate, targets, discovery]) mock.mockRestore();
        vi.mocked(fetch).mockImplementation(discover);
      };
    } else {
      const denied = vi.spyOn(window.EventTarget.prototype, 'addEventListener')
        .mockImplementation(() => { throw new Error('页面拒绝安装监听'); });
      restore = () => denied.mockRestore();
    }
    await expect(Promise.resolve().then(() => adapter.startPick(hits))).rejects.toThrow(
      /目标|页面|监听|点选|target|pick|inject/i,
    );
    restore();
    business.press();
    expect(business.events).toEqual(onePress);
    expect(hits).not.toHaveBeenCalled();
    await adapter.startPick(hits);
    business.press();
    await vi.waitFor(() => expect(hits.mock.calls).toMatchObject([[{ testId: 'accept' }, 'main']]));
    expect(business.events).toEqual(onePress);
  } finally {
    try { await adapter.disconnect(); }
    finally { vi.restoreAllMocks(); window.close(); }
  }
});

it('第一页已安装而第二页拒绝安装时，整轮失败并还原两个页面的首次普通点击', async () => {
  const adapter = new PlaywrightCdpAdapter();
  const hits = vi.fn();
  const attempts: string[] = [];
  const docs = ['queue', 'detail'].map(id => {
    const { window } = new JSDOM(`<button data-testid="${id}">确认</button>`, { runScripts: 'outside-only' });
    const button = window.document.querySelector('button')!;
    button.getBoundingClientRect = () => new window.DOMRect(20, 20, 120, 36);
    const business = observeButton(button);
    const info = { id, type: 'page', title: id, url: `https://controlled.fixture.invalid/${id}` };
    return { window, business, info };
  });
  try {
    const [a, b] = docs;
    const added = vi.spyOn(a.window.EventTarget.prototype, 'addEventListener');
    const listen = b.window.EventTarget.prototype.addEventListener;
    const denied = vi.spyOn(b.window.EventTarget.prototype, 'addEventListener')
      .mockImplementation(function (this: EventTarget, type, ...args) {
        if (type === 'click') {
          attempts.push('detail refused');
          throw new Error('详情页拒绝安装监听');
        }
        Reflect.apply(listen, this, [type, ...args]);
      });
    const pages = docs.map(({ window, info }) => ({
      url: () => info.url, title: async () => info.title, isClosed: () => false, context: () => context,
      evaluate: async (source: string) => {
        const result = window.eval(source);
        if (window === a.window && !attempts.length && added.mock.calls.some(([name]) => name === 'click')) {
          attempts.push('queue installed');
        }
        return result;
      },
    }));
    const context = {
      pages: () => pages,
      newCDPSession: async (candidate: unknown) => {
        const owner = docs[pages.findIndex(page => page === candidate)];
        if (!owner) throw new Error('Unexpected page');
        return {
          send: async () => ({ targetInfo: { targetId: owner.info.id, type: 'page' } }),
          detach: async () => undefined,
        };
      },
    };
    const browser = Object.assign(new EventEmitter(), {
      contexts: () => [context], isConnected: () => true,
      newBrowserCDPSession: async () => ({
        send: async () => ({ targetInfos: docs.map(({ info: { id, ...other } }) => ({ ...other, targetId: id })) }),
        detach: async () => undefined,
      }),
      close: async () => { browser.emit('disconnected'); },
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(docs.map(doc => doc.info)));
    await adapter.connect(connection);
    expect(adapter.listTargets().map(target => target.id).sort()).toEqual(['detail', 'queue']);
    await expect(Promise.resolve().then(() => adapter.startPick(hits))).rejects.toThrow(
      /目标|页面|监听|点选|target|pick|inject/i,
    );
    expect(attempts).toEqual(['queue installed', 'detail refused']);
    // 检查退出后的首次点击，不能靠重连、新一轮安装或主动取消释放旧监听。
    a.business.press();
    expect(a.business.events).toEqual(onePress);
    expect(b.business.events).toEqual([]);
    b.business.press();
    expect(b.business.events).toEqual(onePress);
    expect(hits).not.toHaveBeenCalled();
    denied.mockRestore();
    await adapter.startPick(hits);
    b.business.press();
    await vi.waitFor(() => expect(hits.mock.calls).toMatchObject([[{ testId: 'detail' }, 'detail']]));
    expect(a.business.events).toEqual(onePress);
    expect(b.business.events).toEqual(onePress);
  } finally {
    try { await adapter.disconnect(); }
    finally { vi.restoreAllMocks(); for (const { window } of docs) window.close(); }
  }
});

it('一个内嵌目标的第二个同源文档被后发连接抢先占用时，首个文档也不得局部就绪', async () => {
  const pending = new PlaywrightCdpAdapter();
  const owner = new PlaywrightCdpAdapter();
  const earlier = vi.fn(), later = vi.fn();
  const url = 'https://controlled.fixture.invalid/orders';
  const { window: root } = independentDom('<button data-testid="queue">列表</button><iframe></iframe>', url);
  const child = root.document.querySelector('iframe').contentWindow;
  child.document.body.innerHTML = '<button data-testid="claim">接单</button>';
  const queue = root.document.querySelector('button');
  const claim = child.document.querySelector('button');
  claim.getBoundingClientRect = () => new child.DOMRect(20, 20, 120, 36);
  const open = observeButton(queue), assign = observeButton(claim);
  const installed = vi.spyOn(root.document as Document, 'addEventListener');
  const order: string[] = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  try {
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    // 另一连接直接观察同一个子文档，直到第一个连接已经在外层文档就绪才请求点选。
    prepareTransportConnection(async source => child.eval(source));
    await owner.connect(connection);
    const discover = vi.mocked(fetch).getMockImplementation()!;
    const guest = { id: 'orders', type: 'webview', title: '订单', url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/orders` };
    vi.mocked(fetch).mockImplementation((input, init) => input === `http://127.0.0.1:${port}/json`
      ? Promise.resolve(Response.json([guest])) : discover(input, init));
    const browser = Object.assign(new EventEmitter(), {
      contexts: () => [], isConnected: () => true,
      newBrowserCDPSession: async () => ({
        send: async () => ({ targetInfos: [{ targetId: guest.id, type: guest.type, title: guest.title, url }] }),
        detach: async () => undefined,
      }),
      close: async () => { browser.emit('disconnected'); },
    });
    vi.mocked(chromium.connectOverCDP).mockResolvedValueOnce(browser as unknown as Browser)
      .mockRejectedValue(new Error('Unexpected CDP connection'));
    server.on('connection', socket => socket.on('message', async wire => {
      const { id, method, params } = JSON.parse(wire.toString());
      let result: unknown = {};
      if (method === 'Runtime.enable') {
        for (const contextId of [1, 2]) socket.send(JSON.stringify({
          method: 'Runtime.executionContextCreated', params: { context: {
            id: contextId, origin: root.location.origin, auxData: { isDefault: true, frameId: 'frame-' + contextId },
          } },
        }));
      } else if (method === 'Runtime.evaluate') {
        try {
          const nested = params.contextId === 2;
          if (nested && order.length === 1) {
            order.push('detail held');
            await owner.startPick(later);
            order.push('detail armed by owner');
          }
          // 两个请求可能在同一轮事件循环内到达。在让出执行权之前观察同步安装结果。
          const evaluation = (nested ? child : root).eval(params.expression);
          if (!nested && !order.length && installed.mock.calls.some(([name]) => name === 'click')) {
            order.push('queue armed');
          }
          const value = await evaluation;
          result = { result: { type: typeof value, value } };
        } catch (error) { result = { exceptionDetails: { text: String(error) } }; }
      }
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ id, result }));
    }));
    await pending.connect({ port });
    expect(pending.listTargets()).toMatchObject([{ id: 'orders', type: 'webview' }]);
    const refusal = await Promise.resolve().then(() => pending.startPick(earlier)).then(() => '', error => String(error));
    expect(order, refusal).toEqual(['queue armed', 'detail held', 'detail armed by owner']);
    expect.soft(refusal).toMatch(/冲突|占用|已有|监听|点选|busy|conflict|pick/i);
    open.press();
    expect.soft(open.events).toEqual(onePress);
    assign.press();
    expect(assign.events).toEqual([]);
    await vi.waitFor(() => expect(later.mock.calls).toMatchObject([[{ testId: 'claim' }, 'main']]));
    expect(earlier).not.toHaveBeenCalled();
    await owner.cancelPick();
    assign.press();
    expect(assign.events).toEqual(onePress);
    expect(earlier).not.toHaveBeenCalled();
    await pending.startPick(earlier);
    assign.press();
    await vi.waitFor(() => expect(earlier.mock.calls).toMatchObject([[{ testId: 'claim' }, 'orders']]));
    expect(later).toHaveBeenCalledOnce();
    expect(open.events).toEqual(onePress);
    expect(assign.events).toEqual(onePress);
  } finally {
    try { await Promise.all([pending.disconnect(), owner.disconnect()]); }
    finally {
      for (const peer of server.clients) peer.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
      vi.restoreAllMocks();
      root.close();
    }
  }
}, 15_000);

it('两个独立连接争用同一页时拒绝第二次点选，不撤销或窃取先到的监听', async () => {
  const first = new PlaywrightCdpAdapter();
  const other = new PlaywrightCdpAdapter();
  const { window } = new JSDOM('<button data-testid="assign">派单</button>', { runScripts: 'outside-only' });
  const button = window.document.querySelector('button')!;
  button.getBoundingClientRect = () => new window.DOMRect(20, 20, 120, 36);
  const business = observeButton(button);
  const owner = vi.fn(), contender = vi.fn();
  try {
    for (const adapter of [first, other]) {
      prepareTransportConnection(async expression => window.eval(expression));
      vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('Unexpected CDP connection'));
      await adapter.connect(connection);
    }
    await first.startPick(owner);
    await expect(Promise.resolve().then(() => other.startPick(contender))).rejects.toThrow(
      /冲突|占用|已有|监听|点选|busy|conflict|pick/i,
    );
    business.press();
    expect(business.events).toEqual([]);
    await vi.waitFor(() => expect(owner.mock.calls).toMatchObject([[{ testId: 'assign' }, 'main']]));
    expect(contender).not.toHaveBeenCalled();
    await first.cancelPick();
    business.press();
    expect(business.events).toEqual(onePress);
    await other.startPick(contender);
    business.press();
    await vi.waitFor(() => expect(contender.mock.calls).toMatchObject([[{ testId: 'assign' }, 'main']]));
    expect(owner).toHaveBeenCalledOnce();
    expect(business.events).toEqual(onePress);
  } finally {
    try { await Promise.all([first.disconnect(), other.disconnect()]); }
    finally { vi.restoreAllMocks(); window.close(); }
  }
});

// INDEPENDENT_BROWSER_LIVE=1. The workbench runs in a separate headless browser.
describe.runIf(browserLive)('工作台点选连接后新加载的同源页面', () => {
  const session = useOrderSession();
  type Target = { id: string; title: string; type: string };
  const targets = () => session.call<Target[]>('app.list_targets');
  const html = (title: string, id: string) => `<!doctype html><title>${title}</title>
    <button data-testid="${id}">接单</button><output></output>
    <script>
      for (const type of ['pointerdown','mousedown','click']) {
        document.querySelector('button').addEventListener(type, e =>
          document.querySelector('output').append(e.type + ':' + e.isTrusted + '|'));
      }
    </script>`;

  it('准备时主动发现子页，点选首击仅回填子页定位，退出后主、子页首击均生效', async () => {
    const { page } = session;
    await page.route('http://pickup.test/**', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: route.request().url().endsWith('/detail') ? html('派单详情', 'detail-17') : html('派单列表', 'queue'),
    }));
    await page.goto('http://pickup.test/list');
    const initial = await targets();
    expect(initial).toMatchObject([{ type: 'page', title: '派单列表' }]);
    const draft: Script = {
      schema: 'electron-auto-test/step/v2', app: { name: '派单列表' },
      steps: [{
        id: 'inspect', type: 'waitUntil', source: 'agent', target: initial[0].id,
        params: { timeoutMs: 7131, assertion: { kind: 'textContains', value: '接单', locator: { testId: 'queue' } } },
      }],
    };
    const browser = await launchContractBrowser();
    try {
      const ui = await browser.newPage();
      ui.setDefaultTimeout(5000);
      await ui.goto(session.workbenchUrl);
      await ui.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
      await browserImport(ui, draft);
      await ui.locator('[data-cfg-node="inspect"]').click();
      await ui.locator('[data-action="edit"]').click();
      const pick = ui.locator('[data-action="pick"]');
      await pick.waitFor();
      // Do not refresh the product's target list between mounting the child and picking.
      await page.evaluate(() => new Promise<void>(resolve => {
        const frame = document.createElement('iframe');
        frame.onload = () => resolve();
        frame.src = '/detail';
        document.body.append(frame);
      }));
      const child = page.frameLocator('iframe');
      const accept = child.getByTestId('detail-17');
      await accept.waitFor({ timeout: 3000 });
      const effects = () => Promise.all([page.locator('output').textContent(), child.locator('output').textContent()]);
      expect(await effects()).toEqual(['', '']);
      await pick.click();
      const banner = ui.locator('[data-pick-mode]');
      await banner.filter({ hasText: /真实软件|靶机|目标软件/ }).filter({ hasNotText: /准备|安装|初始化|启动中/ }).waitFor();
      await accept.click({ timeout: 3000 });
      expect(await effects()).toEqual(['', '']);
      await banner.waitFor({ state: 'detached' });
      expect(await effects()).toEqual(['', '']);
      await accept.click({ timeout: 3000 });
      const pressed = 'pointerdown:true|mousedown:true|click:true|';
      expect(await effects()).toEqual(['', pressed]);
      await page.getByTestId('queue').click({ timeout: 3000 });
      expect(await effects()).toEqual([pressed, pressed]);
      await ui.locator('[data-action="save-edit"]').click();
      const saved: Script = await browserExport(ui);
      const children = (await targets()).filter(item => item.title === '派单详情');
      expect(children).toMatchObject([{ type: 'webview' }]);
      expect(children[0].id).not.toBe(initial[0].id);
      expect(saved.steps).toMatchObject([{
        id: 'inspect', target: children[0].id,
        params: { timeoutMs: 7131, assertion: { kind: 'textContains', value: '接单', locator: { testId: 'detail-17' } } },
      }]);
      expect(await session.call('page.read_text', {
        targetId: saved.steps[0].target, locator: saved.steps[0].params!.assertion!.locator,
      })).toEqual({ text: '接单', truncated: false });
      expect(await effects()).toEqual([pressed, pressed]);
    } finally { await browser.close(); }
  }, 30_000);
});
