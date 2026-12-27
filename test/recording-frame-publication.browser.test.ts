import { chromium } from 'playwright';
import { expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import * as discovery from '../src/cdp/targets';
import { launchContractBrowser } from './helpers/independent-ui-browser';

function gate() {
  let release!: () => void;
  const reached = new Promise<void>(resolve => { release = resolve; });
  return { release, reached };
}

const home = 'http://orders.test/home';
const detail = 'http://orders.test/detail';
const order = `<button data-testid="pay">确认付款</button>
  <script>
    if (top === window) { top.receipts = []; top.count = 0 }
    const owner = top === window ? 'main' : name === 'other' ? 'other' : ++top.count === 1 ? 'A' : 'B'
    document.querySelector('button').onclick = () => top.receipts.push(owner)
  </script>`;

it.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1').each(['A 已枚举，B 已发布', '兄弟页已发布，B 已枚举'])(
  '录制与刷新交错时，旧编号不能支付新订单且新稿仍可回放（%s）', async orderOfReplies => {
    const browser = await launchContractBrowser();
    const adapter = new PlaywrightCdpAdapter();
    const began = gate(), read = gate(), observed = gate(), publish = gate();
    let refreshing: ReturnType<typeof adapter.refreshTargets> | undefined;
    onTestFinished(async () => {
      read.release();
      publish.release();
      try { await refreshing; }
      finally {
        try { await adapter.disconnect(); }
        finally { vi.restoreAllMocks(); await browser.close(); }
      }
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    await page.route('http://orders.test/**', route => {
      const path = new URL(route.request().url()).pathname;
      const title = path === '/home' ? '主页' : path === '/other' ? '另一订单' : '订单详情';
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<title>' + title + '</title>' + order +
          (path === '/home' ? '<iframe name="detail" src="/detail"></iframe>' : ''),
      });
    });
    await page.goto(home);
    const frame = page.frame({ name: 'detail' })!;
    const receipts = () => page.evaluate('window.receipts');
    // Browser and renderer are real. The adapter shares this test's existing
    // transport so no debugging port or external application is needed.
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
    await adapter.connect({ port: 9423 });
    const original = adapter.listTargets().find(t => t.title === '订单详情')!.id;
    expect(original).toMatch(/\S/);
    const live: Awaited<ReturnType<typeof adapter.stopRecording>> = [];
    await adapter.startRecording(event => live.push(structuredClone(event)));
    const pay = () => frame.getByRole('button', { name: '确认付款' }).click();
    await pay();
    await vi.waitFor(() => expect(live).toMatchObject([{ type: 'click', target: original }]), { timeout: 3000 });

    // Delay only the publication of this one list. Each document observation,
    // recording event and renderer acknowledgement still comes from Chromium.
    const enumerate = discovery.enumerateTargets;
    let observedId: string | undefined;
    vi.spyOn(discovery, 'enumerateTargets').mockImplementationOnce(async (...args) => {
      began.release();
      await read.reached;
      const result = await enumerate(...args);
      observedId = result.find(entry => entry.frame === frame)?.info.id;
      observed.release();
      await publish.reached;
      return result;
    });
    refreshing = adapter.refreshTargets();
    await began.reached;
    const oldList = orderOfReplies === 'A 已枚举，B 已发布';
    if (oldList) {
      read.release();
      await observed.reached;
      expect(observedId).toBe(original);
    } else {
      await page.evaluate(() => {
        const other = document.createElement('iframe');
        other.name = 'other';
        other.src = '/other';
        document.body.append(other);
      });
      await page.frameLocator('[name="other"]').getByRole('button').click();
      await vi.waitFor(() => expect(live).toHaveLength(2), { timeout: 3000 });
      expect(adapter.listTargets().map(t => t.id)).toEqual(expect.arrayContaining([original, live[1].target]));
    }
    await frame.goto(detail);
    expect(page.frame({ name: 'detail' })).toBe(frame);
    expect(frame.url()).toBe(detail);
    expect(await frame.title()).toBe('订单详情');
    if (oldList) {
      await pay();
      await vi.waitFor(() => expect(live).toHaveLength(2), { timeout: 3000 });
      expect(adapter.listTargets().filter(t => t.title === '订单详情').map(t => t.id)).toEqual([live[1].target]);
    } else {
      read.release();
      await observed.reached;
      expect(observedId).toMatch(/\S/);
      expect(observedId).not.toBe(original);
      expect(adapter.listTargets().filter(t => t.title === '订单详情').map(t => t.id)).toEqual([original]);
    }
    publish.release();
    const published = await refreshing;
    const expected = oldList ? ['A', 'B'] : ['A', 'other'];
    expect(await receipts()).toEqual(expected);
    const replay = async (index: number) => {
      adapter.selectTarget(live[index].target!);
      await adapter.click(live[index].locator!);
    };
    for (const list of [published, adapter.listTargets()]) {
      const ids = list.filter(t => t.title === '订单详情').map(t => t.id);
      expect.soft(ids).not.toContain(original);
      if (oldList) expect.soft(ids).toEqual([live[1].target]);
    }
    const oldResult = await replay(0).then(() => 'accepted', error => String(error));
    expect.soft(oldResult).toMatch(/CDP_TARGET_(?:UNAVAILABLE|NOT_FOUND)\b/);
    expect(await receipts()).toEqual(expected);
    if (!oldList) {
      await pay();
      expected.push('B');
      await vi.waitFor(() => expect(live).toHaveLength(3), { timeout: 3000 });
    }
    const stopped = await adapter.stopRecording();
    expect(stopped).toMatchObject(live);
    const current = live.at(-1)!.target!;
    expect(current).toMatch(/\S/);
    expect(current).not.toBe(original);
    expect.soft((await adapter.refreshTargets()).filter(t => t.title === '订单详情').map(t => t.id)).toEqual([current]);
    await replay(live.length - 1);
    expect(await receipts()).toEqual([...expected, 'B']);
  }, 25_000);
