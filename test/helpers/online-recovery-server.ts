import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { expect, onTestFinished, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { Script } from '../../src/types/step';
import { exposeIndependentDom, independentDom } from './independent-dom';

type Snapshot = {
  sessionId?: string; revision: number; connected: boolean; connectedPort?: number;
  mode: string; targets: { type: string; id: string; title: string }[]; script: Script; run?: object;
};
type Request = { id: number; method: string; args?: unknown[] };

// Only the workbench service is simulated. The page boots with its own WsKernel
// and RpcClient, and only frames received by the server count as deliveries.
export async function recoveryServer(initial: Snapshot, startup?: { cdpPort: number; connectError: string }) {
  vi.resetModules();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/kernel-ws' });
  const clients: WebSocket[] = [];
  const deliveries: Array<Request & { connection: number }> = [];
  const held = new Map<string, Array<() => void>>();
  let dom: ReturnType<typeof independentDom>;
  onTestFinished(async () => {
    try {
      dom?.window.close();
      for (const client of clients) if (client.readyState !== WebSocket.CLOSED) client.terminate();
      for (const peer of server.clients) peer.terminate();
      // An assertion may have failed before a reply was released.
      for (const replies of held.values()) replies.length = 0;
      held.clear();
      await new Promise<void>(resolve => server.close(() => resolve()));
    } finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  dom = independentDom('<div id="app"></div>', `http://127.0.0.1:${address.port}/?live=1&cdp=${startup?.cdpPort ?? initial.connectedPort}`);
  exposeIndependentDom(dom);
  class ObservedSocket extends WebSocket {
    constructor(url: string) { super(url); clients.push(this); }
  }
  vi.stubGlobal('WebSocket', ObservedSocket);
  const downloads: Blob[] = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
    downloads.push(blob as Blob);
    return 'blob:owned-recovery-download';
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(dom.window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

  let state = initial;
  let connections = 0;
  let refuseNext = false;
  let connectError = startup?.connectError;
  function hold(method: string) {
    const replies: Array<() => void> = [];
    held.set(method, replies);
    return () => { held.delete(method); for (const reply of replies.splice(0)) reply(); };
  }
  function emit(event: string, data: unknown) {
    for (const peer of server.clients) {
      if (peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify({ type: 'event', event, data }));
    }
  }
  function update(patch: Partial<Snapshot>) {
    state = { ...state, revision: state.revision + 1, ...patch };
  }
  function publish(patch: Partial<Snapshot>) {
    update(patch);
    emit('session-state', state);
  }
  server.on('connection', peer => {
    const connection = ++connections;
    peer.on('message', raw => {
      const request = JSON.parse(String(raw)) as Request;
      deliveries.push({ ...request, connection });
      const answer = () => {
        if (peer.readyState !== WebSocket.OPEN) return;
        const { id, method, args } = request;
        let result: unknown;
        if (method === 'session.state') result = state;
        if (method === 'listTargets' || method === 'refreshTargets') result = state.targets;
        if (method === 'screenshot' || method === 'captureStepShot') result = { __base64: initial.script.shots!.open.split(',')[1] };
        if (method === 'locateVisual' || method === 'locateHighlight') result = { x: 0, y: 0, width: 2, height: 1, visible: true, inViewport: true };
        if (method === 'connect') {
          if (connectError) {
            peer.send(JSON.stringify({ id, ok: false, error: connectError }));
            return;
          }
          const options = args?.[0] as { port?: number } | undefined;
          publish({ connected: true, connectedPort: options?.port ?? state.connectedPort, targets: initial.targets });
        }
        if (method === 'playback') result = { ok: true };
        if (method === 'startRecording') publish({ mode: 'recording' });
        if (method === 'startPick') publish({ mode: 'picking' });
        peer.send(JSON.stringify({ id, ok: true, result }));
      };
      const pending = held.get(request.method);
      if (pending) pending.push(answer);
      else answer();
    });
    if (refuseNext) { refuseNext = false; peer.terminate(); return; }
    peer.send(JSON.stringify({ type: 'event', event: 'session-state', data: state }));
  });
  await import('../../src/ui/app');
  const doc: Document = dom.window.document;
  const button = (action: string) => doc.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
  const click = (action: string) => {
    const control = button(action);
    expect(control, `工作台应提供可用的 ${action} 按钮`).toBeTruthy();
    expect(control!.disabled).toBe(false);
    expect(control!.closest('[hidden], [inert], [aria-hidden="true"]')).toBeNull();
    control!.click();
  };
  const exported = async () => {
    const count = downloads.length;
    click('export');
    await vi.waitFor(() => expect(downloads).toHaveLength(count + 1));
    return JSON.parse(await downloads[count].text()) as Script;
  };
  const importDraft = (script: Script) => {
    click('import');
    const input = doc.querySelector<HTMLInputElement>('[data-import-file]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [{ name: 'orders.json', text: async () => JSON.stringify(script) }] });
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  };
  // 拒绝恢复时网页可能在收到前一帧后主动关闭连接，正常关闭与 pong
  // 都表示这条连接不会再带来更早的请求。异常断开和无回应仍需报错。
  function roundTrip(peer: WebSocket) {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('工作台测试连接等待 pong 或正常关闭超时')), 3000);
      function finish(error?: unknown) {
        clearTimeout(timer);
        peer.off('pong', pong);
        peer.off('close', closed);
        peer.off('error', finish);
        if (error === undefined) resolve();
        else reject(error);
      }
      function pong() { finish(); }
      function closed(code: number) {
        if (code === 1000 || code === 1001 || code === 1005) finish();
        else finish(new Error('工作台测试连接意外断开，关闭码 ' + code));
      }
      peer.once('pong', pong);
      peer.once('close', closed);
      peer.once('error', finish);
      try { peer.ping(undefined, false, error => { if (error) finish(error); }); }
      catch (error) { finish(error); }
    });
  }
  async function flush() {
    await Promise.all([...server.clients].filter(peer => peer.readyState === WebSocket.OPEN).map(roundTrip));
    await setImmediate();
  }
  return {
    doc, button, click, exported, importDraft, deliveries, clients, publish, update, emit, hold, flush,
    active: () => server.clients.size,
    replaceSessionId(sessionId: string) { state = { ...state, sessionId }; },
    refuseNextConnection() { refuseNext = true; },
    failConnect(reason?: string) { connectError = reason; },
    late(event: string, data: unknown) {
      clients[0].emit('message', Buffer.from(JSON.stringify({ type: 'event', event, data })), false);
    },
  };
}
