import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { launchContractBrowser } from './helpers/independent-ui-browser';
import { browserExport, browserImport } from './helpers/independent-ui-contract';

const electron = process.env.ATG_RENDERED_TEXT_ELECTRON ?? process.env.INDEPENDENT_ORDER_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const png = (colour: string) => readFileSync(new URL(`./fixtures/independent-png/${colour}-2x1-stored.png`, import.meta.url));
const url = (bytes: Buffer) => 'data:image/png;base64,' + bytes.toString('base64');
const red = url(png('red')), blue = url(png('blue'));
// 保留真实 PNG 签名及完整 IHDR，截掉所有像素数据。
const damaged = url(png('red').subarray(0, 33));
const damage = /损坏|破损|无效|解码失败|无法.*(?:解码|读取|显示|加载)|(?:读取|加载|显示)失败/;
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const draft: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: '订单' },
  steps: [click('first'), click('middle'), click('last')], shots: { first: red, middle: damaged, last: blue },
};

describe.runIf(!!electron || process.env.GENERIC_OBSERVATION_LIVE === '1')('UC-07/08 在线工作台的文件配图', () => {
  const session = useOrderSession(electron ? { executablePath: electron, fixture } : undefined);

  it('切到损坏配图时说明原因并清图，切回及同 ID 换稿后保留正确配图，全程不执行', async () => {
    await session.page.setContent(`<title>订单</title><button id="first">查看</button><button id="middle">审批</button>
      <button id="last">确认</button><output>待处理</output>
      <script>document.onclick = e => document.querySelector('output').append(e.target.id || '点击')</script>`);
    const browser = await launchContractBrowser();
    onTestFinished(() => browser.close());
    const ui = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    ui.setDefaultTimeout(5000);
    const errors: string[] = [], methods: string[] = [];
    ui.on('pageerror', e => errors.push(e.message));
    const kernel = ui.waitForEvent('websocket', ws => new URL(ws.url()).pathname === '/kernel-ws')
      .then(ws => ws.on('framesent', frame => methods.push(JSON.parse(frame.payload.toString()).method)));
    await ui.goto(session.workbenchUrl);
    await kernel;
    await ui.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
    expect(await ui.evaluate(async src => {
      const image = new Image();
      image.src = src;
      return image.decode().then(() => 'decoded', e => e.name);
    }, damaged)).toBe('EncodingError');
    const stage = ui.locator('[data-stage]');
    const caption = ui.locator('.ui-shell-stage-wrap');
    const visibleCaption = (pattern: RegExp) => caption.getByText(pattern).evaluateAll(nodes => nodes.some(el => {
      const r = el.getBoundingClientRect();
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        && Math.min(innerWidth, r.right) > Math.max(0, r.left) && Math.min(innerHeight, r.bottom) > Math.max(0, r.top);
    }));
    const card = (id: string) => ui.locator(`[data-cfg-node="${id}"]`);
    const select = async (id: string) => {
      await card(id).click();
      expect(await card(id).getAttribute('data-cfg-selected')).toBe('true');
    };
    async function shown(id: string, source: string) {
      const image = ui.locator(`[data-stage][data-preview-step="${id}"] img:visible`);
      expect(await image.evaluate(async (el: HTMLImageElement) => {
        await el.decode();
        return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && el.currentSrc;
      })).toBe(source);
      expect(await stage.locator('img').count()).toBe(1);
      expect(await card(id).getAttribute('data-cfg-shot')).toBe('has');
      expect(await visibleCaption(/导入|文件|随稿/)).toBe(true);
      expect(await caption.innerText()).not.toMatch(damage);
      return image;
    }
    async function unchanged(script: Script) {
      const exported = await browserExport(ui);
      expect(exported.steps).toStrictEqual(script.steps);
      expect(exported.shots).toStrictEqual(script.shots);
    }
    methods.length = 0;
    await browserImport(ui, draft);
    await select('first');
    await shown('first', red);
    async function inspectDamage() {
      await select('middle');
      // 浏览器异步解码，等到提示、清图和流程图标记同时更新。等待期间只读，不重复选步。
      await vi.waitFor(async () => {
        const visibleReason = await visibleCaption(damage);
        const remaining = await stage.locator('img, [data-highlight]').count();
        const marker = await card('middle').getAttribute('data-cfg-shot');
        expect({ visibleReason, remaining, marker }, await caption.innerText())
          .toEqual({ visibleReason: true, remaining: 0, marker: 'none' });
      }, { timeout: 3000 });
    }
    await inspectDamage();
    await unchanged(draft);
    await select('first');
    await shown('first', red);
    expect(await card('middle').getAttribute('data-cfg-shot')).toBe('none');
    await inspectDamage();
    await select('last');
    const old = await (await shown('last', blue)).elementHandle();

    // 同名文件复用步骤 ID。等旧稿独有的节点消失，再补发旧图的迟到错误。
    const replacement = { ...draft, steps: [click('last'), click('first')], shots: { last: red, first: damaged } };
    await browserImport(ui, replacement);
    await card('middle').waitFor({ state: 'detached' });
    await select('last');
    await shown('last', red);
    expect(await old.evaluate(el => el.closest('[data-stage]')?.isConnected ?? false)).toBe(false);
    await old.dispatchEvent('error');
    await shown('last', red);
    await unchanged(replacement);
    await shown('last', red);
    const live = ['playback', 'screenshot', 'captureStepShot', 'locateVisual', 'locateHighlight'];
    expect(methods.filter(method => live.includes(method))).toEqual([]);
    expect(await session.page.locator('output').innerText()).toBe('待处理');
    expect(errors).toEqual([]);
  }, 30_000);
});
