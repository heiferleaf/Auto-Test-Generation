import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { chromium, type Browser } from 'playwright';
import { PNG } from 'pngjs';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { PlaywrightCdpAdapter, type SerializedNode } from '../src/cdp/adapter';
import { assertionHandlers, runAssertion } from '../src/executor/assert';
import { independentDom } from './helpers/independent-dom';
import { independentFrameRealm } from './helpers/independent-frame-realm';

afterEach(() => { vi.restoreAllMocks(); });

describe('生产截图及可视定位', () => {
  it('绑定目标 Page、元素或整页，画框时捕获 PNG 并在捕获后清除', async () => {
    const png = (color: string) => readFileSync(new URL(`./fixtures/independent-png/${color}-2x1-stored.png`, import.meta.url));
    const red = png('red'), blue = png('blue');
    const windows = ['a', 'b'].map(() => independentDom('<button data-testid="save">Save</button>').window);
    const calls: Array<{ id: string; mode: string; outline: boolean; fullPage?: boolean }> = [];
    const pageFor = (id: string, color: Buffer, window: typeof windows[number]) => {
      const capture = (mode: string, fullPage?: boolean) => {
        calls.push({ id, mode, outline: !!window.document.querySelector('[data-atg-highlight="true"]'), fullPage });
        return color;
      };
      return {
        id, url: () => 'https://' + id + '.invalid/', isClosed: () => false, context: () => context,
        ...independentFrameRealm(window).parent,
        screenshot: async (options: {fullPage?: boolean}) => capture('page', options.fullPage),
        getByTestId: (testId: string) => {
          expect(testId).toBe('save');
          // The sole matching button can be captured directly by a strict Playwright locator.
          const button = {
            count: async () => window.document.querySelectorAll(`[data-testid="${testId}"]`).length,
            screenshot: async () => capture('element'),
          };
          return { ...button, first: () => button };
        },
      };
    };
    const pages = [pageFor('a', red, windows[0]), pageFor('b', blue, windows[1])];
    const context = {
      pages: () => pages,
      newCDPSession: async (page: {id: string}) => ({
        send: async () => ({ targetInfo: { targetId: page.id } }), detach: async () => {},
      }),
    };
    const browser = Object.assign(new EventEmitter(), { contexts: () => [context], isConnected: () => true, close: async () => {} });
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(pages.map(p => ({ id: p.id, type: 'page', title: p.id, url: p.url() })))));
    const adapter = new PlaywrightCdpAdapter();
    try {
      await adapter.connect({ port: 39446 });
      const locator = { testId: 'save' };
      const result = await adapter.screenshot({ target: 'b', highlight: locator, fullPage: true });
      expect([...PNG.sync.read(result).data]).toEqual([0, 0, 255, 255, 0, 0, 255, 255]);
      for (const window of windows) expect(window.document.querySelector('[data-atg-highlight="true"]')).toBeNull();
      expect(await adapter.screenshot({ target: 'a', element: locator })).toEqual(red);
      expect(calls).toEqual([
        { id: 'b', mode: 'page', outline: true, fullPage: true },
        { id: 'a', mode: 'element', outline: false, fullPage: undefined },
      ]);
      const nodes: SerializedNode[] = await adapter.snapshot();
      expect(nodes.find(node => node.testId === 'save')).toMatchObject({ visible: true, rect: { x: 10, y: 10, width: 160, height: 32 } });
      expect(await adapter.locateVisual(locator)).toMatchObject({ x: 10, y: 10, width: 160, height: 32, visible: true, inViewport: true });
      expect(await runAssertion(adapter, { kind: 'elementVisibleInViewport', locator })).toEqual({ passed: true });
      expect(await runAssertion(adapter, { kind: 'elementVisibleInViewport', locator: { testId: 'absent' } })).toEqual({ passed: false });
    } finally { await adapter.disconnect(); for (const window of windows) window.close(); }
  });

  it('公开截图比较断言已注册', () => {
    expect(typeof assertionHandlers.screenshotMatches).toBe('function');
  });
});
