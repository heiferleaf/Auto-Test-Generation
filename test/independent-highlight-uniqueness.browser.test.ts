import { build } from 'esbuild';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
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

(browserLive ? describe : describe.skip)('independent native highlight uniqueness and non-visible surfaces', () => {
  it.each([
    { label: 'duplicate-XPath', locator: { xpath: '//button' }, html: '<button>一</button><button>二</button>' },
    { label: 'duplicate-role-name', locator: { role: 'button', name: '重复提交' }, html: '<button>重复提交</button><button>重复提交</button>' },
    { label: 'duplicate-CSS', locator: { css: '.duplicate' }, html: '<button class="duplicate">一</button><button class="duplicate">二</button>' },
    { label: 'hidden', locator: { css: '#hidden' }, html: '<button id="hidden" style="display:none">隐藏</button>' },
    { label: 'zero-size', locator: { css: '#zero' }, html: '<div id="zero" style="width:0;height:0"></div>' },
    { label: 'offscreen', locator: { css: '#offscreen' }, html: '<button id="offscreen" style="position:absolute;left:5000px;top:10px">屏外</button>' },
    { label: 'missing', locator: { css: '#absent' }, html: '<button>其他</button>' },
  ])('clears old markup and refuses to fabricate a region: $label', async item => {
    const context = await browser.newContext({ viewport: { width: 320, height: 200 } });
    try {
      const page = await context.newPage(); await page.setContent(`${item.html}<div id="__atgHl" data-atg-highlight="true">OLD MARKER</div>`);
      let result: unknown, error: string | undefined;
      try { result = await page.evaluate(paint(item.locator)); } catch (cause) { error = String(cause); }
      const remaining = await page.locator('#__atgHl').count();
      await browserEvidence(page, `highlight-refuse-${item.label}`, { result, error, remaining, locator: item.locator });
      expect(error).toBeUndefined();
      const reason = item.label.startsWith('duplicate-') ? 'ambiguous' :
        item.label === 'missing' ? 'no-match' : expect.stringMatching(/\S/);
      expect(result).toMatchObject({ ok: false, reason });
      expect(remaining).toBe(0);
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
