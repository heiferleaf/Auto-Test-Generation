import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import type { SessionSnapshot } from '../src/session/shared-state';
import type { CdpConnectionState } from '../src/cdp/adapter';
import { acquireActivity } from '../src/session/activity';

const cleanup: Array<() => Promise<void> | void> = [];
const cases: unknown[] = [];
afterEach(async () => { for (const close of cleanup.reverse()) await close(); cleanup.length = 0; mkdirSync('test/reports/runtime-boundary', { recursive: true }); writeFileSync('test/reports/runtime-boundary/owner-results.json', JSON.stringify(cases, null, 2), 'utf8'); });

async function harness() {
  let connection: CdpConnectionState = { connected: false }; const listeners = new Set<(state: CdpConnectionState) => void>();
  let generation = 0; let activeRecord = 0; let activePick = 0; let recordRelease: (() => void) | undefined; let pickRelease: (() => void) | undefined;
  let emitRecording: ((event: unknown) => void) | undefined;
  const stops: number[] = [], cancelPicks: number[] = []; const pendingOldStops: Array<() => void> = [];
  const history = new Map<number, unknown[]>();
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
      if (ownedGeneration === 0) await new Promise<void>(resolve => pendingOldStops.push(resolve));
      if (activeRecord === ownedGeneration) { recordRelease?.(); recordRelease = undefined; activeRecord = 0; emitRecording = undefined; }
      return history.get(ownedGeneration) ?? [];
    },
    startPick: () => { pickRelease = acquireActivity(adapter, 'picking'); activePick = ++generation; },
    cancelPick: () => { cancelPicks.push(activePick); pickRelease?.(); pickRelease = undefined; activePick = 0; },
  };
  const http = createServer(); const bridge = attachKernelBridge(http, 9222, adapter); await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { for (const resolve of pendingOldStops) resolve(); recordRelease?.(); pickRelease?.(); await bridge.close(); await new Promise<void>(resolve => http.close(() => resolve())); });
  const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/kernel-ws`;
  const client = () => { const rpc = new RpcClient(url, { createSocket: address => new WebSocket(address) as unknown as RpcSocket }); cleanup.push(() => rpc.close()); return rpc; };
  return {
    client, stops, cancelPicks, pendingOldStops,
    state: () => bridge.getState(),
    loseCdp: () => { recordRelease?.(); recordRelease = undefined; pickRelease?.(); pickRelease = undefined; activeRecord = 0; activePick = 0; emitRecording = undefined; connection = { connected: false }; publish(); },
    emitFresh: () => { const event = { type: 'fill', target: `target-${connection.connectedPort}`, locator: { testId: 'fresh' }, params: { value: 'fresh-only' } }; history.get(activeRecord)?.push(event); emitRecording?.(event); },
    activeRecord: () => activeRecord, activePick: () => activePick,
  };
}

describe('independent real WS owner generation safety', () => {
  it('does not let an old owner close completion mark a new recording idle or stop its history', async () => {
    const h = await harness(); const old = h.client(), fresh = h.client(), observer = h.client();
    await old.call('connect', [{ port: 9244 }]); await old.call('startRecording'); h.loseCdp();
    const precondition = await observer.call<SessionSnapshot>('session.state'); cases.push({ name: 'record-owner-precondition', state: precondition });
    expect(precondition).toMatchObject({ connected: false, mode: 'idle', targets: [] });
    old.close(); await new Promise(resolve => setTimeout(resolve, 50));
    await fresh.call('connect', [{ port: 9255 }]); await fresh.call('startRecording'); const generation = h.activeRecord();
    const pushed: unknown[] = []; observer.on('recording', event => pushed.push(event));
    for (const resolve of h.pendingOldStops) resolve(); await new Promise(resolve => setTimeout(resolve, 50));
    const afterOldClose = await observer.call<SessionSnapshot>('session.state'); h.emitFresh();
    await new Promise(resolve => setTimeout(resolve, 20));
    cases.push({ name: 'record-owner-old-close', state: afterOldClose, stops: [...h.stops], activeGeneration: h.activeRecord(), expectedGeneration: generation, pushed });
    expect(afterOldClose).toMatchObject({ connected: true, connectedPort: 9255, mode: 'recording' });
    expect(h.activeRecord()).toBe(generation); expect(h.stops).not.toContain(generation);
    const history = await fresh.call<any[]>('stopRecording'); expect(history).toHaveLength(1); expect(history[0]).toMatchObject({ target: 'target-9255', params: { value: 'fresh-only' } });
  });

  it('does not let a retired picking owner close cancel the new client picking mode', async () => {
    const h = await harness(); const old = h.client(), fresh = h.client(), observer = h.client();
    await old.call('connect', [{ port: 9244 }]); await old.call('startPick'); h.loseCdp();
    const precondition = await observer.call<SessionSnapshot>('session.state'); cases.push({ name: 'pick-owner-precondition', state: precondition });
    expect(precondition).toMatchObject({ connected: false, mode: 'idle', targets: [] });
    await fresh.call('connect', [{ port: 9255 }]); await fresh.call('startPick'); const generation = h.activePick();
    old.close(); await new Promise(resolve => setTimeout(resolve, 50));
    const state = await observer.call('session.state'); cases.push({ name: 'pick-owner-old-close', state, cancelPicks: [...h.cancelPicks], activeGeneration: h.activePick(), expectedGeneration: generation });
    expect(state).toMatchObject({ connected: true, connectedPort: 9255, mode: 'picking' }); expect(h.activePick()).toBe(generation); expect(h.cancelPicks).not.toContain(generation);
    await fresh.call('cancelPick');
  });
});
