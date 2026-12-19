import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { ContextFixture } from './helpers/independent-default-operation-context';

it('releases both guest exception handles after each failed receipt lookup, before disconnect', async () => {
  const fixture = new ContextFixture();
  const debuggerServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const live = new Map<string, { owner: object; group?: string }>();
  let sequence = 0;
  let evaluations = 0;
  try {
    await once(debuggerServer, 'listening');
    await fixture.start();
    const { window } = fixture.b;
    const receipt = window.document.getElementById('status') as HTMLElement;
    Object.defineProperty(window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
    const targetId = fixture.webviewId;
    const targets = await (await fetch('http://127.0.0.1:39441/json')).json() as { id: string }[];
    const webSocketDebuggerUrl = 'ws://127.0.0.1:' + (debuggerServer.address() as AddressInfo).port + '/B';
    vi.stubGlobal('fetch', async () => Response.json(targets.map(t => t.id === targetId ? { ...t, webSocketDebuggerUrl } : t)));
    debuggerServer.on('connection', socket => {
      socket.on('message', async raw => {
        const { id, method, params } = JSON.parse(raw.toString());
        const send = (result: unknown) => socket.send(JSON.stringify({ id, result }));
        if (method === 'Runtime.enable') {
          socket.send(JSON.stringify({ method: 'Runtime.executionContextCreated',
            params: { context: { id: 7, auxData: { isDefault: false } } } }));
        } else if (method === 'Runtime.evaluate') {
          evaluations++;
          const handle = (part: string) => {
            const objectId = part + '-' + ++sequence;
            live.set(objectId, { owner: socket, group: params.objectGroup });
            return { type: 'object', objectId };
          };
          try {
            const value = await window.eval(params.expression);
            if (value !== null && typeof value === 'object' && !params.returnByValue) {
              return send({ result: handle('result') });
            }
            return send({ result: { type: typeof value, value } });
          } catch (error) {
            // Chromium can retain two distinct handles even with returnByValue.
            // An exception caught in the guest and returned by value allocates neither.
            const exception = (part: string) => ({ ...handle(part), subtype: 'error', description: String(error) });
            return send({ result: exception('result'), exceptionDetails: { text: 'Uncaught', exception: exception('exception') } });
          }
        } else if (method === 'Runtime.releaseObject') {
          if (live.get(params.objectId)?.owner === socket) live.delete(params.objectId);
        } else if (method === 'Runtime.releaseObjectGroup' && typeof params.objectGroup === 'string') {
          for (const [key, ref] of live) {
            if (ref.owner === socket && ref.group === params.objectGroup) live.delete(key);
          }
        } else if (method !== 'Runtime.runIfWaitingForDebugger') {
          return socket.send(JSON.stringify({ id, error: { message: 'Unexpected command: ' + method } }));
        }
        send({});
      });
    });
    await fixture.adapter.refreshTargets();
    const read = () => fixture.adapter.readText({ targetId, locator: { css: '#status' } });
    receipt.textContent = 'Parcel 75 pending';
    expect(await read()).toEqual({ text: receipt.textContent, truncated: false });
    expect(evaluations).toBeGreaterThan(0);
    expect([...live.keys()]).toEqual([]);
    receipt.remove();
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = evaluations;
      await expect(read()).rejects.toThrow(/定位|元素|区域|匹配|找不到|未找到|可见|locator|selector|element|match|not found|#status/i);
      expect(evaluations).toBeGreaterThan(before);
      expect.soft([...live.keys()], 'retained handles after lookup ' + (attempt + 1)).toEqual([]);
    }
    receipt.textContent = 'Parcel 75 accepted';
    window.document.body.append(receipt);
    expect(await read()).toEqual({ text: receipt.textContent, truncated: false });
    expect([...live.keys()]).toEqual([]);
    expect(fixture.counts()).toEqual({ A: 0, B: 0 });
  } finally {
    try { await fixture.stop(); }
    finally {
      for (const socket of debuggerServer.clients) socket.terminate();
      await new Promise<void>(resolve => debuggerServer.close(() => resolve()));
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  }
}, 15_000);
