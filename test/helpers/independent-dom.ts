import { createRequire } from 'node:module';
import { vi } from 'vitest';

const { JSDOM } = createRequire(import.meta.url)('jsdom') as { JSDOM: new (html: string, opts: unknown) => any };

/** A rendered DOM with explicit geometry; it models controls, not a real Electron process. */
export function independentDom(html: string, url = 'http://127.0.0.1:5340/') {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', { configurable: true, value: () => ({ x: 10, y: 10, left: 10, top: 10, right: 170, bottom: 42, width: 160, height: 32, toJSON() {} }) });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', { configurable: true, value: () => [{ width: 160, height: 32 }] });
  return dom;
}

export function exposeIndependentDom(dom: ReturnType<typeof independentDom>) {
  for (const key of ['window', 'document', 'navigator', 'location', 'HTMLElement', 'Element', 'Node', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLAnchorElement', 'Event', 'MouseEvent', 'CustomEvent', 'getComputedStyle', 'File', 'FileReader']) vi.stubGlobal(key, key === 'getComputedStyle' ? dom.window.getComputedStyle.bind(dom.window) : dom.window[key]);
  vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
  vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
  dom.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  dom.window.HTMLCanvasElement.prototype.getContext = () => null;
  Object.defineProperty(dom.window.document, 'readyState', { configurable: true, value: 'complete' });
}
