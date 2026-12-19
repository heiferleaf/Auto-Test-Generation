import { EventEmitter } from 'node:events';
import { chromium, type Browser } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('CDP adapter through the public connection and selection interface', () => {
  it('enumerates a page and child frame, then evaluates only in the selected target', async () => {
    const mainFrame = {};
    const child = { name: () => 'Settings', evaluate: vi.fn(async () => 'settings document') };
    const page = {
      mainFrame: () => mainFrame, frames: () => [mainFrame, child],
      title: async () => 'Main', evaluate: vi.fn(async () => 'main document'),
    };
    const browser = Object.assign(new EventEmitter(), {
      isConnected: () => true, contexts: () => [{ pages: () => [page] }], close: vi.fn(async () => {}),
    });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);
    // No native target list is available in this transport. The adapter must enumerate the frame tree.
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));
    const adapter = new PlaywrightCdpAdapter();
    try {
      await adapter.connect({ port: 9432 });
      const targets = adapter.listTargets();
      expect(targets.map(target => [target.type, target.title])).toEqual([['page', 'Main'], ['webview', 'Settings']]);
      expect(await adapter.eval('document.title')).toBe('main document');
      adapter.selectTarget(targets[1].id);
      expect(await adapter.eval('document.title')).toBe('settings document');
      expect(page.evaluate).toHaveBeenCalledTimes(1);
      expect(child.evaluate).toHaveBeenCalledTimes(1);
    } finally { await adapter.disconnect(); }
  });
});

it.skipIf(process.env.CODEBUDDY_LIVE !== '1')('lists a page from the configured CodeBuddy CDP endpoint', async () => {
  const adapter = new PlaywrightCdpAdapter();
  try {
    await adapter.connect({ port: Number(process.env.CDP_PORT ?? 9222) });
    expect(adapter.listTargets().some(target => target.type === 'page')).toBe(true);
  } finally { await adapter.disconnect(); }
});