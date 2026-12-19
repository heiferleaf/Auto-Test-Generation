import { afterEach, describe, expect, it, vi } from 'vitest';
import { WsKernel } from '../src/ui/ws-kernel';

class Socket {
  static instances: Socket[] = [];
  static autoOpen = true;
  onopen: (() => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  requests: Array<{ id: number; method: string; args: unknown[] }> = [];
  constructor() { Socket.instances.push(this); if (Socket.autoOpen) queueMicrotask(() => this.onopen?.()); }
  send(raw: string) { this.requests.push(JSON.parse(raw)); }
  close() { this.onclose?.({ code: 1006 }); }
  reply(id: number, result: unknown) { this.onmessage?.({ data: JSON.stringify({ id, ok: true, result }) }); }
}
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
function kernel(options = {}) {
  Socket.instances = []; Socket.autoOpen = true;
  vi.stubGlobal('WebSocket', Socket);
  return new (WsKernel as any)('ws://controlled/kernel-ws', options) as WsKernel;
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('transport settles every request without resending actions', () => {
  it('close rejects sent requests as unconfirmed and future requests fail without sending', async () => {
    const client = kernel();
    const outcomes: unknown[] = [];
    const first = client.click({ testId: 'submit' }).catch(error => { outcomes.push(error); });
    await flush(); const socket = Socket.instances[0]; socket.close(); await flush();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ code: 'TRANSPORT_CLOSED', delivery: 'unknown' });
    const second = client.click({ testId: 'submit' }).catch(error => { outcomes.push(error); });
    await flush(); expect(outcomes).toHaveLength(2);
    expect(outcomes[1]).toMatchObject({ delivery: 'not-sent' });
    expect(socket.requests).toHaveLength(1);
    await first; await second;
  });

  it('request timeout settles once, ignores a late reply, and allows an independent read afterwards', async () => {
    vi.useFakeTimers(); const client = kernel({ requestTimeoutMs: 10 });
    const outcomes: unknown[] = [];
    const first = client.click({ testId: 'submit' }).catch(error => { outcomes.push(error); });
    await flush(); await vi.advanceTimersByTimeAsync(11);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ code: 'RPC_TIMEOUT', delivery: 'unknown', method: 'click' });
    const socket = Socket.instances[0]; socket.reply(socket.requests[0].id, undefined);
    const read = client.query({ testId: 'receipt' }); await flush();
    socket.reply(socket.requests[1].id, { text: 'receipt' });
    await expect(read).resolves.toEqual({ text: 'receipt' }); await first;
    expect(socket.requests.map(request => request.method)).toEqual(['click', 'query']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('connection timeout reports not sent and removes its timer', async () => {
    vi.useFakeTimers(); const client = kernel({ connectTimeoutMs: 10 });
    Socket.autoOpen = false;
    // This socket has not fired open yet; suppress the queued callback.
    Socket.instances[0].onopen = null;
    const outcomes: unknown[] = [];
    const call = client.click({ testId: 'submit' }).catch(error => { outcomes.push(error); });
    await vi.advanceTimersByTimeAsync(11);
    expect(outcomes[0]).toMatchObject({ code: 'CONNECT_TIMEOUT', delivery: 'not-sent' });
    expect(Socket.instances[0].requests).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0); await call;
  });

  it('one throwing event listener does not block another listener or an RPC response', async () => {
    const client = kernel(); const observed: unknown[] = [];
    client.on('recording', () => { throw new Error('subscriber failed'); });
    client.on('recording', event => observed.push(event));
    const read = client.query({ testId: 'receipt' }); await flush();
    const socket = Socket.instances[0];
    socket.onmessage?.({ data: JSON.stringify({ type: 'event', event: 'recording', data: { type: 'click' } }) });
    socket.reply(socket.requests[0].id, null);
    expect(observed).toEqual([{ type: 'click' }]); await expect(read).resolves.toBeNull();
  });
});
