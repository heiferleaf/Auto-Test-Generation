import { EventEmitter } from 'node:events';
import { chromium, type Browser } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { independentDom } from './helpers/independent-dom';
import { independentFrameRealm } from './helpers/independent-frame-realm';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('CDP adapter through the public connection and selection interface', () => {
  it('enumerates a page and child frame, then evaluates only in the selected target', async () => {
    const { window } = independentDom('<title>Main</title><iframe name="Settings"></iframe>');
    const iframe: HTMLIFrameElement = window.document.querySelector('iframe');
    iframe.contentDocument!.title = 'Settings';
    const { parent: mainFrame, evaluate } = independentFrameRealm(window);
    const childRealm = independentFrameRealm(() => iframe.contentDocument!.defaultView!).parent;
    const hostAction = vi.fn();
    const childAction = vi.fn();
    window.document.addEventListener('apply-setting', hostAction);
    iframe.contentDocument!.addEventListener('apply-setting', childAction);
    const frames: object[] = [mainFrame];
    const page = {
      ...mainFrame,
      isClosed: () => false, mainFrame: () => mainFrame, frames: () => frames,
      title: async () => window.document.title,
    };
    const child = {
      ...childRealm,
      name: () => iframe.name, page: () => page, isDetached: () => !iframe.isConnected,
      parentFrame: () => mainFrame,
      frameElement: async () => ({
        evaluate: async (read: (element: HTMLIFrameElement) => unknown, arg?: unknown) => evaluate(iframe, read, arg),
        dispose: async () => {},
      }),
      // The action below is observed by each document, independent of the transport used.
      locator: (selector: string) => ({
        evaluate: async (read: (element: Element) => unknown) => read(iframe.contentDocument!.querySelector(selector)!),
      }),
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
      const apply = '(() => { document.dispatchEvent(new Event("apply-setting")); return document.title; })()';
      expect(await adapter.eval(apply)).toBe('main document');
      expect(hostAction).toHaveBeenCalledTimes(1);
      expect(childAction).not.toHaveBeenCalled();
      adapter.selectTarget(targets[1].id);
      expect(await adapter.eval(apply)).toBe('settings document');
      expect(hostAction).toHaveBeenCalledTimes(1);
      expect(childAction).toHaveBeenCalledTimes(1);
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
