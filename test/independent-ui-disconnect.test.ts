import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exposeIndependentDom, independentDom } from './helpers/independent-dom';

type Request = { id: number; method: string; args: any[] };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function bootOverRealWs() {
  vi.resetModules();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No owned test WS endpoint');
  const dom = independentDom('<div id="app"></div>', `http://127.0.0.1:${address.port}/?live=1&cdp=9123`);
  exposeIndependentDom(dom);
  vi.spyOn(dom.window.HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(dom.window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const downloads: Blob[] = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => { downloads.push(blob as Blob); return 'blob:independent-download'; });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const clients: WebSocket[] = [];
  class OwnedClient extends WebSocket { constructor(url: string) { super(url); clients.push(this); } }
  vi.stubGlobal('WebSocket', OwnedClient);
  const requests: Request[] = [];
  const held: Array<{ request: Request; socket: WebSocket }> = [];
  let holdStop = false;
  const targets = [{ id: 'main', type: 'page', title: 'Controlled app' }];
  let state: any = { sessionId: 'independent-disconnect', revision: 1, connected: true, connectedPort: 9123, mode: 'idle', targets, script: { schema: 'electron-auto-test/step/v1', app: { name: 'Controlled' }, steps: [] } };
  const reply = (socket: WebSocket, request: Request, result?: unknown) => socket.send(JSON.stringify({ id: request.id, ok: true, result }));
  const emit = (event: string, data: unknown) => server.clients.forEach(socket => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'event', event, data })); });
  const publish = (patch: any) => { state = { ...state, ...patch, revision: state.revision + 1 }; emit('session-state', state); };
  server.on('connection', socket => {
    socket.send(JSON.stringify({ type: 'event', event: 'session-state', data: state }));
    socket.on('message', raw => {
      const request = JSON.parse(raw.toString()) as Request; requests.push(request);
      if (request.method === 'stopRecording' && holdStop) { held.push({ request, socket }); return; }
      let result: unknown;
      if (request.method === 'listTargets') result = targets;
      if (request.method === 'session.state') result = state;
      if (request.method === 'startRecording') publish({ mode: 'recording' });
      if (request.method === 'stopRecording') { publish({ mode: 'idle' }); result = []; }
      if (request.method === 'startPick') publish({ mode: 'picking' });
      if (request.method === 'cancelPick') publish({ mode: 'idle' });
      if (request.method === 'screenshot' || request.method === 'captureStepShot')
        result = { __base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1sAAAAASUVORK5CYII=' };
      if (request.method === 'locateVisual' || request.method === 'locateHighlight')
        result = { x: 1, y: 1, width: 20, height: 20, visible: true, inViewport: true };
      reply(socket, request, result);
    });
  });
  const releaseStop = (events: unknown[]) => { for (const item of held.splice(0)) if (item.socket.readyState === WebSocket.OPEN) reply(item.socket, item.request, events); };
  cleanups.push(async () => {
    releaseStop([]); await new Promise(resolve => setTimeout(resolve, 20));
    for (const client of clients) client.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    dom.window.close();
  });
  await import('../src/ui/app');
  const button = (action: string) => document.querySelector(`[data-action="${action}"]`) as HTMLButtonElement;
  const click = (action: string) => { const control = button(action); if (!control || control.disabled) throw new Error(`Native ${action} control unavailable`); control.click(); };
  await vi.waitFor(() => expect(button('toggle-record')?.disabled).toBe(false));
  const recording = (testId: string, value: string) => emit('recording', { type: 'fill', target: 'main', locator: { name: testId, testId }, params: { value } });
  const exported = async () => {
    const count = downloads.length; click('export');
    await vi.waitFor(() => expect(downloads.length).toBeGreaterThan(count));
    return JSON.parse(await downloads[count].text());
  };
  const disconnect = () => publish({ connected: false, targets: [], mode: 'idle' });
  const reconnect = () => publish({ connected: true, targets, mode: 'idle' });
  return { button, click, requests, recording, exported, disconnect, reconnect, publish, releaseStop, holdStop: () => { holdStop = true; }, held };
}

describe('independent real app.boot and WS CDP-disconnect UI lifecycle', () => {
  it('exports a received real-time draft through the native control before any disconnect', async () => {
    const app = await bootOverRealWs(); app.click('toggle-record');
    await vi.waitFor(() => expect(app.button('toggle-record').getAttribute('data-recording')).toBe('true'));
    const start = app.requests.length;
    app.recording('received-draft', 'draft before disconnect');
    await vi.waitFor(() => expect(document.querySelector('[data-cfg-node]')).toBeTruthy());
    const script = await app.exported();
    expect(script.steps).toHaveLength(1);
    expect(script.steps[0]).toMatchObject({ locator: { testId: 'received-draft' }, params: { value: 'draft before disconnect' } });
    expect(app.requests.slice(start).filter(r => ['screenshot', 'captureStepShot'].includes(r.method))).toMatchObject([
      { method: 'captureStepShot', args: [{ target: 'main', highlight: { testId: 'received-draft' } }] },
    ]);
  });

  it('exits recording on CDP disconnect, preserves received draft and reports the incomplete tail', async () => {
    const app = await bootOverRealWs(); app.click('toggle-record');
    await vi.waitFor(() => expect(app.button('toggle-record').getAttribute('data-recording')).toBe('true'));
    app.recording('received-draft', 'draft before disconnect');
    await vi.waitFor(() => expect(document.querySelector('[data-cfg-node]')).toBeTruthy());
    app.disconnect();
    await vi.waitFor(() => expect(app.button('toggle-record').getAttribute('data-recording')).toBe('false'));
    expect(app.button('toggle-record').disabled).toBe(true);
    expect(document.querySelector('[data-recording-banner]')).toBeNull();
    expect(document.body.textContent).toMatch(/录制.*(未完整|不完整|尾部|未取回)|(?:未完整|不完整|尾部|未取回).*录制/);
    const script = await app.exported();
    expect(script.steps).toHaveLength(1); expect(script.steps[0]).toMatchObject({ locator: { testId: 'received-draft' }, params: { value: 'draft before disconnect' } });
  });

  it('exits native pick mode on CDP disconnect and permits a fresh pick after explicit reconnect', async () => {
    const app = await bootOverRealWs(); app.click('insert');
    (document.querySelector('[data-insert-type="assert"]') as HTMLButtonElement).click();
    const kind = document.querySelector('[data-edit-field="assertion.kind"]') as HTMLSelectElement;
    kind.value = 'visible'; kind.dispatchEvent(new Event('change', { bubbles: true }));
    app.click('pick');
    await vi.waitFor(() => expect(document.querySelector('[data-pick-mode]')).toBeTruthy());
    app.disconnect();
    await vi.waitFor(() => expect(document.querySelector('[data-pick-mode]')).toBeNull());
    expect(document.querySelector('[data-action="cancel-pick"]')).toBeNull();
    expect(app.button('pick').disabled).toBe(true);
    app.reconnect(); await vi.waitFor(() => expect(app.button('pick').disabled).toBe(false));
    app.click('pick');
    await vi.waitFor(() => expect(app.requests.filter(request => request.method === 'startPick')).toHaveLength(2));
    expect(document.querySelector('[data-pick-mode]')).toBeTruthy();
  });

  it('ignores an old stop reply after disconnect and a fresh recording, retaining the new subscription and draft', async () => {
    const app = await bootOverRealWs(); app.click('toggle-record');
    await vi.waitFor(() => expect(app.button('toggle-record').getAttribute('data-recording')).toBe('true'));
    app.recording('received-draft', 'draft before disconnect');
    await vi.waitFor(() => expect(document.querySelector('[data-cfg-node]')).toBeTruthy());
    app.holdStop(); app.click('toggle-record'); await vi.waitFor(() => expect(app.held).toHaveLength(1));
    app.disconnect(); await new Promise(resolve => setTimeout(resolve, 20)); app.reconnect();
    await vi.waitFor(() => expect(app.button('toggle-record').disabled).toBe(false));
    app.click('toggle-record');
    await vi.waitFor(() => expect(app.requests.filter(request => request.method === 'startRecording')).toHaveLength(2));
    app.recording('new-one', 'new draft one');
    app.releaseStop([{ type: 'click', target: 'main', locator: { testId: 'stale-history', name: 'stale-history' } }]);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(app.button('toggle-record').getAttribute('data-recording')).toBe('true');
    app.recording('new-two', 'new draft two');
    await vi.waitFor(() => expect(document.querySelectorAll('[data-cfg-node]')).toHaveLength(3));
    const script = await app.exported();
    expect(script.steps.map((step: any) => step.locator?.testId)).toEqual(['received-draft', 'new-one', 'new-two']);
    expect(document.querySelector('[data-recording-banner]')).toBeTruthy();
  });
});
