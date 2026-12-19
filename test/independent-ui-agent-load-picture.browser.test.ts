import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Browser } from 'playwright';
import { browserEvidence, browserLive, browserWorkbench, launchContractBrowser } from './helpers/independent-ui-browser';
import { browserExport, identity } from './helpers/independent-ui-contract';

let browser: Browser;
beforeAll(async () => { if (browserLive) browser = await launchContractBrowser(); });
afterAll(async () => { await browser?.close(); });
(browserLive ? describe : describe.skip)('independent Agent shared loadScript picture lifecycle', () => {
  it('displays and exports the real image after load-script plus the same-draft session snapshot', async () => {
    const targetContext = await browser.newContext({ viewport: { width: 320, height: 200 } });
    const target = await targetContext.newPage();
    await target.setContent('<body style="margin:0;background:#14354a"><input id="agent-field" value="AGENT-ONLY-4729" style="position:absolute;left:30px;top:40px;width:240px;height:50px"></body>');
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let captures = 0;
    const app = await browserWorkbench(browser, 1280, 800, 2, async () => { captures++; await gate; return target.screenshot(); });
    try {
      const script = { schema: 'electron-auto-test/step/v1', app: { name: 'Agent generated' }, steps: [{ id: 'agent-load-only', type: 'fill', source: 'agent', target: 'nested', locator: { css: '#agent-field', name: 'Agent专用输入框' }, params: { value: 'AGENT-ONLY-4729' } }] };
      app.emit('load-script', script);
      app.emit('session-state', { sessionId: 'owned-ui-contract', revision: 2, connected: true, connectedPort: 9123, mode: 'idle', targets: [{ id: 'main', type: 'page', title: '独立主业务窗口 · 受控测试' }, { id: 'nested', type: 'webview', title: identity }], script });
      await app.page.locator('[data-cfg-node="agent-load-only"]').waitFor();
      await app.page.locator('[data-cfg-node="agent-load-only"]').click();
      await vi.waitFor(() => expect(captures).toBeGreaterThanOrEqual(1)); release();
      const image = app.page.locator('[data-stage] img');
      try { await image.waitFor({ timeout: 3000 }); }
      catch (error) { await browserEvidence(app.page, 'agent-load-missing-picture', { captures, stage: await app.page.locator('[data-stage]').innerText(), requests: app.requests }); throw error; }
      const size = await image.evaluate(async element => { const image = element as HTMLImageElement; await image.decode(); return { width: image.naturalWidth, height: image.naturalHeight }; });
      expect(size).toEqual({ width: 320, height: 200 });
      const displayed = await image.getAttribute('src'); const exported = await browserExport(app.page);
      expect(exported.steps[0].params.value).toBe('AGENT-ONLY-4729');
      expect(exported.shots['agent-load-only']).toBe(displayed);
      await browserEvidence(app.page, 'agent-load-picture', { captures, size, exported });
    } finally { release(); await app.close(); await targetContext.close(); }
  }, 20_000);
});
