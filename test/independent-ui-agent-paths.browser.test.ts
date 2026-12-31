import { build } from 'esbuild';
import { PNG } from 'pngjs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Browser, Page } from 'playwright';
import type { HighlightPaintResult } from '../src/recorder/inject';
import type { Script, Step } from '../src/types/step';
import { join } from 'node:path';
import { browserEvidence, browserLive, browserWorkbench, launchContractBrowser } from './helpers/independent-ui-browser';
import { browserExport, browserImport, candidateRoot, identity, scriptOf } from './helpers/independent-ui-contract';

let browser: Browser;
const cleanups: Array<() => Promise<void>> = [];
beforeAll(async () => { if (browserLive) browser = await launchContractBrowser(); });
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
afterAll(async () => { await browser?.close(); });
const wait = (id: string): Step => ({ id, type: 'wait', source: 'agent', params: { durationMs: 1 } });
const script = (steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v1', app: { name: 'Agent-reviewed sequence' }, steps });

async function drag(page: Page, from: string, to: string) {
  const source = await page.locator(`[data-cfg-node="${from}"]`).boundingBox();
  const target = await page.locator(`[data-cfg-node="${to}"]`).boundingBox();
  if (!source || !target) throw new Error('Native drag endpoints unavailable');
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2); await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + 3, { steps: 12 }); await page.mouse.up();
}

async function targetFixture() {
  const context = await browser.newContext({ viewport: { width: 320, height: 200 } }); cleanups.push(async () => context.close());
  const page = await context.newPage();
  await page.setContent(`<style>html,body{margin:0;background:rgb(20,30,40)}button{position:fixed;width:80px;height:40px;border:0;padding:0;background:rgb(70,90,110);color:white}#first{left:30px;top:30px}#second{left:170px;top:30px}</style><button id="first">FIRST</button><button id="second">SECOND</button><div id="host"></div>`);
  await page.evaluate(() => { const shadow = document.getElementById('host')!.attachShadow({ mode: 'open' }); shadow.innerHTML = '<button id="shadow-button" style="position:fixed;left:30px;top:120px;width:80px;height:40px;border:0;padding:0;background:rgb(70,90,110);color:white">SHADOW</button>'; });
  const compiled = (await build({ entryPoints: [join(candidateRoot, 'src/recorder/inject.ts')], bundle: true, platform: 'node', format: 'cjs', write: false })).outputFiles[0].text;
  const module = { exports: {} as any }; new Function('module', 'exports', compiled)(module, module.exports);
  const { highlightPaintSource, HIGHLIGHT_CLEAR } = module.exports;
  const captures: Array<{ options: any; painted?: HighlightPaintResult }> = [];
  return {
    page, captures,
    async capture(options: any) {
      await page.evaluate(HIGHLIGHT_CLEAR);
      try {
        const painted = options.highlight ? await page.evaluate<HighlightPaintResult>(highlightPaintSource(options.highlight)) : undefined;
        const png = await page.screenshot();
        captures.push({ options, painted });
        return png;
      } finally { await page.evaluate(HIGHLIGHT_CLEAR); }
    },
    async locate(locator: any) {
      const box = await page.locator(locator.css ?? `xpath=${locator.xpath}`).boundingBox();
      return box ? { x: box.x, y: box.y, width: box.width, height: box.height, visible: true, inViewport: true, viewportWidth: 320, viewportHeight: 200 } : { x: 0, y: 0, width: 0, height: 0, visible: false, inViewport: false };
    },
  };
}

// Only an Agent opening a shared draft can request a current reference image before playback.
function openSharedDraft(app: Awaited<ReturnType<typeof browserWorkbench>>, step: Step) {
  const script = scriptOf(step);
  app.emit('load-script', script);
  app.emit('session-state', {
    sessionId: 'owned-ui-contract', revision: 2, connected: true, connectedPort: 9123, mode: 'idle', script,
    targets: [{ id: 'main', type: 'page', title: '独立主业务窗口 · 受控测试' }, { id: 'nested', type: 'webview', title: identity }],
  });
}

// The fixture places each 80 × 40 button at a known position. Allow room for the stroke,
// but reject a second marking on another button, including the one in the shadow root.
function checkRegion(before: PNG, marked: PNG, point: { x: number; y: number }) {
  expect([marked.width, marked.height]).toEqual([320, 200]);
  const topEdge = (point.y * marked.width + point.x) * 4;
  expect(marked.data.readUInt32BE(topEdge)).not.toBe(before.data.readUInt32BE(topEdge));
  let outside = 0;
  for (let y = 0; y < marked.height; y++) for (let x = 0; x < marked.width; x++) {
    if (x >= point.x - 44 && x < point.x + 44 && y >= point.y - 4 && y < point.y + 44) continue;
    const offset = (y * marked.width + x) * 4;
    if (marked.data.readUInt32BE(offset) !== before.data.readUInt32BE(offset)) outside++;
  }
  expect(outside, 'changed pixels outside the chosen button and its border').toBe(0);
}

(browserLive ? describe : describe.skip)('independent Agent sequence native editing and real screenshot-region evidence', () => {
  it.each([false, true])('native pointer drag %s-running preserves the appropriate exported order', async running => {
    const app = await browserWorkbench(browser, 1500, 1000); cleanups.push(app.close);
    await browserImport(app.page, script([wait('A'), wait('B'), wait('C')]));
    if (running) { app.holdPlayback(); await app.page.locator('[data-action="run-all"]').click(); await vi.waitFor(() => expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(1)); }
    await drag(app.page, 'C', 'A');
    const exported = await browserExport(app.page);
    await browserEvidence(app.page, `drag-${running ? 'running' : 'idle'}`, { exported, methods: app.requests.map(request => request.method) });
    if (running) app.releasePlayback();
    expect(exported.steps.map((step: Step) => step.id)).toEqual(running ? ['A', 'B', 'C'] : ['C', 'A', 'B']);
  }, 20_000);

  it('inserts and configures a wait after the selected leaf with visible insertion context', async () => {
    const app = await browserWorkbench(browser, 1500, 1000); cleanups.push(app.close);
    await browserImport(app.page, script([wait('A'), wait('B')])); await app.page.locator('[data-cfg-node="A"]').click();
    await app.page.locator('[data-action="insert"]').click();
    expect.soft(await app.page.locator('[data-insert-wrap]').innerText()).toMatch(/所选.*之后|选中.*之后/);
    await app.page.locator('[data-insert-type="wait"]').click(); await app.page.locator('[data-edit-field="params.durationMs"]').fill('77'); await app.page.locator('[data-action="save-edit"]').click();
    const exported = await browserExport(app.page); const inserted = exported.steps.find((step: Step) => !['A', 'B'].includes(step.id));
    expect(inserted).toBeTruthy(); expect(inserted.params.durationMs).toBe(77);
    expect(exported.steps.map((step: Step) => step.id)).toEqual(['A', inserted.id, 'B']);
    await browserEvidence(app.page, 'insert-after-leaf', exported);
  }, 20_000);

  it('inserts configured conditions after a nested leaf in the same branch without a third branch or unrelated loss', async () => {
    const app = await browserWorkbench(browser, 1500, 1000); cleanups.push(app.close);
    const tree: Step = { id: 'branch', type: 'repeat', source: 'agent', control: { kind: 'if', condition: { kind: 'exists', locator: { css: '#ready' } } }, children: [{ id: 'true-branch', type: 'repeat', source: 'agent', control: { kind: 'sequence', name: 'True' }, children: [wait('A'), wait('B')] }, { id: 'else-branch', type: 'repeat', source: 'agent', control: { kind: 'sequence', name: 'False' }, children: [wait('C')] }] };
    await browserImport(app.page, script([tree])); await app.page.locator('[data-cfg-node="A"]').click(); await app.page.locator('[data-action="insert"]').click();
    await app.page.locator('[data-insert-type="waitUntil"]').click(); await app.page.locator('[data-edit-field="assertion.kind"]').selectOption('textContains'); await app.page.locator('[data-edit-field="assertion.value"]').fill('内嵌新增条件'); await app.page.locator('[data-edit-field="params.timeoutMs"]').fill('2424'); await app.page.locator('[data-action="save-edit"]').click();
    const exported = await browserExport(app.page); const saved = exported.steps[0];
    expect.soft(exported.steps).toHaveLength(1); expect(saved.children).toHaveLength(2);
    const branch = saved.children[0].children; const inserted = branch.find((step: Step) => !['A', 'B'].includes(step.id));
    expect.soft(inserted).toBeTruthy();
    if (inserted) { expect(branch.map((step: Step) => step.id)).toEqual(['A', inserted.id, 'B']); expect(inserted.params).toMatchObject({ timeoutMs: 2424, assertion: { kind: 'textContains', value: '内嵌新增条件' } }); }
    expect(saved.children[1]).toEqual(tree.children![1]); await browserEvidence(app.page, 'insert-nested', exported);
  }, 20_000);

  it('shows no failure scene on public boot or clear when no run has failed', async () => {
    const app = await browserWorkbench(browser); cleanups.push(app.close);
    expect.soft(await app.page.locator('[data-stage]').innerText()).not.toMatch(/本次失败|失败现场/);
    await browserImport(app.page, script([wait('A')]));
    const accepted = app.page.waitForEvent('dialog').then(dialog => dialog.accept()); await app.page.locator('[data-action="clear"]').click(); await accepted;
    expect(await app.page.locator('[data-cfg-node]').count()).toBe(0);
    expect.soft(await app.page.locator('[data-stage]').innerText()).not.toMatch(/本次失败|失败现场/);
    await browserEvidence(app.page, 'empty-not-failure');
  }, 20_000);

  it.each(['css', 'xpath', 'shadow', 'expect-wins'])('embeds the correct %s region into the displayed actual PNG and never repositions a cached historical image', async variant => {
    const target = await targetFixture();
    const locator = variant === 'xpath' ? { xpath: '//*[@id="second"]' } : { css: variant === 'shadow' ? '#shadow-button' : variant === 'expect-wins' ? '#second' : '#first' };
    const point = variant === 'shadow' ? { x: 70, y: 120 } : { x: variant === 'css' ? 70 : 210, y: 30 };
    const before = PNG.sync.read(await target.page.screenshot());
    const app = await browserWorkbench(browser, 1280, 800, 2, target.capture, target.locate); cleanups.push(app.close);
    const step: Step = variant === 'expect-wins'
      ? { id: 'pixel-step', type: 'assert', source: 'agent', target: 'nested', locator: { css: '#first' }, expect: { kind: 'visible', locator } }
      : variant === 'xpath' ? { id: 'pixel-step', type: 'waitUntil', source: 'agent', target: 'nested', params: { timeoutMs: 1000, assertion: { kind: 'visible', locator } } }
      : { id: 'pixel-step', type: 'click', source: 'agent', target: 'nested', locator };
    openSharedDraft(app, step);
    await app.page.locator('[data-cfg-node="pixel-step"]').click();
    const image = app.page.locator('[data-stage] img'); await image.waitFor();
    await image.evaluate(element => (element as HTMLImageElement).decode());
    const src = (await image.getAttribute('src'))!;
    expect(src).toMatch(/^data:image\/png;base64,/);
    const marked = PNG.sync.read(Buffer.from(src.split(',')[1], 'base64'));
    expect.soft(target.captures[0]?.options).toEqual({ target: 'nested', highlight: locator });
    expect.soft(target.captures[0]?.painted).toMatchObject({ ok: true, via: variant === 'xpath' ? 'xpath' : 'css' });
    checkRegion(before, marked, point);
    const calls = target.captures.length;
    await target.page.evaluate(() => { document.getElementById('first')!.style.left = '220px'; document.getElementById('second')!.style.top = '140px'; });
    await app.page.locator('[data-cfg-node="pixel-step"]').click();
    expect(await image.getAttribute('src')).toBe(src); expect(target.captures).toHaveLength(calls);
    const offset = (point.y * marked.width + point.x) * 4;
    await browserEvidence(app.page, `highlight-${variant}`, {
      locator, point, base: before.data.readUInt32BE(offset), marked: marked.data.readUInt32BE(offset), captures: target.captures,
    });
  }, 20_000);

  it('renders the actual failed condition element at the correct scaled screenshot coordinates', async () => {
    const target = await targetFixture();
    const app = await browserWorkbench(browser, 1280, 800, 2, target.capture, target.locate); cleanups.push(app.close);
    app.setPlaybackResult({ ok: false, failedStepId: 'condition-failed', error: 'Owned visible condition failed' });
    openSharedDraft(app, { id: 'condition-failed', type: 'waitUntil', source: 'agent', target: 'nested', params: { timeoutMs: 1, assertion: { kind: 'visible', locator: { css: '#first' } } } });
    await vi.waitFor(() => expect(target.captures).toHaveLength(1));
    expect(target.captures[0].painted).toMatchObject({ ok: true, via: 'css' });
    expect(app.requests.filter(r => r.method === 'captureStepShot').map(r => r.args))
      .toEqual([[{ target: 'nested', highlight: { css: '#first' } }]]);
    const start = app.requests.length;
    await app.page.locator('[data-action="run-all"]').click();
    await app.page.locator('[data-cfg-node="condition-failed"][data-cfg-status="fail"]').waitFor();
    await app.page.locator('[data-stage][data-failure-capture="ready"]').waitFor();
    await app.page.locator('[data-stage] img').waitFor();
    await app.page.locator('[data-stage] img').evaluate(async image => (image as HTMLImageElement).decode());
    const measured = await app.page.evaluate(() => {
      const image = document.querySelector<HTMLImageElement>('[data-stage] img')!; const box = image.getBoundingClientRect(); const scale = Math.min(box.width / 320, box.height / 200);
      const overlay = document.querySelector('.ui-shell-highlight.is-fail')?.getBoundingClientRect();
      return { expected: { left: box.left + (box.width - 320 * scale) / 2 + 30 * scale, top: box.top + (box.height - 200 * scale) / 2 + 30 * scale, width: 80 * scale, height: 40 * scale }, actual: overlay ? { left: overlay.left, top: overlay.top, width: overlay.width, height: overlay.height } : undefined };
    });
    await browserEvidence(app.page, 'failed-condition-pixels', { measured, requests: app.requests });
    const failure = app.requests.slice(start);
    const scene = failure.filter(r => r.method === 'screenshot');
    expect(scene).toHaveLength(1);
    expect(scene[0].args[0]?.highlight).toBeUndefined();
    expect(failure.filter(r => r.method === 'locateVisual')).toEqual([]);
    const regions = failure.filter(r => r.method === 'locateHighlight');
    expect(regions.length).toBeGreaterThan(0);
    for (const region of regions) expect(region.args).toEqual([{ css: '#first' }]);
    expect(await app.page.locator('[data-stage] [data-highlight]').count()).toBe(1);
    expect(measured.actual).toBeTruthy();
    if (measured.actual) for (const key of ['left', 'top', 'width', 'height'] as const) expect(Math.abs(measured.actual[key] - measured.expected[key])).toBeLessThanOrEqual(2);
  }, 20_000);
});
