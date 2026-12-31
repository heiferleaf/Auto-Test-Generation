import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionSnapshot } from '../src/session/shared-state';
import type { Script } from '../src/types/step';
import { exposeIndependentDom, independentDom } from './helpers/independent-dom';

const script: Script = { schema: 'electron-auto-test/step/v1', app: { name: 'controlled' }, steps: [{ id: 'save-order', type: 'click', source: 'recorded', locator: { testId: 'save-order', name: '保存订单' } }] };
const reason = '订单已保存，但确认失败 <- fixture connection closed after commit';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1sAAAAASUVORK5CYII=';
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.reverse()) await close(); cleanup.length = 0; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** The server speaks the frozen WS contract; app.boot and WsKernel remain real browser code. */
async function uiHarness(initialRun?: SessionSnapshot['run']) {
  const state: SessionSnapshot & { connectedPort?: number } = { sessionId: 'independent-ui-session', revision: 1, connected: true, connectedPort: 9244, targets: [{ id: 'main', type: 'page', title: 'Controlled orders' }], mode: 'idle', script, run: initialRun };
  const http: Server = createServer(); const wss = new WebSocketServer({ server: http, path: '/kernel-ws' });
  let listing = 0;
  const listingTitles = new WeakMap<WebSocket, string>();
  const requests: string[] = []; let effects = 0; let held: { ws: WebSocket; id: number } | undefined;
  const push = (event: string, data: unknown) => { for (const client of wss.clients) if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: 'event', event, data })); };
  const publish = () => { state.revision++; push('session-state', state); };
  wss.on('connection', ws => {
    ws.send(JSON.stringify({ type: 'event', event: 'session-state', data: state }));
    ws.on('message', raw => {
      const req = JSON.parse(String(raw)); requests.push(req.method);
      const reply = (result?: unknown) => ws.send(JSON.stringify({ id: req.id, ok: true, result }));
      if (req.method === 'connect') { publish(); reply(); }
      else if (req.method === 'listTargets' || req.method === 'refreshTargets') {
        // Only this reply carries the new title. The initial session snapshot cannot satisfy the DOM check.
        const title = `Controlled orders [${++listing}]`;
        listingTitles.set(ws, title);
        reply(state.targets.map(target => ({ ...target, title })));
      } else if (req.method === 'session.state') reply(state);
      else if (req.method === 'screenshot' || req.method === 'captureStepShot') reply({ __base64: png });
      else if (req.method === 'locateVisual' || req.method === 'locateHighlight')
        reply({ x: 1, y: 2, width: 20, height: 20, visible: true, inViewport: true });
      else if (req.method === 'playback') {
        effects++; held = { ws, id: req.id };
        state.mode = 'running'; state.run = { id: 'run-once', kind: 'script', status: 'running', steps: { 'save-order': 'running' } };
        publish(); push('step-progress', { runId: 'run-once', stepId: 'save-order', status: 'running' });
      } else reply();
    });
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { for (const client of wss.clients) client.terminate(); await new Promise<void>(resolve => wss.close(() => http.close(() => resolve()))); });
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/?live=1&cdp=9244`;
  const boot = async () => {
    vi.resetModules();
    const dom = independentDom('<!doctype html><div id="app"></div>', url); exposeIndependentDom(dom); vi.stubGlobal('WebSocket', WebSocket);
    cleanup.push(() => dom.window.close());
    // A previous window is still connected during a fresh boot. Its requests cannot prove readiness.
    const connected = once(wss, 'connection');
    await import('../src/ui/app');
    const [client] = await connected;
    const doc = dom.window.document;
    await vi.waitFor(() => {
      const title = listingTitles.get(client);
      expect(title).toBeDefined();
      expect(doc.querySelector('[data-conn-status]')?.title).toContain(title);
      expect(doc.querySelector('.ui-shell-header')?.textContent).toContain('已连接');
      expect(doc.querySelector(`[data-cfg-node="${state.script?.steps[0].id}"]`)).toBeTruthy();
      expect(doc.querySelector('[data-action="toggle-record"]')?.disabled).toBe(false);
      expect(doc.querySelector('[data-action="run-all"]')?.disabled).toBe(false);
    });
    return dom;
  };
  const finish = () => {
    const result = { ok: false, failedStepId: 'save-order', error: reason };
    state.mode = 'idle'; state.run = { id: 'run-once', kind: 'script', status: 'failed', steps: { 'save-order': 'fail' }, result, error: reason, failure: { stepId: 'save-order', pngBase64: png } };
    publish(); if (held?.ws.readyState === WebSocket.OPEN) held.ws.send(JSON.stringify({ id: held.id, ok: true, result })); held = undefined;
  };
  return { state, boot, publish, finish, requests, effects: () => effects };
}

async function expectFailedOrder(doc: Document) {
  await vi.waitFor(() => {
    expect(doc.querySelector('[data-cfg-node="save-order"]')?.getAttribute('data-cfg-status')).toBe('fail');
    expect(doc.querySelector('[data-run-notice]')?.textContent).toContain(reason);
  });
}

describe('independent app.boot shared UI recovery', () => {
  it('preserves a saved local draft through an unrelated connection-state publication', async () => {
    const h = await uiHarness();
    h.state.script = { ...script, steps: [
      { id: 'draft-input', type: 'fill', source: 'recorded', locator: { testId: 'draft-input' }, params: { value: 'server-value' } },
      { id: 'other-input', type: 'fill', source: 'recorded', locator: { testId: 'other-input' }, params: { value: 'other-value' } },
    ] };
    const dom = await h.boot(); const doc = dom.window.document;
    (doc.querySelector('[data-cfg-node="draft-input"]') as HTMLElement).click();
    (doc.querySelector('[data-action="edit"]') as HTMLButtonElement).click();
    const field = doc.querySelector('[data-edit-field="params.value"]') as HTMLInputElement;
    expect(field).toBeTruthy(); field.value = 'saved-local-draft'; field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    (doc.querySelector('[data-action="save-edit"]') as HTMLButtonElement).click();
    (doc.querySelector('[data-cfg-node="other-input"]') as HTMLElement).click();
    (doc.querySelector('[data-action="edit"]') as HTMLButtonElement).click();
    expect(doc.querySelector('[data-edit-field="params.value"]')?.value).toBe('other-value');
    expect(doc.querySelector('[data-cfg-node="draft-input"]')?.textContent).toContain('saved-local-draft');
    h.state.connected = false; h.state.connectedPort = undefined; h.state.targets = []; h.publish();
    await vi.waitFor(() => expect(doc.querySelector('.ui-shell-header')?.textContent).toContain('未连接'));
    (doc.querySelector('[data-cfg-node="draft-input"]') as HTMLElement).click();
    (doc.querySelector('[data-action="edit"]') as HTMLButtonElement).click();
    const reopened = doc.querySelector('[data-edit-field="params.value"]') as HTMLInputElement | null;
    expect(reopened?.value).toBe('saved-local-draft');
    expect(h.state.script.steps[0].params?.value).toBe('server-value'); expect(h.effects()).toBe(0);
  });

  it('shows disconnected identity during a locally started run without completing or repeating its action', async () => {
    const h = await uiHarness(); const dom = await h.boot(); const doc = dom.window.document;
    (doc.querySelector('[data-action="run-all"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(h.effects()).toBe(1));
    const { connectedPort, targets } = h.state;
    h.state.connected = false; h.state.connectedPort = undefined; h.state.targets = []; h.publish();
    try {
      await vi.waitFor(() => expect(doc.querySelector('.ui-shell-header')?.textContent).toContain('未连接'));
      expect(doc.querySelector('[data-action="run-all"]')?.disabled).toBe(true);
      expect(doc.querySelector('[data-action="toggle-record"]')?.disabled).toBe(true);
      expect(doc.querySelector('[data-cfg-node="save-order"]')?.getAttribute('data-cfg-status')).toBe('running');
      expect(h.requests.filter(method => method === 'playback')).toHaveLength(1);
    } finally { h.finish(); }
    await expectFailedOrder(doc);
    h.state.connected = true; h.state.connectedPort = connectedPort; h.state.targets = targets; h.publish();
    await vi.waitFor(() => {
      expect(doc.querySelector('.ui-shell-header')?.textContent).toContain('已连接');
      expect(doc.querySelector('[data-action="toggle-record"]')?.disabled).toBe(false);
      expect(doc.querySelector('[data-action="run-all"]')?.disabled).toBe(false);
    });
    await expectFailedOrder(doc);
    expect(h.effects()).toBe(1); expect(h.requests.filter(method => method === 'playback')).toHaveLength(1);
  });

  it('restores the same failure cause after a fresh app.boot and never resubmits the completed action', async () => {
    const h = await uiHarness(); const first = await h.boot();
    (first.window.document.querySelector('[data-action="run-all"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(h.effects()).toBe(1)); h.finish();
    await expectFailedOrder(first.window.document);
    const refreshed = await h.boot();
    await expectFailedOrder(refreshed.window.document);
    expect(h.effects()).toBe(1); expect(h.requests.filter(method => method === 'playback')).toHaveLength(1);
    expect(h.state.run?.error).toBe(reason);
  });
});
