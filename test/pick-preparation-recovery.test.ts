import { chromium, type Browser } from 'playwright';
import { expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';
import { independentDom } from './helpers/independent-dom';
import { independentFrameRealm } from './helpers/independent-frame-realm';

function gate() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  return { release, held };
}

function fixture() {
  const { window } = independentDom('<button data-testid="queue">接单</button>', 'https://controlled.fixture.invalid/');
  const button: HTMLButtonElement = window.document.querySelector('button');
  const business = vi.fn();
  button.addEventListener('click', business);
  prepareTransportConnection(async expression => window.eval(expression));
  vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('Unexpected CDP connection'));
  const adapter = new PlaywrightCdpAdapter();
  return {
    adapter, window, button, business,
    async connect() {
      await adapter.connect({ port: 9222 });
      expect(adapter.listTargets()).toMatchObject([{ id: 'main' }]);
      const browser: Browser = await vi.mocked(chromium.connectOverCDP).mock.results.at(-1)!.value;
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      vi.spyOn(window.Date, 'now').mockImplementation(() => Date.now());
      return browser.contexts()[0].pages()[0];
    },
    async close() {
      vi.useRealTimers();
      try { await adapter.disconnect(); }
      finally { window.close(); vi.restoreAllMocks(); }
    },
  };
}

// 只推进到启动回执。成功的同一时刻就要能拦住第一击，不能多等一轮补装。
async function start(adapter: PlaywrightCdpAdapter, hit: ReturnType<typeof vi.fn>) {
  let reply: string | undefined;
  void Promise.resolve().then(() => adapter.startPick(hit)).then(
    () => { reply = 'ready'; }, error => { reply = String(error); },
  );
  await vi.advanceTimersByTimeAsync(0);
  const until = Date.now() + 30_000;
  while (reply === undefined && Date.now() < until && vi.getTimerCount()) await vi.advanceTimersToNextTimerAsync();
  expect(reply, '点选准备应在有限时间内成功或明确失败').toBeDefined();
  return reply!;
}

const refused = /超时|未就绪|未能|失败|无响应|目标|页面|监听|点选|timeout|timed out|target|frame|pick/i;

it('连接后仅首次 /json 无回执，同一连接能在旧请求仍挂起时再次点选，迟到的旧回执不抢走首击', async () => {
  const { adapter, button, business, connect, close } = fixture();
  const first = gate();
  const old = vi.fn(), current = vi.fn();
  let requests = 0, delivered = false;
  try {
    await connect();
    const discover = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const response = await discover(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'http://127.0.0.1:9222/json' && ++requests === 1) {
        await first.held;
        delivered = true;
      }
      return response;
    });
    const initial = await start(adapter, old);
    expect(requests).toBeGreaterThan(0);
    expect(initial).toMatch(refused);
    button.click();
    expect(business).toHaveBeenCalledOnce();
    expect(await start(adapter, current)).toBe('ready');
    expect(delivered).toBe(false);
    first.release();
    await vi.advanceTimersByTimeAsync(300);
    expect(delivered).toBe(true);
    expect(current).not.toHaveBeenCalled();
    button.click();
    expect(business).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(current.mock.calls).toMatchObject([[{ testId: 'queue' }, 'main']]);
    await adapter.cancelPick();
    button.click();
    expect(business).toHaveBeenCalledTimes(2);
    expect(old).not.toHaveBeenCalled();
    expect(chromium.connectOverCDP).toHaveBeenCalledOnce();
  } finally { first.release(); await close(); }
});

it.each(['正常', '延迟 1250ms', '一直挂起'])('同源子页确认回执%s，启动成功须能直接点选子页，否则明确失败并可重试', async delay => {
  const { adapter, window, button, business, connect, close } = fixture();
  const receipt = gate();
  const childBusiness = vi.fn();
  const hit = vi.fn();
  try {
    const page = await connect();
    const iframe: HTMLIFrameElement = window.document.createElement('iframe');
    window.document.body.append(iframe);
    const detail = iframe.contentDocument!;
    detail.title = '派单详情';
    detail.body.innerHTML = '<button data-testid="detail">接单</button>';
    const accept = detail.querySelector('button')!;
    accept.getBoundingClientRect = () => new window.DOMRect(20, 20, 120, 36);
    accept.addEventListener('click', childBusiness);
    const renderer = detail.defaultView!;
    vi.spyOn(renderer.Date, 'now').mockImplementation(() => Date.now());
    let delayed = delay !== '正常';
    const { parent: main, evaluate } = independentFrameRealm(window);
    const confirm = vi.fn(async (read: (element: HTMLIFrameElement) => unknown, arg?: unknown) => {
      const result = evaluate(iframe, read, arg);
      if (delayed) {
        if (delay === '延迟 1250ms') setTimeout(receipt.release, 1250);
        await receipt.held;
      }
      return result;
    });
    const child = {
      // 子页的 evaluate 和 evaluateHandle 应共享同一个上下文，换页后旧句柄失效。
      ...independentFrameRealm(() => iframe.contentDocument!.defaultView!).parent,
      name: () => iframe.name, url: () => detail.URL, page: () => page, isDetached: () => !iframe.isConnected,
      parentFrame: () => main,
      frameElement: async () => ({ evaluate: confirm, dispose: async () => {} }),
      locator: (selector: string) => ({
        evaluate: async (read: (element: Element) => unknown) => read(detail.querySelector(selector)!),
      }),
    };
    Object.assign(page, { mainFrame: () => main, frames: () => [main, child] });
    const initial = await start(adapter, hit);
    expect(confirm).toHaveBeenCalled();
    if (delay === '正常') expect(initial).toBe('ready');
    const retry = vi.fn();
    if (initial !== 'ready') {
      expect(initial).toMatch(refused);
      button.click();
      accept.click();
      expect(business).toHaveBeenCalledOnce();
      expect(childBusiness).toHaveBeenCalledOnce();
      delayed = false;
      receipt.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(await start(adapter, retry)).toBe('ready');
    }
    const normalClicks = initial === 'ready' ? 0 : 1;
    accept.click();
    expect(childBusiness, '已提示就绪，子页首击不能执行接单业务').toHaveBeenCalledTimes(normalClicks);
    await vi.advanceTimersByTimeAsync(1000);
    const children = adapter.listTargets().filter(target => target.type === 'webview');
    expect(children).toMatchObject([{ title: '派单详情' }]);
    expect((initial === 'ready' ? hit : retry).mock.calls).toMatchObject([[{ testId: 'detail' }, children[0].id]]);
    if (initial !== 'ready') expect(hit).not.toHaveBeenCalled();
    await adapter.cancelPick();
    button.click();
    accept.click();
    expect(business).toHaveBeenCalledTimes(normalClicks + 1);
    expect(childBusiness).toHaveBeenCalledTimes(normalClicks + 1);
  } finally { receipt.release(); await close(); }
});
