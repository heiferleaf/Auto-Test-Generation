import { build } from 'esbuild';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { browserEvidence, browserLive, launchContractBrowser } from './helpers/independent-ui-browser';
import { candidateRoot } from './helpers/independent-ui-contract';

let browser: Browser, paint: (locator: any) => string;
beforeAll(async () => {
  if (!browserLive) return;
  browser = await launchContractBrowser();
  const compiled = (await build({ entryPoints: [join(candidateRoot, 'src/recorder/inject.ts')], bundle: true, platform: 'node', format: 'cjs', write: false })).outputFiles[0].text;
  const module = { exports: {} as any }; new Function('module', 'exports', compiled)(module, module.exports); paint = module.exports.highlightPaintSource;
});
afterAll(async () => { await browser?.close(); });

const firstTarget = '<div id="first" style="position:absolute;left:140px;top:80px;width:96px;height:40px">上次目标</div>';
const firstRegion = { x: 130, y: 70, width: 116, height: 60 };

// A page can use the same name and attributes as the tool. Keep the original node
// across evaluations so replacing it with an identical copy cannot pass this check.
async function insertPageMarker(page: Page, attributes: string, placement: 'before' | 'after' | 'around' = 'before') {
  return page.evaluateHandle(({ attrs, placement }) => {
    const frame = document.querySelector('#__atgHl');
    const parent = frame?.parentElement ?? document.body;
    const markers: Element[] = [];
    const makeMarker = (left: number, content: string) => {
      const template = document.createElement('template');
      template.innerHTML = `<div ${attrs} style="position:absolute;left:${left}px;top:148px;width:100px;height:32px">${content}</div>`;
      return template.content.firstElementChild!;
    };
    if (placement !== 'after') {
      const node = makeMarker(8, '页面内容');
      parent.insertBefore(node, frame ?? parent.firstChild);
      markers.push(node);
    }
    if (placement !== 'before') {
      if (!frame) throw new Error('Expected an existing tool frame');
      const node = makeMarker(192, '页面尾部');
      frame.after(node);
      markers.push(node);
    }
    const originals = markers.map(node => ({ node, markup: node.outerHTML, rect: node.getBoundingClientRect() }));
    let touched = false;
    const observer = new MutationObserver(records => {
      if (records.some(record => record.target !== parent || markers.some(node => Array.from(record.removedNodes).includes(node)))) touched = true;
    });
    observer.observe(parent, { childList: true });
    for (const node of markers) observer.observe(node, { attributes: true, childList: true, characterData: true, subtree: true });
    return () => ({
      preserved: !touched && originals.every(({ node, markup, rect }) => {
        const now = node.getBoundingClientRect();
        return node.isConnected && node.parentElement === parent && node.outerHTML === markup &&
          now.x === rect.x && now.y === rect.y && now.width === rect.width && now.height === rect.height;
      }),
      remaining: Array.from(document.querySelectorAll('#__atgHl, [data-atg-highlight]')).filter(node => !markers.includes(node)).length,
    });
  }, { attrs: attributes, placement });
}

(browserLive ? describe : describe.skip)('independent native highlight uniqueness and non-visible surfaces', () => {
  it.each([
    { label: 'duplicate-XPath', locator: { xpath: '//button' }, html: '<button>一</button><button>二</button>' },
    { label: 'duplicate-role-name', locator: { role: 'button', name: '重复提交' }, html: '<button>重复提交</button><button>重复提交</button>' },
    { label: 'duplicate-CSS', locator: { css: '.duplicate' }, html: '<button class="duplicate">一</button><button class="duplicate">二</button>' },
    { label: 'hidden', locator: { css: '#hidden' }, html: '<button id="hidden" style="display:none">隐藏</button>' },
    { label: 'zero-size', locator: { css: '#zero' }, html: '<div id="zero" style="width:0;height:0"></div>' },
    { label: 'offscreen', locator: { css: '#offscreen' }, html: '<button id="offscreen" style="position:absolute;left:5000px;top:10px">屏外</button>' },
    { label: 'missing', locator: { css: '#absent' }, html: '<button>其他</button>' },
    { label: 'missing-after', locator: { css: '#absent' }, html: '<button>其他</button>', placement: 'after' as const },
    { label: 'missing-around', locator: { css: '#absent' }, html: '<button>其他</button>', placement: 'around' as const },
  ])('clears old markup and refuses to fabricate a region: $label', async item => {
    const context = await browser.newContext({ viewport: { width: 320, height: 200 } });
    try {
      const page = await context.newPage();
      await page.setContent(item.html + firstTarget);
      const before = await page.screenshot({ clip: firstRegion });
      const first = await page.evaluate(paint({ css: '#first' }));
      expect(first).toMatchObject({ ok: true, via: expect.stringMatching(/\S/) });
      const old = await page.locator('#__atgHl').elementHandle({ timeout: 2_000 });
      expect(await old.boundingBox()).toEqual(await page.locator('#first').boundingBox());
      expect((await page.screenshot({ clip: firstRegion })).equals(before)).toBe(false);
      const marker = await insertPageMarker(page, 'id="__atgHl" data-atg-highlight="true"', item.placement);
      const order = await old.evaluate(node => Array.from(document.querySelectorAll('#__atgHl')).map(el => el === node ? 'frame' : el.textContent));
      expect(order).toEqual(item.placement === 'after' ? ['frame', '页面尾部'] :
        item.placement === 'around' ? ['页面内容', 'frame', '页面尾部'] : ['页面内容', 'frame']);
      let result: unknown, error: string | undefined;
      try { result = await page.evaluate(paint(item.locator)); } catch (cause) { error = String(cause); }
      const { preserved, remaining } = await marker.evaluate(inspect => inspect());
      const oldConnected = await old.evaluate(node => node.isConnected);
      await browserEvidence(page, `highlight-refuse-${item.label}`, { result, error, remaining, preserved, oldConnected, locator: item.locator });
      expect(error).toBeUndefined();
      const reason = item.label.startsWith('duplicate-') ? 'ambiguous' :
        item.label.startsWith('missing') ? 'no-match' : expect.stringMatching(/\S/);
      expect(result).toMatchObject({ ok: false, reason });
      expect(oldConnected).toBe(false);
      expect(remaining).toBe(0);
      expect(preserved).toBe(true);
      expect((await page.screenshot({ clip: firstRegion })).equals(before)).toBe(true);
    } finally { await context.close(); }
  }, 15_000);

  it.each([
    { label: 'attribute', attributes: 'data-atg-highlight="true"' },
    { label: 'both', attributes: 'id="__atgHl" data-atg-highlight="true"' },
  ])('redraws on a different target between two page-owned markers and clears only the new frame: $label', async item => {
    const context = await browser.newContext({ viewport: { width: 320, height: 200 } });
    try {
      const page = await context.newPage();
      const secondRegion = { x: 6, y: 6, width: 100, height: 52 };
      await page.setContent(firstTarget + '<button id="second" style="position:absolute;left:16px;top:16px;width:80px;height:32px">新目标</button>');
      const plainFirst = await page.screenshot({ clip: firstRegion });
      const plainSecond = await page.screenshot({ clip: secondRegion });
      expect(await page.evaluate(paint({ css: '#first' }))).toMatchObject({ ok: true });
      const old = await page.locator('#__atgHl').elementHandle({ timeout: 2_000 });
      expect(await old.boundingBox()).toEqual(await page.locator('#first').boundingBox());
      expect((await page.screenshot({ clip: firstRegion })).equals(plainFirst)).toBe(false);
      const marker = await insertPageMarker(page, item.attributes, 'around');
      expect(await old.evaluate(node => [node.previousElementSibling?.textContent, node.nextElementSibling?.textContent]))
        .toEqual(['页面内容', '页面尾部']);
      const pageNodes = await old.evaluateHandle(frame => new Set(Array.from(document.querySelectorAll('*')).filter(node => node !== frame)));
      const pageRegion = { x: 0, y: 140, width: 320, height: 52 };
      const ownPixels = await page.screenshot({ clip: pageRegion });
      expect(await page.evaluate(() => document.elementFromPoint(56, 32)?.id)).toBe('second');
      const result = await page.evaluate(paint({ css: '#second' }));
      const state = await marker.evaluate(inspect => inspect());
      await browserEvidence(page, `highlight-redraw-around-${item.label}`, { result, state });
      expect(state.preserved).toBe(true);
      expect(result).toMatchObject({ ok: true, via: expect.stringMatching(/\S/) });
      const redrawn = await pageNodes.evaluateHandle(original => Array.from(document.querySelectorAll('*')).find(node => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return !original.has(node) && x === 16 && y === 16 && width === 80 && height === 32;
      }));
      expect(await redrawn.evaluate(node => node?.isConnected)).toBe(true);
      expect((await page.screenshot({ clip: firstRegion })).equals(plainFirst)).toBe(true);
      expect((await page.screenshot({ clip: secondRegion })).equals(plainSecond)).toBe(false);
      expect((await page.screenshot({ clip: pageRegion })).equals(ownPixels)).toBe(true);
      expect(await page.evaluate(paint({ css: '#absent' }))).toMatchObject({ ok: false, reason: 'no-match' });
      expect(await redrawn.evaluate(node => node?.isConnected)).toBe(false);
      expect(await marker.evaluate(inspect => inspect())).toEqual({ preserved: true, remaining: 0 });
      expect((await page.screenshot({ clip: secondRegion })).equals(plainSecond)).toBe(true);
      expect((await page.screenshot({ clip: pageRegion })).equals(ownPixels)).toBe(true);
    } finally { await context.close(); }
  }, 15_000);

  it.each([
    { label: 'name', attributes: 'id="__atgHl"' },
    { label: 'attribute', attributes: 'data-atg-highlight="true"' },
    { label: 'both', attributes: 'id="__atgHl" data-atg-highlight="true"' },
  ])('paints the requested target beside an existing page marker and clears only the tool frame: $label', async item => {
    const context = await browser.newContext({ viewport: { width: 320, height: 200 } });
    try {
      const page = await context.newPage();
      await page.setContent(firstTarget);
      const marker = await insertPageMarker(page, item.attributes);
      const before = await page.screenshot();
      expect(await page.evaluate(paint({ css: '#absent' }))).toMatchObject({ ok: false, reason: 'no-match' });
      expect(await marker.evaluate(inspect => inspect())).toEqual({ preserved: true, remaining: 0 });
      expect((await page.screenshot()).equals(before)).toBe(true);
      const target = await page.locator('#first').boundingBox();
      expect(target).toEqual({ x: 140, y: 80, width: 96, height: 40 });
      expect(await page.evaluate(() => document.elementFromPoint(188, 100)?.id)).toBe('first');
      const pageNodes = await page.evaluateHandle(() => new Set(document.querySelectorAll('*')));
      const plainTarget = await page.screenshot({ clip: firstRegion });
      const result = await page.evaluate(paint({ css: '#first' }));
      const painted = await marker.evaluate(inspect => inspect());
      const boxes = await pageNodes.evaluate(original => Array.from(document.querySelectorAll('*'))
        .filter(node => !original.has(node))
        .map(node => {
          const { x, y, width, height } = node.getBoundingClientRect();
          return { x, y, width, height };
        }));
      await browserEvidence(page, `highlight-page-marker-${item.label}`, { result, painted, boxes });
      expect(painted.preserved).toBe(true);
      expect(result).toMatchObject({ ok: true, via: expect.stringMatching(/\S/) });
      expect(boxes).toContainEqual(target);
      expect((await page.screenshot({ clip: firstRegion })).equals(plainTarget)).toBe(false);
      expect(await page.evaluate(paint({ css: '#absent' }))).toMatchObject({ ok: false, reason: 'no-match' });
      expect(await marker.evaluate(inspect => inspect())).toEqual({ preserved: true, remaining: 0 });
      expect((await page.screenshot()).equals(before)).toBe(true);
    } finally { await context.close(); }
  }, 15_000);

  it('uses semantic identity to resolve a broad CSS match instead of painting its first unrelated element', async () => {
    const context = await browser.newContext({ viewport: { width: 320, height: 200 } });
    try {
      const page = await context.newPage();
      await page.setContent('<button style="position:absolute;left:10px;top:10px">其他</button><button style="position:absolute;left:110px;top:10px">目标</button>');
      const result = await page.evaluate(paint({ css: 'button', role: 'button', name: '目标' }));
      const box = await page.locator('#__atgHl').boundingBox();
      await browserEvidence(page, 'highlight-CSS-identity', { result, box });
      expect(result).toMatchObject({ ok: true, via: expect.stringMatching(/\S/) });
      expect(box).toBeTruthy(); expect(box!.x).toBe(110);
    } finally { await context.close(); }
  }, 15_000);
});
