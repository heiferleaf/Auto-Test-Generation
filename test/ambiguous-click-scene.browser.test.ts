import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { KernelSession } from '../src/session/kernel-session';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { SCRIPT_SCHEMA, type Locator, type Script } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const browser = process.env.INDEPENDENT_BROWSER_LIVE === '1';
const electron = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
const ambiguous = new RegExp([
  /\bLOCATOR_AMBIGUOUS\b/,
  /(?:定位(?:器|信息|结果)?|匹配(?:项|结果)?|目标|对象|控件|元素|按钮|区域|候选(?:项)?)(?:存在|发生|有|仍|已)?(?:歧义|不(?:再)?唯一|重名)/,
  /(?:多|[2两二])\s*(?:个|项|处|条)\s*(?:可见|可操作|不同|同名|匹配的?|符合条件的)*(?:候选|目标|对象|控件|元素|按钮|区域|匹配)/,
  /(?:ambiguous|multiple|more than one|2)[\s_-]+(?:locator|target|match|candidate|element|button|region)/,
  /(?:locator|target|match|region) (?:is )?(?:not unique|ambiguous)|resolved to (?:[2-9]|\d{2,}) elements/,
].map(pattern => pattern.source).join('|'), 'i');
const locators: [string, Locator][] = [
  ['角色和名称', { role: 'button', name: '确认订单', textExact: true }],
  ['测试标识', { testId: 'approve' }],
  ['仅名称', { name: '确认订单', textExact: true }],
  ['精确文字', { text: '确认订单', textExact: true }],
  ['CSS', { css: 'form > button' }],
  ['XPath', { xpath: '//form/button' }],
];
const titles = { 主页面: 'Order desk', 同源子页: 'Order frame', 独立内嵌页: 'Scoped guest ledger' };
type Surface = keyof typeof titles;

function decode(raw: string) {
  return PNG.sync.read(Buffer.from(raw.replace(/^data:image\/png;base64,/, ''), 'base64'));
}

function samePixels(image: PNG, reference: PNG) {
  return image.width === reference.width && image.height === reference.height && image.data.equals(reference.data);
}

function prepare(stamp: number) {
  const html = `
    <style>
      main {height:140px}
      main button {position:fixed;top:40px;width:140px;height:42px;padding:0;margin:0;
        border:0;border-radius:0;color:black;background:#f9da94}
      #A {left:30px} #B {left:220px} #next {left:410px}
      main i {position:fixed;left:4px;top:4px;width:16px;height:16px;background:rgb(42, ${stamp}, 75)}
      output {position:fixed;left:30px;top:100px}
    </style>
    <i></i><form><button id="A" data-testid="approve">确认订单</button>
    <button id="B" data-testid="approve">确认订单</button></form>
    <button id="next">归档</button><output>待处理</output>`;
  return `(() => {
    window.stopWatching?.();
    const main = document.querySelector('main');
    main.innerHTML = ${JSON.stringify(html)};
    const output = main.querySelector('output');
    const events = [], controller = new AbortController();
    function record(event) {
      const button = event.submitter ?? event.target;
      events.push([event.type, button.id, event.isTrusted]);
      if (event.type === 'submit') { event.preventDefault(); output.value += '/提交' + button.id; }
      if (event.type === 'click' && button.id === 'next') output.value += '/归档';
    }
    const buttons = [...main.querySelectorAll('button')];
    window.moves = [];
    document.addEventListener('pointermove', event => {
      if (buttons.includes(event.target)) window.moves.push(event.target.id);
    }, { capture:true, signal:controller.signal });
    for (const type of ['pointerdown', 'mousedown', 'click', 'submit']) {
      document.addEventListener(type, record, { capture:true, signal:controller.signal });
      for (const button of buttons) button.addEventListener(type, event => {
        if (!button.isConnected) record(event);
      }, { signal:controller.signal });
    }
    window.stopWatching = () => controller.abort();
    window.readLedger = () => ({
      events, result: output.value,
      active: buttons.filter(button => {
        const {x, y, width, height} = button.getBoundingClientRect();
        return button.isConnected && !button.disabled && document.elementFromPoint(x + width/2, y + height/2) === button;
      }).map(button => button.id)
    });
  })()`;
}

const pending = { events: [], result: '待处理', active: ['A', 'B', 'next'] };
const unique = { ...pending, active: ['B', 'next'] };
const completed = { ...unique, result: '待处理/提交B/归档', events: [
  ...['pointerdown', 'mousedown', 'click', 'submit'].map(type => [type, 'B', true]),
  ...['pointerdown', 'mousedown', 'click'].map(type => [type, 'next', true]),
] };

function scenarios(guest: boolean) {
  const session = useOrderSession(guest ? { executablePath: electron!, fixture } : undefined);
  // 外层持有应用，内层仅在应用和工作台均已连接时接入，先释放自己的连接。
  describe('共享会话', () => connectedScenarios(session, guest));
}

function connectedScenarios(session: ReturnType<typeof useOrderSession>, guest: boolean) {
  const surfaces: Surface[] = guest ? ['主页面', '独立内嵌页'] : ['主页面', '同源子页'];
  const adapter = new PlaywrightCdpAdapter();
  let kernel: KernelSession;
  let stamp = 20;

  function inspect(surface: Surface, code: string) {
    if (surface === '主页面') return session.page.evaluate(code);
    if (surface === '同源子页') return session.page.frame({ name: 'ledger' })!.evaluate(code);
    return session.page.locator('webview').evaluate((el, source) =>
      (el as HTMLElement & { executeJavaScript(code: string): Promise<unknown> }).executeJavaScript(source), code);
  }

  beforeAll(async () => {
    const { page } = session;
    if (guest) await page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    else await page.setContent(`<!doctype html><title>Order desk</title><main></main>
      <iframe name="ledger" style="position:absolute;left:10px;top:170px;width:600px;height:160px;border:0"
        srcdoc="<!doctype html><title>Order frame</title><main></main>"></iframe>`);
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket,
    });
    try {
      const { connectedPort } = await rpc.call<{ connectedPort: number }>('session.state');
      expect(connectedPort).toBeGreaterThan(0);
      await adapter.connect({ port: connectedPort });
    } finally { rpc.close(); }
    kernel = new KernelSession(adapter, () => undefined);
  }, 30_000);

  afterAll(async () => {
    try { kernel?.dispose(); }
    finally { await adapter.disconnect(); }
  }, 30_000);

  describe.each(guest ? surfaces.slice(1) : surfaces)('%s', surface => {
    const other = surfaces.find(s => s !== surface)!;
    const read = (where: Surface = surface) => inspect(where, 'window.readLedger()');
    const withdraw = () => inspect(surface, 'document.querySelector("#A").remove()');
    async function mount(locator: Locator) {
      const targets = (await adapter.refreshTargets()).filter(t => t.title === titles[surface] &&
        t.type === (surface === '主页面' ? 'page' : 'webview'));
      expect(targets).toHaveLength(1);
      const target = targets[0].id;
      await session.page.mouse.move(2, 2);
      await inspect(other, prepare(10));
      await inspect(surface, prepare(++stamp));
      expect(await read(other)).toEqual(pending);
      expect(await read()).toEqual(pending);
      const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '订单' }, steps: [
        { id: 'approve', source: 'agent', type: 'click', target, locator },
        { id: 'archive', source: 'agent', type: 'click', target, locator: { css: '#next' } },
      ] };
      return { target, script };
    }

    for (const shrink of [false, true]) {
      it.each(locators)('%s，' + (shrink ? '预拍返回时只剩 B' : '始终有 A 和 B'), async (_, locator) => {
        const { script, target } = await mount(locator);
        // 先拍好这次预期的无框原图，防止运行残留框也出现在参照中。
        const mark = (value: number) => inspect(surface,
          'document.querySelector("main i").style.background = "rgb(42, ' + value + ', 75)"');
        await mark(stamp + 100);
        if (shrink) await inspect(surface, 'document.querySelector("#A").hidden = true');
        const reference = PNG.sync.read(await adapter.screenshot({ target }));
        if (shrink) await inspect(surface, 'document.querySelector("#A").hidden = false');
        await mark(stamp);
        expect(await read()).toEqual(pending);
        const initial = PNG.sync.read(await adapter.screenshot({ target }));
        // 只在首个真实预拍完成后撤去 A，保留原返回值或原错误。
        const capture = adapter.captureClickScene.bind(adapter);
        const camera = vi.spyOn(adapter, 'captureClickScene').mockImplementationOnce(async (...args) => {
          try { return await capture(...args); }
          finally {
            if (shrink) await withdraw();
            await mark(stamp + 100);
          }
        });
        try {
          const result = await kernel.playback(script);
          expect.soft(camera.mock.calls[0]?.[1]).toBe(target);
          expect.soft(await read()).toEqual(shrink ? unique : pending);
          expect.soft(await read(other)).toEqual(pending);
          for (const where of surfaces) expect.soft(await inspect(where, 'window.moves')).toEqual([]);
          expect(result).toMatchObject({ ok: false, failedStepId: 'approve', error: expect.stringMatching(ambiguous) });
          const run = kernel.state.run;
          expect(run?.status).toBe('failed');
          expect(run?.error).toMatch(ambiguous);
          expect(run?.steps).toEqual({ approve: 'fail' });
          const failure = run?.failure;
          expect(failure).toMatchObject({ stepId: 'approve', target });
          expect.soft(failure?.rect).toBeUndefined();
          expect(failure?.pngBase64).toBeTruthy();
          const image = decode(failure!.pngBase64!);
          const offset = (8 * image.width + 8) * 4;
          expect([...image.data.subarray(offset, offset + 4)]).toEqual([42, stamp + 100, 75, 255]);
          expect(samePixels(image, reference), '失败现场须为当次失败时的无框原图').toBe(true);
          const shots = kernel.state.script?.shots;
          expect(shots?.archive).toBeUndefined();
          if (shots?.approve !== undefined) {
            const shot = decode(shots.approve);
            expect(samePixels(shot, initial) || samePixels(shot, reference),
              '可选步骤图允许保留本轮预拍或失败画面，均不得框选 A 或 B').toBe(true);
          }
        } finally { camera.mockRestore(); }
        if (!shrink) await withdraw();
        expect(await read()).toEqual(unique);
        expect(await kernel.playback(script)).toMatchObject({ ok: true });
        expect(kernel.state.run?.failure).toBeUndefined();
        expect(await read()).toEqual(completed);
        expect(await read(other)).toEqual(pending);
      }, 30_000);
    }

    it('两个匹配均存在且可见，但不能任取一个作为正文区域', async () => {
      const locator = locators[0][1];
      const { target, script } = await mount(locator);
      const result = await kernel.playback({ ...script, steps: [
        { id: 'present', type: 'assert', source: 'agent', target, expect: { kind: 'exists', locator } },
        { id: 'shown', type: 'assert', source: 'agent', target, expect: { kind: 'visible', locator } },
      ] });
      expect(result).toMatchObject({ ok: true });
      expect(kernel.state.run?.steps).toEqual({ present: 'pass', shown: 'pass' });
      await expect(adapter.readText({ targetId: target, locator })).rejects.toThrow(ambiguous);
      expect(await read()).toEqual(pending);
      expect(await read(other)).toEqual(pending);
    }, 30_000);

    it('只有相机报错时，唯一按钮仍提交一次，缺图不能冒充定位歧义', async () => {
      const { script } = await mount(locators[0][1]);
      await withdraw();
      expect(await read()).toEqual(unique);
      // 错误消息也包含“多个”，但没有任何对象查询报告歧义。
      const camera = vi.spyOn(adapter, 'captureClickScene').mockRejectedValueOnce(new Error('多个图片图层合成失败'));
      try {
        const result = await kernel.playback(script);
        expect(camera.mock.calls[0]?.[0]).toEqual(script.steps[0].locator);
        expect(result).toMatchObject({ ok: true });
        expect(kernel.state.run?.failure).toBeUndefined();
        expect(kernel.state.script?.shots?.approve).toBeUndefined();
        expect(await read()).toEqual(completed);
        expect(await read(other)).toEqual(pending);
      } finally { camera.mockRestore(); }
    }, 30_000);

    it('预拍找不到按钮，返回时才出现唯一 B，可以继续定位并点击', async () => {
      const { script } = await mount(locators[0][1]);
      await withdraw();
      await inspect(surface, 'window.lateButton = document.querySelector("#B"); window.lateButton.remove()');
      const missing = { ...pending, active: ['next'] };
      expect(await read()).toEqual(missing);
      const capture = adapter.captureClickScene.bind(adapter);
      let beforeArrival: unknown;
      const camera = vi.spyOn(adapter, 'captureClickScene').mockImplementationOnce(async (...args) => {
        try { return await capture(...args); }
        finally {
          beforeArrival = await read();
          await inspect(surface, 'document.querySelector("form").append(window.lateButton); delete window.lateButton');
        }
      });
      try {
        const result = await kernel.playback(script);
        expect(beforeArrival).toEqual(missing);
        expect(result).toMatchObject({ ok: true });
        expect(await read()).toEqual(completed);
        expect(await read(other)).toEqual(pending);
      } finally { camera.mockRestore(); }
    }, 30_000);
  });
}

describe.runIf(browser)('A18/A32 浏览器多候选点击', () => scenarios(false));
describe.runIf(!!electron)('A18/A32 离屏 Electron 多候选点击', () => scenarios(true));
