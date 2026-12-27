import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import type { SessionSnapshot } from '../src/session/shared-state';
import type { CdpConnectionState } from '../src/cdp/adapter';
import type { InteractionEvent } from '../src/recorder/recorder';
import { acquireActivity } from '../src/session/activity';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function harness() {
  let connection: CdpConnectionState = { connected: false }; const listeners = new Set<(state: CdpConnectionState) => void>();
  let generation = 0; let activeRecord = 0; let activePick = 0; let recordRelease: (() => void) | undefined; let pickRelease: (() => void) | undefined;
  let emitRecording: ((event: InteractionEvent) => void) | undefined;
  const stops: number[] = [], returned: number[] = [], cancelPicks: number[] = [];
  let heldGeneration: number | undefined, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const history = new Map<number, InteractionEvent[]>();
  const publish = () => { for (const listener of listeners) listener(connection); };
  const adapter: KernelAdapter = {
    connect: async options => { connection = { connected: true, connectedPort: options?.port ?? 9244 }; publish(); }, disconnect: async () => { connection = { connected: false }; publish(); },
    getConnectionState: () => connection, onConnectionChanged: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    listTargets: () => connection.connected ? [{ id: `target-${connection.connectedPort}`, type: 'page', title: 'Controlled owner target' }] : [], selectTarget() {},
    click: async () => {}, fill: async () => {}, select: async () => {}, hover: async () => {}, wait: async () => {}, eval: async () => undefined, snapshot: async () => [], query: async () => undefined,
    screenshot: async () => Buffer.from('owned fixture'), locateVisual: async () => ({ x: 1, y: 1, width: 2, height: 2, visible: true, inViewport: true }), playback: async () => ({ ok: true }),
    startRecording: onEvent => { recordRelease = acquireActivity(adapter, 'recording'); activeRecord = ++generation; history.set(activeRecord, []); emitRecording = onEvent; },
    stopRecording: async () => {
      const ownedGeneration = activeRecord; stops.push(ownedGeneration);
      if (ownedGeneration === heldGeneration) await gate;
      if (activeRecord === ownedGeneration) { recordRelease?.(); recordRelease = undefined; activeRecord = 0; emitRecording = undefined; }
      returned.push(ownedGeneration);
      return history.get(ownedGeneration) ?? [];
    },
    startPick: () => { pickRelease = acquireActivity(adapter, 'picking'); activePick = ++generation; },
    cancelPick: () => { cancelPicks.push(activePick); pickRelease?.(); pickRelease = undefined; activePick = 0; },
  };
  const http = createServer();
  // 首个客户端单独完成连接后才创建其它客户端。等待服务端收到关闭事件，避免用固定延时猜测。
  const firstClosed = new Promise<void>(resolve => http.once('connection', socket => socket.once('close', () => resolve())));
  const bridge = attachKernelBridge(http, 9222, adapter); await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { release(); recordRelease?.(); pickRelease?.(); await bridge.close(); await new Promise<void>(resolve => http.close(() => resolve())); });
  const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/kernel-ws`;
  const client = () => { const rpc = new RpcClient(url, { createSocket: address => new WebSocket(address) as unknown as RpcSocket }); cleanup.push(() => rpc.close()); return rpc; };
  return {
    client, stops, returned, cancelPicks, firstClosed, release,
    holdActiveStop() {
      if (!activeRecord) throw new Error('尚未开始录制');
      heldGeneration = activeRecord;
      return heldGeneration;
    },
    state: () => bridge.getState(),
    loseCdp: () => { recordRelease?.(); recordRelease = undefined; pickRelease?.(); pickRelease = undefined; activeRecord = 0; activePick = 0; emitRecording = undefined; connection = { connected: false }; publish(); },
    emitFresh: () => { const event: InteractionEvent = { type: 'fill', target: `target-${connection.connectedPort}`, locator: { testId: 'fresh' }, params: { value: 'fresh-only' } }; history.get(activeRecord)?.push(event); emitRecording?.(event); },
    activeRecord: () => activeRecord, activePick: () => activePick,
  };
}

describe('independent real WS owner generation safety', () => {
  it.each(['关闭引发的停录迟到', '旧连接在新轮开始后才关闭'])('%s时不得结束新轮或改写其历史', async cause => {
    const h = await harness(); const old = h.client();
    await old.call('connect', [{ port: 9244 }]);
    const fresh = h.client(), observer = h.client();
    const pushed: unknown[] = [];
    observer.on('recording', event => { pushed.push(event); });
    await old.call('startRecording');
    const delayed = cause === '关闭引发的停录迟到';
    const previous = h.activeRecord();
    expect(previous).toBeGreaterThan(0);
    if (delayed) {
      h.holdActiveStop();
      old.close();
      await vi.waitFor(() => expect(h.stops).toEqual([previous]));
      expect(h.returned).toEqual([]);
    }
    h.loseCdp();
    const precondition = await observer.call<SessionSnapshot>('session.state');
    expect(precondition).toMatchObject({ connected: false, mode: 'idle', targets: [] });
    await fresh.call('connect', [{ port: 9255 }]); await fresh.call('startRecording'); const generation = h.activeRecord();
    expect(generation).toBeGreaterThan(previous);
    expect(await observer.call('session.state')).toMatchObject({ connected: true, connectedPort: 9255, mode: 'recording' });
    if (delayed) {
      expect(h.returned).toEqual([]);
      h.release();
      await vi.waitFor(() => expect(h.returned).toEqual([previous]));
    } else old.close();
    await h.firstClosed;
    const afterOldClose = await observer.call<SessionSnapshot>('session.state'); h.emitFresh();
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    expect(pushed[0]).toMatchObject({ type: 'fill', target: 'target-9255', locator: { testId: 'fresh' }, params: { value: 'fresh-only' } });
    expect(afterOldClose).toMatchObject({ connected: true, connectedPort: 9255, mode: 'recording' });
    expect(h.activeRecord()).toBe(generation); expect(h.stops).not.toContain(generation);
    const history = await fresh.call<any[]>('stopRecording'); expect(history).toHaveLength(1); expect(history[0]).toMatchObject({ target: 'target-9255', params: { value: 'fresh-only' } });
    // Wait for the observer's own socket to process any pushes queued by stopRecording.
    await observer.call('session.state');
    expect(pushed).toHaveLength(1);
  });

  it('does not let a retired picking owner close cancel the new client picking mode', async () => {
    const h = await harness(); const old = h.client();
    await old.call('connect', [{ port: 9244 }]);
    const fresh = h.client(), observer = h.client();
    await old.call('startPick'); h.loseCdp();
    const precondition = await observer.call<SessionSnapshot>('session.state');
    expect(precondition).toMatchObject({ connected: false, mode: 'idle', targets: [] });
    await fresh.call('connect', [{ port: 9255 }]); await fresh.call('startPick'); const generation = h.activePick();
    old.close(); await h.firstClosed;
    const state = await observer.call('session.state');
    expect(state).toMatchObject({ connected: true, connectedPort: 9255, mode: 'picking' }); expect(h.activePick()).toBe(generation); expect(h.cancelPicks).not.toContain(generation);
    await fresh.call('cancelPick');
  });
});
