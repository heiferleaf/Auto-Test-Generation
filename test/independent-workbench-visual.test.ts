import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import WebSocket, { WebSocketServer } from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { temporaryReports } from './helpers/temporary-reports';

// Only the HTTP and WS boundaries are fixtures. app.boot, CSS, CFG, forms, file IO controls,
// hit-testing and rendering run unmodified in a real browser. No UiShell methods are called.
const repo = fileURLToPath(new URL('../', import.meta.url));
const reports = temporaryReports();
const LONG_TITLE = '功能测试专用工作区 / 非常长的测试脚本与多层目录 / '.repeat(7) + '付款结果页面 - Controlled Electron Window';
const targets = [
  { id: 'main', type: 'page', title: LONG_TITLE, url: 'app://controlled/main' },
  { id: 'nested', type: 'webview', title: '内嵌设置面板 / '.repeat(12), url: 'app://controlled/nested' },
];
const fixturePng = readFileSync(join(repo, 'test/fixtures/independent-png/red-2x1-stored.png'));
const browserLive = process.env.INDEPENDENT_BROWSER_LIVE === '1';
const conditionScript: Script = {
  schema: 'electron-auto-test/step/v1', app: { name: 'Independent visual fixture' }, steps: [
    { id: 'wait-text', type: 'waitUntil', source: 'manual', params: { timeoutMs: 7250, assertion: { kind: 'textContains', value: '付款状态已更新' } } },
    { id: 'wait-visible', type: 'waitUntil', source: 'manual', params: { timeoutMs: 4321, assertion: { kind: 'visible', locator: { role: 'button', name: '继续付款', css: '#checkout > section.payment > button[data-action="continue-payment"]' } } } },
    { id: 'assert-text', type: 'assert', source: 'manual', params: { assertion: { kind: 'textContains', value: '订单已完成', locator: { role: 'status', name: '订单结果', xpath: '//*[@id="order"]/section[@data-state="complete"]/output' } } } },
  ],
};

let browser: Browser;
let appJs: string;
const cleanups: Array<() => Promise<void>> = [];

beforeAll(async () => {
  if (!browserLive) return;
  appJs = (await build({ entryPoints: [join(repo, 'src/ui/app.ts')], bundle: true, platform: 'browser', format: 'esm', target: 'es2020', write: false })).outputFiles[0].text;
  const executablePath = [process.env.ATG_CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', chromium.executablePath()].find(path => !!path && existsSync(path));
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
}, 30_000);

afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
afterAll(async () => { await browser?.close(); });

async function openWorkbench(width: number, height: number) {
  const http: Server = createServer((request, response) => {
    const app = request.url?.startsWith('/app.js');
    response.writeHead(200, { 'Content-Type': app ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8' });
    response.end(app ? appJs : readFileSync(join(repo, 'src/ui/index.html')));
  });
  const ws = new WebSocketServer({ server: http, path: '/kernel-ws' });
  let state: any = { sessionId: 'owned-visual-fixture', revision: 1, connected: true, connectedPort: 9123, mode: 'idle', targets, script: { schema: 'electron-auto-test/step/v1', app: { name: 'Owned fixture' }, steps: [] } };
  const requests: Array<{ id: number; method: string; args: any[] }> = [];
  const publish = (patch: any) => {
    state = { ...state, ...patch, revision: state.revision + 1 };
    for (const socket of ws.clients) if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'event', event: 'session-state', data: state }));
  };
  ws.on('connection', socket => {
    socket.send(JSON.stringify({ type: 'event', event: 'session-state', data: state }));
    socket.on('message', raw => {
      const request = JSON.parse(raw.toString()); requests.push(request);
      let result: unknown;
      if (request.method === 'listTargets') result = targets;
      if (request.method === 'session.state') result = state;
      if (request.method === 'screenshot' || request.method === 'captureStepShot')
        result = { __base64: fixturePng.toString('base64') };
      if (request.method === 'locateVisual' || request.method === 'locateHighlight')
        result = { x: 0, y: 0, width: 2, height: 1, visible: true, inViewport: true };
      if (request.method === 'startRecording') publish({ mode: 'recording' });
      if (request.method === 'stopRecording') { publish({ mode: 'idle' }); result = []; }
      if (request.method === 'playback') result = { ok: true };
      socket.send(JSON.stringify({ id: request.id, ok: true, result }));
    });
  });
  http.listen(0, '127.0.0.1'); await once(http, 'listening');
  const address = http.address(); if (!address || typeof address === 'string') throw new Error('Owned HTTP fixture not listening');
  cleanups.push(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>(resolve => ws.close(() => resolve()));
    await new Promise<void>(resolve => http.close(() => resolve()));
  });
  const context = await browser.newContext({ viewport: { width, height }, reducedMotion: 'reduce', acceptDownloads: true });
  cleanups.push(async () => { await context.close(); });
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${address.port}/?live=1&cdp=9123`);
  await page.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
  await page.locator('[data-target-select]').waitFor();
  return { page, requests, errors };
}

async function importThroughControl(page: Page, script = conditionScript) {
  const chooser = page.waitForEvent('filechooser');
  await page.locator('[data-action="import"]').click();
  await (await chooser).setFiles({ name: 'independent-conditions.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(script)) });
  await page.locator(`[data-cfg-node="${script.steps[0].id}"]`).waitFor();
}

async function headerEvidence(page: Page, name: string) {
  const measured = await page.evaluate(() => {
    const rect = (element: Element) => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const textRects = (element: Element) => { const range = document.createRange(); range.selectNodeContents(element); return [...range.getClientRects()].map(r => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height })); };
    const header = document.querySelector('.ui-shell-header')!;
    const elements = ['.ui-shell-wordmark', '.ui-shell-wordmark-label', '[data-conn-status]', '[data-target-label] > span', '[data-target-select]', ...['toggle-record', 'insert', 'run-all', 'import', 'export', 'clear'].map(action => `[data-actions] [data-action="${action}"]`)];
    return {
      viewport: { width: innerWidth, height: innerHeight }, header: rect(header),
      documentWidth: document.documentElement.scrollWidth, documentClientWidth: document.documentElement.clientWidth,
      elements: elements.map(selector => {
        const element = document.querySelector(selector);
        if (!element) return { selector, missing: true };
        const style = getComputedStyle(element);
        const box = rect(element);
        const hit = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
        return { selector, missing: false, ...box, display: style.display, visibility: style.visibility, text: element.textContent?.trim(), textRects: textRects(element), centerHits: !!hit && (hit === element || element.contains(hit)) };
      }),
    };
  });
  writeFileSync(join(reports, `${name}.json`), JSON.stringify(measured, null, 2));
  await page.screenshot({ path: join(reports, `${name}.png`) });
  return measured;
}

(browserLive ? describe : describe.skip)('independent A19/A20 real app.boot browser visual acceptance', () => {
  it.each([[1500, 1000], [1280, 800], [1024, 768]])('keeps every header control and label usable with long targets at %i×%i', async (width, height) => {
    const { page, errors } = await openWorkbench(width, height);
    expect(await page.locator('[data-conn-status]').getAttribute('title')).toBe(LONG_TITLE);
    const evidence = await headerEvidence(page, `header-${width}x${height}`);
    expect.soft(evidence.documentWidth).toBeLessThanOrEqual(evidence.documentClientWidth);
    for (const element of evidence.elements) {
      expect.soft(element.missing, element.selector).toBe(false);
      if (element.missing || !('left' in element)) continue;
      expect.soft(element.width, element.selector).toBeGreaterThan(0);
      expect.soft(element.display, element.selector).not.toBe('none');
      expect.soft(element.visibility, element.selector).toBe('visible');
      expect.soft(element.left, element.selector).toBeGreaterThanOrEqual(evidence.header.left - 1);
      expect.soft(element.right, element.selector).toBeLessThanOrEqual(evidence.header.right + 1);
      expect.soft(element.bottom, element.selector).toBeLessThanOrEqual(height);
      if (element.selector.includes('data-action=') || element.selector.includes('data-target-select')) {
        expect.soft(element.centerHits, element.selector).toBe(true);
        await page.locator(element.selector).click({ trial: true, timeout: 1200 }).catch(error => expect.soft(String(error), element.selector).toBe('native click trial succeeded'));
      }
      if (element.selector.includes('data-action=')) {
        for (const text of element.textRects ?? []) {
          expect.soft(text.left, element.selector + ' readable label').toBeGreaterThanOrEqual(element.left - 1);
          expect.soft(text.right, element.selector + ' readable label').toBeLessThanOrEqual(element.right + 1);
          expect.soft(text.top, element.selector + ' readable label').toBeGreaterThanOrEqual(element.top - 1);
          expect.soft(text.bottom, element.selector + ' readable label').toBeLessThanOrEqual(element.bottom + 1);
        }
      }
      if (element.selector.includes('data-conn-status') || element.selector.includes('data-target-label')) {
        expect.soft(element.textRects?.length, element.selector + ' must not wrap each character').toBeLessThan(3);
      }
      if (element.selector.includes('wordmark-label')) {
        for (const text of element.textRects ?? []) expect.soft(text.right, 'brand text not clipped').toBeLessThanOrEqual(evidence.header.right);
      }
    }
    expect(errors).toEqual([]);
  }, 20_000);

  it.each([[1500, 1000], [1280, 800], [1024, 768]])('executes all six native toolbar controls and target selection at %i×%i', async (width, height) => {
    const { page, requests, errors } = await openWorkbench(width, height);
    await page.locator('[data-target-select]').selectOption('nested');
    await vi.waitFor(() => expect(requests.some(request => request.method === 'selectTarget' && request.args[0] === 'nested')).toBe(true));
    await page.locator('[data-action="toggle-record"]').click({ timeout: 1500 });
    await page.locator('[data-action="toggle-record"][data-recording="true"]').waitFor();
    await page.locator('[data-action="toggle-record"]').click();
    await page.locator('[data-action="toggle-record"][data-recording="false"]').waitFor();
    await importThroughControl(page);
    await page.locator('[data-action="insert"]').click();
    await page.locator('[data-insert-type="wait"]').click();
    await page.locator('[data-edit-field="params.durationMs"]').fill('10');
    await page.locator('[data-action="save-edit"]').click();
    await page.locator('[data-action="close-inspector"]').click();
    await page.locator('[data-action="run-all"]').click();
    await vi.waitFor(() => expect(requests.filter(request => request.method === 'playback')).toHaveLength(1));
    const pendingDownload = page.waitForEvent('download');
    await page.locator('[data-action="export"]').click();
    const download = await pendingDownload;
    const downloaded = JSON.parse(readFileSync((await download.path())!, 'utf8'));
    expect(downloaded.steps).toHaveLength(4);
    const confirmClear = page.waitForEvent('dialog');
    const clickClear = page.locator('[data-action="clear"]').click();
    const dialog = await confirmClear;
    expect(dialog.type()).toBe('confirm');
    await dialog.accept(); await clickClear;
    await vi.waitFor(async () => expect(await page.locator('[data-cfg-node]').count()).toBe(0));
    expect(requests.filter(request => request.method === 'startRecording')).toHaveLength(1);
    expect(requests.filter(request => request.method === 'stopRecording')).toHaveLength(1);
    expect(errors).toEqual([]);
  }, 20_000);

  it('shows actual wait/text/element conditions, timeout and expected values in CFG after public import', async () => {
    const { page } = await openWorkbench(1280, 800);
    await importThroughControl(page);
    await headerEvidence(page, 'cfg-conditions');
    const textWait = await page.locator('[data-cfg-node="wait-text"]').innerText();
    expect.soft(textWait).toContain('付款状态已更新');
    expect.soft(textWait).toContain('7250');
    expect.soft(textWait).not.toMatch(/等待条件\s*等待条件/);
    const visibleWait = await page.locator('[data-cfg-node="wait-visible"]').innerText();
    expect.soft(visibleWait).toContain('继续付款');
    expect.soft(visibleWait).toMatch(/可见|显示/);
    expect.soft(visibleWait).toContain('4321');
    const assertion = await page.locator('[data-cfg-node="assert-text"]').innerText();
    expect.soft(assertion).toContain('订单结果');
    expect.soft(assertion).toContain('订单已完成');
    expect.soft(assertion).toMatch(/包含|文本/);
  }, 15_000);

  it.each(['wait-visible', 'assert-text'])('makes the full condition CSS/XPath available through node edit details: %s', async id => {
    const { page } = await openWorkbench(1280, 800);
    await importThroughControl(page);
    await page.locator(`[data-cfg-node="${id}"]`).click();
    await page.locator('[data-action="edit"]').click();
    const detail = page.locator('[data-edit-area]');
    await detail.waitFor();
    // The list of closed panels shrinks after each click. Keep indices relative to all panels.
    const panels = await detail.locator('details').all();
    for (const panel of panels) {
      if (await panel.evaluate(node => node.hasAttribute('open'))) continue;
      await panel.locator(':scope > summary').click();
      expect(await panel.evaluate(node => node.hasAttribute('open'))).toBe(true);
    }
    expect(await detail.locator('details[open]').count()).toBe(panels.length);
    const rendered = await detail.evaluate(element => ({ text: (element as HTMLElement).innerText, fields: [...element.querySelectorAll<HTMLInputElement>('input,textarea')].map(field => field.value) }));
    const expectedPath = id === 'wait-visible'
      ? '#checkout > section.payment > button[data-action="continue-payment"]'
      : '//*[@id="order"]/section[@data-state="complete"]/output';
    writeFileSync(join(reports, `details-${id}.json`), JSON.stringify({ expectedPath, rendered }, null, 2));
    await page.screenshot({ path: join(reports, `details-${id}.png`) });
    expect(rendered.text.includes(expectedPath) || rendered.fields.includes(expectedPath)).toBe(true);
  }, 15_000);

  it.each(['waitUntil', 'assert'])('updates a visible condition summary after native insert, edit and save: %s', async type => {
    const { page } = await openWorkbench(1280, 800);
    await page.locator('[data-action="insert"]').click();
    await page.locator(`[data-insert-type="${type}"]`).click();
    await page.locator('[data-edit-field="assertion.kind"]').selectOption('textContains');
    await page.locator('[data-edit-field="assertion.value"]').fill('人工保存的完成条件');
    if (type === 'waitUntil') await page.locator('[data-edit-field="params.timeoutMs"]').fill('8642');
    await page.locator('[data-action="save-edit"]').click();
    await page.locator('[data-action="close-inspector"]').click();
    const displayed = await page.locator('[data-cfg-node]').innerText();
    writeFileSync(join(reports, `saved-${type}.json`), JSON.stringify({ displayed }, null, 2));
    await page.screenshot({ path: join(reports, `saved-${type}.png`) });
    expect.soft(displayed).toContain('人工保存的完成条件');
    expect.soft(displayed).toMatch(/包含|文本/);
    if (type === 'waitUntil') {
      expect.soft(displayed).toContain('8642');
      expect.soft(displayed).not.toMatch(/等待条件\s*等待条件/);
    }
  }, 15_000);
});
