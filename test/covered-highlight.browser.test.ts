import type { BigIntStats } from 'node:fs';
import { lstat, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { KernelSession } from '../src/session/kernel-session';
import { SCRIPT_SCHEMA, type Script } from '../src/types/step';

const back = { testId: 'original', role: 'button', name: '确认' };
const front = { ...back, testId: 'guide' };
const unavailable = /(?:未能|无法|不能|没有|未).{0,12}(?:高亮|标注|标框|画框|绘框)|(?:高亮|标注|标框|绘框).{0,12}(?:未确认|未完成|不可用|无法确认|不可见|未命中|失败)|(?:目标|对象|元素).{0,8}(?:不可见|遮挡|遮住)|cannot highlight|target (?:occluded|covered)/i;
const stamp = '<div id="round" tabindex="-1" style="position:fixed;top:0;left:0;z-index:10;outline:0"></div>';

// 允许虚线、圆角和着色。框外须与现场一致，框内的文字仍须与底色形成对比。
function checkImage(png: Buffer, reference: PNG, left?: number) {
  const image = PNG.sync.read(png);
  expect([image.width, image.height]).toEqual([reference.width, reference.height]);
  if (left === undefined) {
    expect(image.data.equals(reference.data), '应完整保留现场原图，不能标错位置或同名按钮').toBe(true);
    return;
  }
  const fill = 4 * (image.width * 70 + left + 10);
  const stroke = (x: number, y: number) => {
    const i = (image.width * y + x) * 4;
    const rgb = image.data.subarray(i, i + 3);
    return image.data[i + 3] === 255 && rgb.some((v, c) => Math.abs(v - reference.data[i + c]) > 32) &&
      rgb.some((v, c) => Math.abs(v - image.data[fill + c]) > 32);
  };
  function edge(length: number, hit: (p: number, offset: number) => boolean) {
    let hits = 0;
    for (let p = 6; p < length - 6; p++) if ([-3, -2, -1, 0, 1, 2, 3].some(d => hit(p, d))) hits++;
    expect(hits).toBeGreaterThan((length - 12) / 3);
  }
  for (const x of [left, left + 139]) edge(48, (p, d) => stroke(x + d, 60 + p));
  for (const y of [60, 107]) edge(140, (p, d) => stroke(left + p, y + d));
  const light = (png: PNG, i: number) => png.data[i] + png.data[i + 1] + png.data[i + 2];
  let wrong = 0, ink = 0, readable = 0;
  for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
    const i = (image.width * y + x) * 4;
    if (x < left - 4 || x >= left + 144 || y < 56 || y >= 112) {
      if (image.data.readUInt32LE(i) !== reference.data.readUInt32LE(i)) wrong++;
    } else if (x >= left + 6 && x < left + 134 && y >= 66 && y < 102 && light(reference, i) < light(reference, fill) / 2) {
      ink++;
      if (image.data[i + 3] === 255 && light(image, i) < light(image, fill) * 0.75) readable++;
    }
  }
  expect(wrong).toBe(0);
  expect(readable).toBeGreaterThan(ink * 0.8);
}

// GENERIC_OBSERVATION_LIVE=1；INDEPENDENT_CHROME_EXE 可指定本机 Chrome。
describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('A18 前景面板与后台控件', () => {
  const adapter = new PlaywrightCdpAdapter();
  let profile: string;
  let identity: BigIntStats;
  let context: BrowserContext | undefined;
  let page: Page;
  let target: string;
  let kernel: KernelSession;
  let round = 0;

  async function referenceImage() {
    await page.locator('#round').evaluate((el, n) => {
      el.textContent = '第 ' + n + ' 轮';
      (el as HTMLElement).focus();
    }, ++round);
    return PNG.sync.read(await page.screenshot());
  }

  beforeAll(async () => {
    profile = await mkdtemp(join(tmpdir(), 'covered-highlight-'));
    identity = await lstat(profile, { bigint: true });
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.INDEPENDENT_CHROME_EXE, headless: true, args: ['--remote-debugging-port=0'],
      viewport: { width: 540, height: 240 }, deviceScaleFactor: 1,
    });
    page = context.pages()[0];
    const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    expect(port).toBeGreaterThan(0);
    await adapter.connect({ port });
    const pages = adapter.listTargets().filter(t => t.type === 'page');
    expect(pages).toHaveLength(1);
    target = pages[0].id;
    kernel = new KernelSession(adapter, () => undefined);
  }, 30_000);

  async function closeBrowser() {
    if (!identity) return;
    try { await context?.close(); }
    catch (cause) { throw new Error('未确认浏览器关闭，保留目录 ' + profile, { cause }); }
    const current = await lstat(profile, { bigint: true });
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino)
      throw new Error('临时目录已被替换，保留现场 ' + profile);
    if (context) await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    else await rmdir(profile); // 启动未返回实例，只回收空目录。
  }

  afterAll(async () => {
    try { kernel?.dispose(); }
    finally {
      try { await adapter.disconnect(); }
      finally { await closeBrowser(); }
    }
  }, 30_000);

  it('独立截图画框后才出现面板，拒绝返回与落盘，恢复后可在同一路径保存', async () => {
    await page.setContent(`<!doctype html><title>订单确认</title>${stamp}
      <button data-testid="original" style="position:fixed;left:40px;top:60px;width:140px;height:48px;border:0;background:#f7cf82">确认</button>
      <aside style="position:fixed;inset:0;background:#efe2ee;z-index:5">使用引导</aside>`);
    const savePath = join(profile, 'order-proof.png');
    await expect(lstat(savePath)).rejects.toMatchObject({ code: 'ENOENT' });
    const covered = await referenceImage();
    const markup = await page.evaluate(() => document.documentElement.outerHTML);
    const probe = await page.evaluateHandle(() => {
      const panel = document.querySelector('aside')!;
      const button = document.querySelector('button')!;
      const events: string[] = [];
      const controller = new AbortController();
      for (const type of ['pointerdown', 'click']) document.addEventListener(type, e => events.push(e.type),
        { capture: true, signal: controller.signal });
      panel.hidden = true;
      let frame: Element | undefined;
      // 只观察实际出现且与原按钮四边吻合的描边，不依赖工具的属性名。
      const observer = new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          if (!(node instanceof Element) || !node.isConnected) continue;
          const rect = node.getBoundingClientRect(), area = button.getBoundingClientRect();
          if (!(['left', 'right', 'top', 'bottom'] as const).every(k => Math.abs(rect[k] - area[k]) <= 4)) continue;
          const style = getComputedStyle(node);
          if (!parseFloat(style.borderTopWidth) && !parseFloat(style.outlineWidth)) continue;
          observer.disconnect();
          frame = node;
          panel.hidden = false;
          return;
        }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      return {
        read: () => ({ events, seen: !!frame, cleared: !frame?.isConnected, original: button.isConnected,
          hit: document.elementFromPoint(110, 84)?.tagName, focus: document.activeElement?.id }),
        restore() { panel.hidden = true; },
        stop() { observer.disconnect(); controller.abort(); },
      };
    });
    try {
      const capture = () => adapter.screenshot({ target, highlight: back, savePath });
      const initial = { events: [], seen: false, cleared: true, original: true, hit: 'BUTTON', focus: 'round' };
      expect(await probe.evaluate(p => p.read())).toEqual(initial);
      const reason = await capture().then(() => '', error => String(error));
      expect(await probe.evaluate(p => p.read())).toEqual({ ...initial, seen: true, hit: 'ASIDE' });
      expect.soft(reason).not.toMatch(/PNG|编码|解码|超时|断开|timeout|disconnected|protocol error/i);
      const changed = /(?:高亮|标注|区域|目标|对象).{0,12}(?:失效|变化|改变|未能确认)/;
      expect.soft(unavailable.test(reason) || changed.test(reason), reason || '截图请求未拒绝').toBe(true);
      await expect(lstat(savePath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await page.evaluate(() => document.documentElement.outerHTML)).toBe(markup);
      checkImage(await page.screenshot(), covered);
      await probe.evaluate(p => p.restore());
      const restored = await referenceImage();
      checkImage(await capture(), restored, 40);
      checkImage(await readFile(savePath), restored, 40);
      checkImage(await page.screenshot(), restored);
      expect(await probe.evaluate(p => p.read())).toEqual({ ...initial, seen: true });
    } finally {
      try { await probe.evaluate(p => p.stop()); }
      finally { await probe.dispose(); }
    }
  }, 30_000);

  it('正文断言失败时保留本轮现场，只在原文可见时提供标框坐标', async () => {
    await page.setContent(`<!doctype html><title>订单状态</title>${stamp}
      <output style="position:fixed;left:40px;top:60px;width:140px;height:48px;background:#f7cf82">待审核</output>
      <aside hidden style="position:fixed;inset:0;background:#efe2ee;z-index:5">使用引导</aside>`);
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '订单' }, steps: [
      { id: 'receipt', type: 'assert', target, source: 'agent',
        expect: { kind: 'textContains', locator: { css: 'output' }, value: '已通过' } },
    ] };
    for (const covered of [false, true, false]) {
      await page.locator('aside').evaluate((el, on) => { (el as HTMLElement).hidden = !on; }, covered);
      expect(await page.evaluate(() => document.elementFromPoint(110, 84)?.tagName)).toBe(covered ? 'ASIDE' : 'OUTPUT');
      const reference = await referenceImage();
      const result = await kernel.playback(script);
      expect(result).toMatchObject({ ok: false, failedStepId: 'receipt' });
      expect(result.error).toMatch(/断言.*(?:失败|未通过)|textContains|未包含|不匹配|assertion failed/i);
      const failure = kernel.state.run?.failure;
      expect(failure).toMatchObject({ stepId: 'receipt', target });
      expect(failure?.pngBase64).toBeTruthy();
      // 失败现场的标框由坐标单独提供，PNG 本身应始终是原图。
      checkImage(Buffer.from(failure!.pngBase64!, 'base64'), reference);
      if (covered) expect(failure?.rect).toBeUndefined();
      else expect(failure?.rect).toMatchObject({ x: 40, y: 60, width: 140, height: 48, visible: true, inViewport: true });
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('round');
      expect(PNG.sync.read(await page.screenshot()).data.equals(reference.data)).toBe(true);
    }
  }, 30_000);

  describe.each(['普通页面', '开放组件'])('%s', layout => {
    it.each(['独立截图', '运行配图', '点击预拍', '存在性检查'])('%s 只标注实际露出的对象，不派发动作', async entry => {
      await page.setContent('<!doctype html><title>订单确认</title><main></main>' + stamp);
      const probe = await page.evaluateHandle(shadow => {
        const host = document.querySelector('main')!;
        const root = shadow ? host.attachShadow({ mode: 'open' }) : document;
        const mount = root === document ? host : root as ShadowRoot;
        mount.innerHTML = `<style>
          button {position:fixed;left:40px;top:60px;width:140px;height:48px;padding:0;border:0;background:#f7cf82}
          span {position:absolute;inset:0;display:grid;place-content:center}
          aside {position:fixed;inset:${shadow ? '40px 70px 110px 20px' : '0'};z-index:5;background:#efe2ee}
          aside button {left:300px;background:#cee9bc}
        </style>
        <button data-testid="original" aria-label="确认"><span><b>✓ 确认</b></span></button>
        <aside hidden><button data-testid="guide" aria-label="确认">确认</button></aside>`;
        const panel = mount.querySelector('aside')!;
        const button = mount.querySelector('button')!;
        const guide = panel.querySelector('button')!;
        const mark = document.querySelector('#round')!;
        const events: string[] = [];
        for (const type of ['pointerdown', 'click']) document.addEventListener(type, e => events.push(e.type), true);
        return {
          show(value: boolean) { panel.hidden = !value; },
          read() {
            const hit = root.elementFromPoint(110, 84);
            return { events, connected: button.isConnected && guide.isConnected, focused: document.activeElement === mark,
              panel: hit === panel, child: hit !== button && button.contains(hit),
              markup: document.documentElement.outerHTML + (host.shadowRoot?.innerHTML ?? '') };
          },
        };
      }, layout === '开放组件');
      try {
        for (const stage of ['原位', '遮挡', '前景', '恢复']) {
          const covered = stage === '遮挡' || stage === '前景';
          await probe.evaluate((p, show) => p.show(show), covered);
          const reference = await referenceImage();
          const before = await probe.evaluate(p => p.read());
          expect(before).toMatchObject({ events: [], connected: true, focused: true, panel: covered, child: !covered });
          const highlight = stage === '前景' ? front : back;
          const left = stage === '遮挡' ? undefined : stage === '前景' ? 300 : 40;
          if (entry === '存在性检查') {
            const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '订单' }, steps: [
              { id: 'check', type: 'assert', target, source: 'agent', expect: { kind: 'exists', locator: highlight } },
            ] };
            expect(await kernel.playback(script)).toMatchObject({ ok: true });
            expect(kernel.state.run?.steps.check).toBe('pass');
            const shot = kernel.state.script?.shots?.check;
            if (left === undefined) expect(shot).toBeUndefined();
            else {
              expect(shot).toBeTruthy();
              checkImage(Buffer.from(shot!.replace(/^data:image\/png;base64,/, ''), 'base64'), reference, left);
            }
          } else if (entry === '独立截图') {
            checkImage(await adapter.screenshot({ target, highlight }), reference, left);
          } else {
            const photo = entry === '点击预拍' ? adapter.captureClickScene(highlight, target)
              : adapter.captureRunScene({ target, highlight }, 'required');
            if (left === undefined) {
              const reason = await photo.then(() => '', error => String(error));
              expect(reason).not.toMatch(/PNG|编码|解码|超时|断开|timeout|disconnected|protocol error/i);
              expect(reason).toMatch(unavailable);
            } else checkImage(await photo, reference, left);
          }
          expect(await probe.evaluate(p => p.read())).toEqual(before);
          expect(PNG.sync.read(await page.screenshot()).data.equals(reference.data), '现场残留临时高亮').toBe(true);
        }
      } finally { await probe.dispose(); }
    }, 30_000);
  });
});
