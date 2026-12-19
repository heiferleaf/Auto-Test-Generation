import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { OwnedChrome } from './helpers/independent-rd0305-owned-chrome';

describe.skipIf(process.env.CODEBUDDY_LIVE !== '1')('CodeBuddy existing recording targets', () => {
  const adapter = new PlaywrightCdpAdapter();
  beforeAll(async () => { await adapter.connect({ port: Number(process.env.CDP_PORT ?? 9222) }); }, 30_000);
  afterAll(async () => { await adapter.disconnect(); });

  it('installs on each listed target and attributes a main-window click exactly once', async () => {
    const targets = adapter.listTargets();
    const main = targets.find(target => target.type === 'page');
    expect(main).toBeDefined();
    adapter.startRecording();
    try {
      for (const target of targets) {
        adapter.selectTarget(target.id);
        await vi.waitFor(async () => expect(await adapter.eval('!!window.__recInstalled')).toBe(true), { timeout: 6000 });
      }
      adapter.selectTarget(main!.id);
      await adapter.eval(`(() => {
        if (document.getElementById('atg-existing-target-button')) throw new Error('Fixture id already in use');
        const button = document.createElement('button'); button.id = 'atg-existing-target-button';
        button.setAttribute('aria-label', 'Existing target click'); button.textContent = 'Record click';
        document.body.appendChild(button);
      })()`);
      try {
        await adapter.click({ css: '#atg-existing-target-button' });
        const captured = await adapter.stopRecording();
        expect(captured.filter(event => event.locator?.name === 'Existing target click'))
          .toEqual([expect.objectContaining({ type: 'click', target: main!.id })]);
      } finally { await adapter.eval("document.getElementById('atg-existing-target-button')?.remove()"); }
    } finally { await adapter.stopRecording(); }
  }, 30_000);
});

// This target is created after recording starts. Chromium exposes its cross-site iframe through native CDP.
it.skipIf(process.env.DYNAMIC_WEBVIEW_LIVE !== '1')('records a click inside a newly created, cross-site iframe', async () => {
  const fixture = new OwnedChrome('dynamic-webview');
  const adapter = new PlaywrightCdpAdapter();
  try {
    await fixture.start();
    await adapter.connect({ port: fixture.port });
    const before = new Set(adapter.listTargets().map(target => target.id));
    adapter.startRecording();
    await fixture.page.waitForFunction(() => !!(window as Window & { __recInstalled?: boolean }).__recInstalled);
    const childUrl = `http://localhost:${fixture.httpPort}/late`;
    await fixture.page.evaluate(url => {
      const child = document.createElement('iframe');
      child.src = url; document.body.appendChild(child);
    }, childUrl);
    const child = fixture.page.frameLocator('iframe');
    const button = child.getByRole('button', { name: 'Save' });
    await button.waitFor();
    const raw = await (await fetch(`http://127.0.0.1:${fixture.port}/json`)).json() as { id: string; type: string; url: string }[];
    const native = raw.find(target => target.type === 'iframe' && target.url === childUrl);
    expect(native, 'the fixture must have created a distinct native target').toBeDefined();
    expect(before.has(native!.id)).toBe(false);
    await vi.waitFor(() => expect(adapter.listTargets().find(target => target.id === native!.id)?.type).toBe('webview'), { timeout: 6000 });
    // CDP can inject into an isolated JS world sharing this frame's DOM. Read readiness in the recorder world.
    adapter.selectTarget(native!.id);
    await vi.waitFor(async () => expect(await adapter.eval('!!window.__recInstalled')).toBe(true), { timeout: 6000 });
    await button.click();
    expect(await child.locator('#result').textContent()).toBe('Still pending');
    expect(await fixture.page.frame({ url: childUrl })!.evaluate(() => (window as Window & { actionCount?: number }).actionCount)).toBe(1);
    const captured = await adapter.stopRecording();
    expect(captured.filter(event => event.type === 'click')).toEqual([
      expect.objectContaining({ target: native!.id, locator: expect.objectContaining({ name: 'Save' }) }),
    ]);
  } finally {
    try { await adapter.disconnect(); } finally { await fixture.stop(); }
  }
}, 40_000);
