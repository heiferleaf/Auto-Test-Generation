import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { browserEvidence, browserLive, browserWorkbench, launchContractBrowser } from './helpers/independent-ui-browser';
import { browserExport, browserImport } from './helpers/independent-ui-contract';

let browser: Browser;
beforeAll(async () => { if (browserLive) browser = await launchContractBrowser(); });
afterAll(async () => { await browser?.close(); });
(browserLive ? describe : describe.skip)('independent native drag gesture termination', () => {
  it.each(['before', 'after'])('shows the actual %s drop line and exports the same native pointer destination', async side => {
    const app = await browserWorkbench(browser, 1500, 1000);
    try {
      await browserImport(app.page, { schema: 'electron-auto-test/step/v1', app: { name: 'Owned' }, steps: ['A', 'B', 'C'].map(id => ({ id, type: 'wait', source: 'agent', params: { durationMs: 1 } })) });
      const fromId = side === 'before' ? 'C' : 'A', toId = side === 'before' ? 'A' : 'C';
      const from = (await app.page.locator(`[data-cfg-node="${fromId}"]`).boundingBox())!, to = (await app.page.locator(`[data-cfg-node="${toId}"]`).boundingBox())!;
      const y = side === 'before' ? to.y + 3 : to.y + to.height - 3;
      await app.page.mouse.move(from.x + from.width / 2, from.y + from.height / 2); await app.page.mouse.down(); await app.page.mouse.move(to.x + to.width / 2, y, { steps: 12 });
      const line = await app.page.locator('[data-drop-line]').boundingBox(); expect(line).toBeTruthy();
      expect.soft(Math.abs(line!.y - (side === 'before' ? to.y : to.y + to.height))).toBeLessThanOrEqual(2);
      await app.page.mouse.up();
      const exported = await browserExport(app.page);
      expect(exported.steps.map((step: any) => step.id)).toEqual(side === 'before' ? ['C', 'A', 'B'] : ['B', 'C', 'A']);
      await browserEvidence(app.page, `drop-line-${side}`, { line, target: to, exported });
    } finally { await app.close(); }
  }, 20_000);

  it('lets the first new node click open editing after drag, replacement import and native selection', async () => {
    const app = await browserWorkbench(browser, 1500, 1000);
    try {
      await browserImport(app.page, { schema: 'electron-auto-test/step/v1', app: { name: 'Owned' }, steps: ['A', 'B', 'C'].map(id => ({ id, type: 'wait', source: 'agent', params: { durationMs: 1 } })) });
      const from = (await app.page.locator('[data-cfg-node="A"]').boundingBox())!, to = (await app.page.locator('[data-cfg-node="C"]').boundingBox())!;
      await app.page.mouse.move(from.x + from.width / 2, from.y + from.height / 2); await app.page.mouse.down();
      await app.page.mouse.move(to.x + to.width / 2, to.y + 3, { steps: 12 }); await app.page.mouse.up();
      await browserImport(app.page, { schema: 'electron-auto-test/step/v1', app: { name: 'Owned' }, steps: [{ id: 'editable', type: 'wait', source: 'agent', params: { durationMs: 3 } }] });
      await app.page.locator('[data-cfg-node="editable"]').click();
      await browserEvidence(app.page, 'first-click-after-drag');
      expect(await app.page.locator('[data-action="edit"]').count(), 'first node click must expose native editing, without a second click').toBe(1);
      await app.page.locator('[data-action="edit"]').click();
      expect(await app.page.locator('[data-edit-field="params.durationMs"]').inputValue()).toBe('3');
    } finally { await app.close(); }
  }, 20_000);
});
