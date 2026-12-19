import { EventEmitter } from 'node:events';
import { chromium, type Browser } from 'playwright';
import { vi } from 'vitest';

const realFetch = globalThis.fetch;

/** Prepare the connection boundary while leaving adapter.connect and target identity binding real. */
export function prepareTransportConnection(evaluate?: (expression: string) => Promise<unknown>): void {
  let connected = true;
  const page = {
    url: () => 'https://controlled.fixture.invalid/', title: async () => 'Controlled', isClosed: () => false,
    context: () => context,
    // These transport tests stub business actions; renderer layout is outside their oracle.
    evaluate: evaluate ?? (async () => undefined),
    screenshot: async () => Buffer.from('controlled transport scene'),
  };
  const context = {
    pages: () => [page],
    newCDPSession: async (candidate: unknown) => {
      if (candidate !== page) throw new Error('Transport fixture attempted to bind another Page');
      return {
        send: async (method: string) => {
          if (method !== 'Target.getTargetInfo') throw new Error(`Unexpected transport fixture CDP method ${method}`);
          return { targetInfo: { targetId: 'main', type: 'page' } };
        },
        detach: async () => undefined,
      };
    },
  };
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context], isConnected: () => connected,
    newBrowserCDPSession: async () => ({
      send: async (method: string) => {
        if (method !== 'Target.getTargets') throw new Error(`Unexpected Browser CDP method ${method}`);
        return { targetInfos: [{ targetId: 'main', type: 'page', title: await page.title(), url: page.url() }] };
      },
      detach: async () => undefined,
    }),
    close: async () => { connected = false; browser.emit('disconnected'); },
  });
  // Each harness consumes one physical connection; nested CLI calls use the real same-port fast path.
  vi.spyOn(chromium, 'connectOverCDP').mockResolvedValueOnce(browser as unknown as Browser);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'http://127.0.0.1:9222/json') {
      return new Response(JSON.stringify([{ id: 'main', type: 'page', title: 'Controlled', url: page.url() }]), { headers: { 'content-type': 'application/json' } });
    }
    // Workbench discovery still exercises the actual owned HTTP server.
    return realFetch(input, init);
  });
}
