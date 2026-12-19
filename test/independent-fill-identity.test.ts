import { existsSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fillOnPage } from '../src/cdp/targets';

const enabled = process.env.INDEPENDENT_BROWSER_LIVE === '1';
let browser: Browser | undefined;
beforeAll(async () => {
  if (!enabled) return;
  const executablePath = process.env.INDEPENDENT_CHROME_EXE;
  if (!executablePath || !existsSync(executablePath)) throw new Error('Set the explicitly selected installed INDEPENDENT_CHROME_EXE');
  browser = await chromium.launch({ executablePath, headless: true });
});
afterAll(async () => { await browser?.close(); });

async function shadowEditors(page: Page, sharedName = false) {
  await page.setContent('<section id="one"></section><section id="two"></section>');
  await page.evaluate(shared => {
    (window as any).writes = [0, 0];
    for (const [index, host] of Array.from(document.querySelectorAll('section')).entries()) {
      const root = host.attachShadow({ mode: 'open' });
      const input = document.createElement('textarea'); input.id = 'message'; input.value = 'before';
      input.setAttribute('aria-label', shared ? 'Shared message' : index === 0 ? 'First message' : 'Second message');
      input.addEventListener('input', () => (window as any).writes[index]++); root.append(input);
    }
  }, sharedName);
}

async function shadowState(page: Page) {
  return page.evaluate(() => ({ values: Array.from(document.querySelectorAll('section')).map(host => host.shadowRoot!.querySelector('textarea')!.value), writes: (window as any).writes }));
}

describe('independent rendered fill locator identity and uniqueness', () => {
  it.runIf(enabled)('fills the only implicit textbox textarea through a role-only locator', async () => {
    const page = await browser!.newPage();
    try {
      await page.setContent('<textarea>before</textarea>');
      await fillOnPage(page, { role: 'textbox' }, 'after');
      expect(await page.locator('textarea').inputValue()).toBe('after');
    } finally { await page.close(); }
  }, 30_000);

  it.runIf(enabled)('fills one contenteditable identified by its exact visible text', async () => {
    const page = await browser!.newPage();
    try {
      await page.setContent('<div contenteditable="true" role="textbox">Unique draft</div><input value="unrelated">');
      await fillOnPage(page, { text: 'Unique draft', textExact: true }, 'after');
      expect(await page.locator('[contenteditable]').textContent()).toBe('after');
      expect(await page.locator('input').inputValue()).toBe('unrelated');
    } finally { await page.close(); }
  }, 30_000);

  it.runIf(enabled)('rejects multiple implicit textboxes with a role-only locator before writing', async () => {
    const page = await browser!.newPage();
    try {
      await page.setContent('<textarea>first</textarea><textarea>second</textarea>');
      await page.evaluate(() => { (window as any).writes = 0; document.addEventListener('input', () => (window as any).writes++); });
      await expect.soft(fillOnPage(page, { role: 'textbox' }, 'after')).rejects.toThrow();
      expect.soft(await page.locator('textarea').evaluateAll(elements => elements.map(element => (element as HTMLTextAreaElement).value))).toEqual(['first', 'second']);
      expect.soft(await page.evaluate(() => (window as any).writes)).toBe(0);
    } finally { await page.close(); }
  }, 30_000);

  it.runIf(enabled)('treats equal visible text fragments in one rich editor as one editing target', async () => {
    const page = await browser!.newPage();
    try {
      await page.setContent('<div contenteditable="true"><span>Matching snippet</span><span>Matching snippet</span></div><input value="unrelated">');
      await fillOnPage(page, { text: 'Matching snippet', textExact: true }, 'after');
      expect(await page.locator('[contenteditable]').textContent()).toBe('after');
      expect(await page.locator('input').inputValue()).toBe('unrelated');
    } finally { await page.close(); }
  }, 30_000);

  it.runIf(enabled)('rejects equal visible text fragments that belong to different rich editors before writing', async () => {
    const page = await browser!.newPage();
    try {
      await page.setContent('<div contenteditable="true"><span>Matching snippet</span></div><div contenteditable="true"><span>Matching snippet</span></div>');
      await page.evaluate(() => { (window as any).writes = 0; document.addEventListener('input', () => (window as any).writes++); });
      await expect.soft(fillOnPage(page, { text: 'Matching snippet', textExact: true }, 'after')).rejects.toThrow();
      expect.soft(await page.locator('[contenteditable]').allTextContents()).toEqual(['Matching snippet', 'Matching snippet']);
      expect.soft(await page.evaluate(() => (window as any).writes)).toBe(0);
    } finally { await page.close(); }
  }, 30_000);

  it.runIf(enabled)('distinguishes equal valid textarea ids in separate ShadowRoots by semantic name', async () => {
    const page = await browser!.newPage();
    try {
      await shadowEditors(page);
      await fillOnPage(page, { css: '#message', name: 'Second message' }, 'after');
      expect(await shadowState(page)).toEqual({ values: ['before', 'after'], writes: [0, 1] });
    } finally { await page.close(); }
  }, 30_000);

  it.runIf(enabled).each([false, true])('rejects ambiguous ShadowRoot ids when shared semantic name is %j', async sharedName => {
    const page = await browser!.newPage();
    try {
      await shadowEditors(page, sharedName);
      const locator = sharedName ? { css: '#message', name: 'Shared message' } : { css: '#message' };
      await expect.soft(fillOnPage(page, locator, 'after')).rejects.toThrow();
      expect.soft(await shadowState(page)).toEqual({ values: ['before', 'before'], writes: [0, 0] });
    } finally { await page.close(); }
  }, 30_000);
});
