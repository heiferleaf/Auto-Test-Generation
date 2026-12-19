import { EventEmitter } from 'node:events';
import { chromium, type Browser } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { independentDom } from './helpers/independent-dom';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('CDP adapter through the public connection and selection interface', () => {
  it('enumerates a page and child frame, then evaluates only in the selected target', async () => {
    const { window } = independentDom('<title>Main</title><iframe name="Settings"></iframe>');
    const iframe: HTMLIFrameElement = window.document.querySelector('iframe');
    iframe.contentDocument!.title = 'Settings';
    const mainFrame = {};
    const frames = [mainFrame];
    const page = {
      isClosed: () => false, mainFrame: () => mainFrame, frames: () => frames,
      title: async () => window.document.title, evaluate: vi.fn(async (source: string) => window.eval(source)),
    };
    const child = {
      name: () => iframe.name, page: () => page, isDetached: () => !iframe.isConnected,
      frameElement: async () => ({
        evaluate: async (read: (element: HTMLIFrameElement) => unknown) => window.eval('(' + read.toString() + ')')(iframe),
        dispose: async () => {},
      }),
      // Run the access check against the embedded document. Only user evaluations count below.
      locator: (selector: string) => ({
        evaluate: async (read: (element: Element) => unknown) => read(iframe.contentDocument!.querySelector(selector)!),
      }),
      evaluate: vi.fn(async (source: string) => iframe.contentDocument!.defaultView!.eval(source)),
    };
    frames.push(child);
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
      // Keep the discovery labels distinct from the document contents read at execution time.
      window.document.title = 'main document';
      iframe.contentDocument!.title = 'settings document';
      expect(await adapter.eval('document.title')).toBe('main document');
      expect(child.evaluate).not.toHaveBeenCalled();
      adapter.selectTarget(targets[1].id);
      expect(await adapter.eval('document.title')).toBe('settings document');
      expect(page.evaluate).toHaveBeenCalledTimes(1);
      expect(child.evaluate).toHaveBeenCalledTimes(1);
    } finally {
      try { await adapter.disconnect(); } finally { window.close(); }
    }
  });
});

it.skipIf(process.env.CODEBUDDY_LIVE !== '1')('lists a page from the configured CodeBuddy CDP endpoint', async () => {
  const adapter = new PlaywrightCdpAdapter();
  try {
    await adapter.connect({ port: Number(process.env.CDP_PORT ?? 9222) });
    expect(adapter.listTargets().some(target => target.type === 'page')).toBe(true);
  } finally { await adapter.disconnect(); }
});
