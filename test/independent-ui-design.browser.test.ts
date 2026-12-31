import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Browser, Page } from 'playwright';
import { browserEvidence, browserLive, browserWorkbench, launchContractBrowser } from './helpers/independent-ui-browser';
import { browserExport, browserImport, fullLocator, identity, scriptOf } from './helpers/independent-ui-contract';

let browser: Browser;
const cleanups: Array<() => Promise<void>> = [];
beforeAll(async () => { if (browserLive) browser = await launchContractBrowser(); });
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
afterAll(async () => { await browser?.close(); });

async function expandEditorSections(page: Page) {
  const area = page.locator('[data-edit-area]');
  await area.waitFor();
  // Opening one panel changes the set of closed panels. Index all panels so the next locator stays put.
  const panels = await area.locator('details').all();
  for (const panel of panels) {
    if (await panel.evaluate(node => node.hasAttribute('open'))) continue;
    await panel.locator(':scope > summary').click();
    expect(await panel.evaluate(node => node.hasAttribute('open'))).toBe(true);
  }
  expect(await area.locator('details[open]').count()).toBe(panels.length);
}

(browserLive ? describe : describe.skip)('independent approved design real browser behavior', () => {
  it.each([[1500, 1000], [1280, 800], [1024, 768], [480, 800]])('renders clear selectable opaque brand text at %i×%i', async (width, height) => {
    const app = await browserWorkbench(browser, width, height); cleanups.push(app.close);
    const measured = await app.page.locator('.ui-shell-wordmark-label').evaluate(element => {
      const style = getComputedStyle(element); const box = element.getBoundingClientRect();
      const range = document.createRange(); range.selectNodeContents(element); getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
      const status = document.querySelector<HTMLElement>('[data-conn-status]')!;
      // A clipped label can still return its entire text through the selection API.
      function readable(node: Element) {
        const contents = document.createRange();
        contents.selectNodeContents(node);
        const ink = contents.getBoundingClientRect();
        if (!ink.width || !ink.height || ink.left < 0 || ink.top < 0 || ink.right > innerWidth || ink.bottom > innerHeight) return false;
        for (let item: Element | null = node; item; item = item.parentElement) {
          const css = getComputedStyle(item);
          const bounds = item.getBoundingClientRect();
          if (css.visibility !== 'visible' || Number(css.opacity) === 0) return false;
          if (css.overflowX !== 'visible' && (ink.left < bounds.left - 1 || ink.right > bounds.right + 1)) return false;
          if (css.overflowY !== 'visible' && (ink.top < bounds.top - 1 || ink.bottom > bounds.bottom + 1)) return false;
        }
        return true;
      }
      const connection = status.getBoundingClientRect();
      return { text: element.textContent, selectedText: getSelection()!.toString(), color: style.color, opacity: style.opacity, userSelect: style.userSelect, width: box.width, height: box.height,
        title: document.title, status: status.innerText, readableTitle: readable(element), readableStatus: readable(status),
        separate: box.right <= connection.left || box.left >= connection.right || box.bottom <= connection.top || box.top >= connection.bottom };
    });
    const alpha = measured.color.startsWith('rgba') ? Number(measured.color.match(/,\s*([.\d]+)\s*\)$/)?.[1]) : measured.color === 'transparent' ? 0 : 1;
    await browserEvidence(app.page, `brand-${width}x${height}`, measured);
    expect.soft(measured.text).toBe('Electron Flow Studio'); expect.soft(measured.selectedText).toBe('Electron Flow Studio');
    expect.soft(measured.title).toBe('Electron Flow Studio');
    expect.soft(measured.status).toBe('已连接');
    expect.soft(measured.readableTitle).toBe(true);
    expect.soft(measured.readableStatus).toBe(true);
    expect.soft(measured.separate).toBe(true);
    expect.soft(alpha).toBeGreaterThan(0); expect.soft(Number(measured.opacity)).toBeGreaterThanOrEqual(0.9);
    expect.soft(measured.userSelect).not.toBe('none'); expect.soft(measured.width).toBeGreaterThan(100); expect.soft(measured.height).toBeGreaterThan(20);
    expect(app.errors).toEqual([]);
  }, 20_000);

  it.each([1, 2])('retains visible locked identity throughout recording with %i target(s)', async targetCount => {
    const app = await browserWorkbench(browser, 1280, 800, targetCount); cleanups.push(app.close);
    if (targetCount === 1) expect(await app.page.locator('[data-target-select]').count()).toBe(0);
    else await app.page.locator('[data-target-select]').selectOption('nested');
    const before = app.requests.filter(request => request.method === 'selectTarget').length;
    await app.page.locator('[data-action="toggle-record"]').click();
    await app.page.locator('[data-action="toggle-record"][data-recording="true"]').waitFor();
    const identityEvidence = await app.page.locator('.ui-shell-header').evaluate((header, expected) => {
      const select = header.querySelector<HTMLSelectElement>('[data-target-select]');
      const text = (header as HTMLElement).innerText;
      return { visibleHeaderText: text, hasSelect: !!select, selected: select?.selectedOptions[0]?.textContent, disabled: select?.disabled, identityVisible: select ? !!select.selectedOptions[0]?.textContent?.includes(expected) : text.includes(expected) };
    }, identity);
    await browserEvidence(app.page, `recording-identity-${targetCount}`, identityEvidence);
    expect.soft(identityEvidence.identityVisible).toBe(true);
    if (identityEvidence.hasSelect) expect.soft(identityEvidence.disabled).toBe(true);
    expect.soft(await app.page.locator('[data-action="run-all"]').isDisabled()).toBe(true);
    app.emit('recording', { type: 'click', target: 'nested', locator: { role: 'button', name: '录制新增操作', css: '#new-action' } });
    await app.page.locator('[data-cfg-node]').waitFor();
    expect(await app.page.locator('[data-cfg-node]').first().getAttribute('data-cfg-status')).toBe('pending');
    expect(await app.page.locator('[data-cfg-node]').first().innerText()).not.toMatch(/通过|成功|✓/);
    expect(app.requests.filter(request => request.method === 'selectTarget')).toHaveLength(before);
    await app.page.locator('[data-action="toggle-record"]').click();
    await app.page.locator('[data-action="toggle-record"][data-recording="false"]').waitFor();
    const exported = await browserExport(app.page); expect(exported.steps).toHaveLength(1); expect(exported.steps[0].target).toBe('nested');
    expect(app.requests.filter(request => request.method === 'startRecording')).toHaveLength(1);
    expect(app.requests.filter(request => request.method === 'stopRecording')).toHaveLength(1);
  }, 20_000);

  it.each([[1500, 1000], [1280, 800], [1024, 768]])('keeps editing, selected node, context actions and screenshot separately usable at %i×%i', async (width, height) => {
    const app = await browserWorkbench(browser, width, height); cleanups.push(app.close);
    await browserImport(app.page, scriptOf({ id: 'edit-boundary', type: 'waitUntil', source: 'agent', params: { timeoutMs: 8000, assertion: { kind: 'textContains', locator: fullLocator, value: '发送成功' } } }));
    await app.page.locator('[data-cfg-node="edit-boundary"]').click(); await app.page.locator('[data-action="edit"]').click();
    await expandEditorSections(app.page);
    const measured = await app.page.evaluate(() => {
      const rect = (element: Element | null) => { if (!element) return undefined; const b = element.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }; };
      const detail = document.querySelector('[data-detail-open="true"]');
      const pack = document.querySelector('[data-pack-menu]');
      return { detail: rect(detail), cfg: rect(document.querySelector('.ui-shell-cfg')), selected: rect(document.querySelector('[data-cfg-node="edit-boundary"]')), shot: rect(document.querySelector('.ui-shell-stage-wrap')), documentWidth: document.documentElement.scrollWidth, viewport: innerWidth,
        actions: [...(pack?.querySelectorAll<HTMLElement>('button') ?? [])].map(button => { const b = button.getBoundingClientRect(); const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return { text: button.textContent, centerHits: !!hit && (hit === button || button.contains(hit)), box: rect(button) }; }) };
    });
    await browserEvidence(app.page, `edit-boundary-${width}x${height}`, measured);
    const { detail, cfg, selected, shot } = measured;
    expect(detail).toBeTruthy(); expect(cfg).toBeTruthy(); expect(selected).toBeTruthy(); expect(shot).toBeTruthy();
    expect.soft(detail!.left).toBeGreaterThanOrEqual(cfg!.left - 1); expect.soft(detail!.right).toBeLessThanOrEqual(cfg!.right + 1);
    expect.soft(detail!.top).toBeGreaterThanOrEqual(cfg!.top - 1); expect.soft(detail!.bottom).toBeLessThanOrEqual(cfg!.bottom + 1);
    const overlap = Math.max(0, Math.min(detail!.right, selected!.right) - Math.max(detail!.left, selected!.left)) * Math.max(0, Math.min(detail!.bottom, selected!.bottom) - Math.max(detail!.top, selected!.top));
    expect.soft(overlap, 'editor must not cover the selected step').toBeLessThanOrEqual(1);
    expect.soft(detail!.right).toBeLessThanOrEqual(shot!.left + 1); expect.soft(measured.documentWidth).toBeLessThanOrEqual(measured.viewport);
    for (const action of measured.actions) expect.soft(action.centerHits, `${action.text} context action is native clickable`).toBe(true);
    await app.page.locator('[data-action="save-edit"]').click();
    const close = app.page.locator('[data-inspector-close]');
    const closeBox = await close.boundingBox(); const detailBox = await app.page.locator('[data-detail-open="true"]').boundingBox();
    expect(await close.innerText()).toBe('×'); expect(closeBox).toBeTruthy(); expect(detailBox).toBeTruthy();
    expect.soft(closeBox!.x).toBeGreaterThanOrEqual(detailBox!.x); expect.soft(closeBox!.x + closeBox!.width).toBeLessThanOrEqual(detailBox!.x + detailBox!.width + 1);
    await close.click(); expect(await app.page.locator('[data-detail-open="true"]').count()).toBe(0);
    expect(app.errors).toEqual([]);
  }, 20_000);

  it.each(['page', 'element'])('uses real file chooser, field edit, save and download for %s text scope without losing paths or spaces', async scope => {
    const app = await browserWorkbench(browser); cleanups.push(app.close);
    const locator = scope === 'element' ? fullLocator : undefined;
    await browserImport(app.page, scriptOf({ id: 'native-condition', type: 'waitUntil', source: 'agent', target: 'nested', params: { timeoutMs: 7001, assertion: { kind: 'textContains', value: ' 原值 ', ...(locator ? { locator } : {}) } } }));
    await app.page.locator('[data-cfg-node="native-condition"]').click(); await app.page.locator('[data-action="edit"]').click();
    await expandEditorSections(app.page);
    const details = await app.page.locator('[data-edit-area]').evaluate(element => ({ text: (element as HTMLElement).innerText, fields: [...element.querySelectorAll<HTMLInputElement>('input,textarea')].map(field => field.value) }));
    expect(await app.page.locator('[data-edit-field="assertion.value"]').inputValue()).toBe(' 原值 ');
    if (locator) {
      expect.soft(details.text.includes(locator.css) || details.fields.includes(locator.css)).toBe(true);
      expect.soft(details.text.includes(locator.xpath) || details.fields.includes(locator.xpath)).toBe(true);
    } else expect.soft(details.text).toMatch(/整页/);
    await app.page.locator('[data-edit-field="assertion.value"]').fill(' 新值 保留空格 ');
    await app.page.locator('[data-edit-field="params.timeoutMs"]').fill('8901'); await app.page.locator('[data-action="save-edit"]').click();
    const summary = await app.page.locator('[data-cfg-node="native-condition"]').innerText();
    expect.soft(summary).toContain('新值 保留空格'); expect.soft(summary).toContain('8901'); expect.soft(summary).toMatch(scope === 'page' ? /整页/ : /元素|节点|目标内/);
    const exported = await browserExport(app.page);
    expect(exported.steps[0].params.assertion.value).toBe(' 新值 保留空格 '); expect(exported.steps[0].params.timeoutMs).toBe(8901);
    expect(exported.steps[0].params.assertion.locator).toEqual(locator);
    await browserEvidence(app.page, `native-condition-${scope}`, { details, summary, exported });
  }, 20_000);
});
