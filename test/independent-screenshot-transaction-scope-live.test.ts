import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ScreenshotTransactionFixture, reportJson, screenshotTransactionLive, transactionReportRoot } from './helpers/independent-screenshot-transaction';

const fixture = new ScreenshotTransactionFixture();
beforeAll(async () => { if (screenshotTransactionLive) await fixture.start(); }, 30_000);
afterAll(async () => { if (screenshotTransactionLive) await fixture.stop(); }, 15_000);

describe.runIf(screenshotTransactionLive)('independent queued screenshot target identity guard', () => {
  it('keeps the Page selected at request time when selection changes while a capture is queued', async () => {
    // Unique data URLs prevent three blank tabs from becoming an ambiguous CDP target-discovery fixture.
    await fixture.page.goto(`data:text/html;charset=utf-8,${encodeURIComponent(readFileSync(join(transactionReportRoot, 'fixture.html'), 'utf8'))}`);
    const browser = (fixture.adapter as unknown as { browser: Browser }).browser;
    const other = await browser.contexts()[0].newPage();
    await other.goto(`data:text/html;charset=utf-8,${encodeURIComponent('<title>independent-other-screenshot-target</title><style>html,body{margin:0;background:rgb(255,0,255)}</style><p>Other page has no object B</p>')}`);
    await fixture.adapter.refreshTargets();
    const otherTarget = fixture.adapter.listTargets().find(t => t.title === 'independent-other-screenshot-target');
    expect(otherTarget).toBeDefined();
    fixture.adapter.selectTarget(fixture.targetId);
    const entries = (fixture.adapter as unknown as { targets: Array<{ info: { id: string }; page?: Page }> }).targets;
    fixture.page = entries.find(t => t.info.id === fixture.targetId)!.page!;
    await fixture.page.bringToFront();
    const gate = fixture.gateFirstCapture();
    const first = fixture.adapter.screenshot();
    await gate.waitForFirst();
    const queued = fixture.adapter.screenshot({ highlight: { css: '#b' } });
    fixture.adapter.selectTarget(otherTarget!.id);
    const cancel = gate.releaseAfter();
    try {
      const [, queuedPng] = await Promise.all([first, queued]);
      const observation = await fixture.observePng('05-queued-before-target-switch', queuedPng);
      const marker = await fixture.page.evaluate(async data => {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0);
        return Array.from(context.getImageData(20, 20, 1, 1).data);
      }, queuedPng.toString('base64'));
      reportJson('05-queued-target-order', { selectedAtRequest: fixture.targetId, selectedAfterEnqueue: otherTarget!.id, calls: gate.calls, events: gate.events, marker });
      expect(observation.signature).toBe('89504e470d0a1a0a');
      expect([observation.width, observation.height]).toEqual([800, 600]);
      expect([observation.aBlue, observation.bBlue]).toEqual([0, 12]);
      expect(marker).toEqual([255, 255, 255, 255]);
      expect(gate.calls).toBe(2);
      expect(await fixture.actionCount()).toBe(0);
    } finally { cancel(); gate.restore(); }
  }, 30_000);
});
