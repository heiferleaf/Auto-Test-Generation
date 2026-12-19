import { existsSync } from 'node:fs';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fillOnPage } from '../src/cdp/targets';

const enabled = process.env.INDEPENDENT_BROWSER_LIVE === '1';
let browser: Browser | undefined;
beforeAll(async () => {
  if (!enabled) return;
  const executablePath = process.env.INDEPENDENT_CHROME_EXE;
  if (!executablePath || !existsSync(executablePath)) throw new Error('INDEPENDENT_CHROME_EXE must point to the explicitly selected installed browser');
  browser = await chromium.launch({ executablePath, headless: true });
});
afterAll(async () => { await browser?.close(); });

describe('independent opt-in rendered browser fidelity', () => {
  it.runIf(enabled).each(['', 'short', '  '])('fills the exact CSS input with %j while preserving an unrelated blank input', async value => {
    const page = await browser!.newPage();
    try {
      await page.setContent(`<input id="intended" value="${'a'.repeat(100)}"><input id="unrelated" value="">`);
      await fillOnPage(page, { css: '#intended' }, value);
      expect(await page.locator('#intended').inputValue()).toBe(value);
      expect(await page.locator('#unrelated').inputValue()).toBe('');
    } finally { await page.close(); }
  }, 30_000);

  it.runIf(enabled)('replaces an existing contenteditable value instead of appending to it', async () => {
    const page = await browser!.newPage();
    const value = '\u00a0 富文本保留\u00a0\u00a0';
    try {
      await page.setContent('<div role="textbox" aria-label="Rich editor" data-testid="rich" contenteditable="true">reset-rich</div><div role="textbox" aria-label="Other editor" contenteditable="true">other unchanged</div>');
      await fillOnPage(page, { role: 'textbox', name: 'Rich editor', testId: 'rich' }, value);
      expect(await page.getByTestId('rich').textContent()).toBe(value);
      expect(await page.getByRole('textbox', { name: 'Other editor' }).textContent()).toBe('other unchanged');
    } finally { await page.close(); }
  }, 30_000);

  it.runIf(enabled)('fails a missing locator without changing any unrelated input', async () => {
    const page = await browser!.newPage();
    try {
      await page.setContent('<input id="unrelated" value="original"><input id="blank" value="">');
      await page.evaluate(() => { (window as any).writes = 0; document.addEventListener('input', () => (window as any).writes++); });
      await expect.soft(fillOnPage(page, { css: '#does-not-exist' }, 'replacement')).rejects.toThrow();
      expect.soft(await page.locator('#unrelated').inputValue()).toBe('original');
      expect.soft(await page.locator('#blank').inputValue()).toBe('');
      expect.soft(await page.evaluate(() => (window as any).writes)).toBe(0);
    } finally { await page.close(); }
  }, 30_000);

  it.runIf(enabled)('never dispatches another fill after a real write succeeds and its action promise rejects', async () => {
    const page = await browser!.newPage();
    let successfulWrites = 0;
    let redispatches = 0;
    try {
      await page.setContent('<input aria-label="Controlled field" data-testid="controlled" value="original"><input aria-label="Other field" value="untouched">');
      await page.evaluate(() => { (window as any).writes = 0; document.addEventListener('input', () => (window as any).writes++); });
      const mutations = new Set(['fill', 'type', 'press', 'pressSequentially', 'insertText', 'evaluate']);
      const syncTargets = new Set(['locator', 'getByRole', 'getByText', 'getByTestId', 'getByLabel', 'getByPlaceholder', 'first', 'last', 'nth', 'filter', 'asElement']);
      const asyncTargets = new Set(['elementHandle', 'elementHandles', 'evaluateHandle', 'getProperty', '$', '$$', 'waitForSelector', 'all']);
      // Inject an observation error only after the browser really emits input. The DOM remains live,
      // so an implementation that catches and falls back can produce measurable duplicate writes.
      const wrap = (object: any): any => object === null ? null : new Proxy(object, { get(current, key) {
        const value = Reflect.get(current, key);
        if (key === 'keyboard') return wrap(value);
        if (typeof value !== 'function') return value;
        if (syncTargets.has(String(key))) return (...args: unknown[]) => wrap(value.apply(current, args));
        // Pinning a locator resolves asynchronously. Keep observing the returned element, too.
        if (asyncTargets.has(String(key))) return async (...args: unknown[]) => {
          const target = await value.apply(current, args);
          return Array.isArray(target) ? target.map(wrap) : wrap(target);
        };
        if (mutations.has(String(key))) return async (...args: unknown[]) => {
          // A second action can fail before emitting input. Read-only evaluation remains allowed.
          if (successfulWrites > 0 && key !== 'evaluate') redispatches++;
          const before = await page.evaluate(() => (window as any).writes);
          const result = await value.apply(current, args);
          const after = await page.evaluate(() => (window as any).writes);
          if (after > before) { successfulWrites++; throw new Error('POST_DISPATCH_OBSERVATION_ERROR'); }
          return result;
        };
        return value.bind(current);
      } });
      await expect(fillOnPage(wrap(page), { testId: 'controlled', name: 'Controlled field', role: 'textbox' }, 'replacement')).rejects.toThrow('POST_DISPATCH_OBSERVATION_ERROR');
      expect.soft(successfulWrites).toBe(1);
      expect.soft(redispatches).toBe(0);
      expect.soft(await page.evaluate(() => (window as any).writes)).toBe(1);
      expect.soft(await page.getByTestId('controlled').inputValue()).toBe('replacement');
      expect.soft(await page.getByRole('textbox', { name: 'Other field' }).inputValue()).toBe('untouched');
    } finally { await page.close(); }
  }, 30_000);

  it.runIf(enabled).each(['', 'short'])('replaces the actual EditContext text with %j and renders the same complete value', async value => {
    const page = await browser!.newPage();
    try {
      await page.setContent('<div role="textbox" aria-label="Context editor" data-testid="context" contenteditable="true"></div><input id="other" value="untouched">');
      expect(await page.evaluate(() => typeof (window as any).EditContext)).toBe('function');
      await page.evaluate(() => {
        const surface = document.querySelector('[data-testid="context"]') as any;
        const initial = 'original-context-'.repeat(8);
        const context = new (window as any).EditContext({ text: initial, selectionStart: initial.length, selectionEnd: initial.length });
        surface.editContext = context; surface.textContent = context.text;
        context.addEventListener('textupdate', () => { surface.textContent = context.text; });
      });
      await fillOnPage(page, { testId: 'context', name: 'Context editor', role: 'textbox' }, value);
      const actual = await page.getByTestId('context').evaluate((surface: any) => ({ state: surface.editContext.text, rendered: surface.textContent }));
      expect(actual).toEqual({ state: value, rendered: value });
      expect(await page.locator('#other').inputValue()).toBe('untouched');
    } finally { await page.close(); }
  }, 30_000);
});
