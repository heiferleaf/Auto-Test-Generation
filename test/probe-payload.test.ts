import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PNG } from 'pngjs';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import type { SessionSnapshot } from '../src/session/shared-state';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { Script, Step } from '../src/types/step';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { bounded, gate } from './helpers/independent-default-operation-context';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

const png = (color: string) => readFileSync(new URL('./fixtures/independent-png/' + color + '-2x1-stored.png', import.meta.url));
const oldImage = 'data:image/png;base64,' + png('red').toString('base64');
const largeImage = 'data:image/png;base64,' +
  PNG.sync.write(new PNG({ width: 128, height: 128, fill: true }), { deflateLevel: 0 }).toString('base64');
const fresh = png('blue');
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { testId: id } });
function draft(count: number, image = oldImage): Script {
  const steps = Array.from({ length: count }, (_, i) => click('history-' + i));
  return { schema: 'electron-auto-test/step/v2', app: { name: '历史稿' }, steps,
    shots: Object.fromEntries(steps.map(step => [step.id, image])) };
}

async function workbench() {
  const adapter = new PlaywrightCdpAdapter();
  prepareTransportConnection();
  vi.spyOn(adapter, 'captureClickScene').mockResolvedValue(fresh);
  vi.spyOn(adapter, 'captureRunScene').mockResolvedValue(fresh);
  vi.spyOn(adapter, 'locateVisual').mockResolvedValue({ x: 0, y: 0, width: 2, height: 1, visible: true, inViewport: true });
  const clicks = vi.spyOn(adapter, 'click').mockResolvedValue();
  const fills = vi.spyOn(adapter, 'fill').mockResolvedValue();
  const http = createServer();
  const bridge = attachKernelBridge(http, 9222, adapter);
  const clients: RpcClient[] = [];
  onTestFinished(async () => {
    for (const rpc of clients) rpc.close();
    try { await bridge.close(); }
    finally {
      if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
      vi.restoreAllMocks();
    }
  });
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const url = 'ws://127.0.0.1:' + (http.address() as AddressInfo).port + '/kernel-ws';
  function subscribe(connectionOnly = false) {
    const events: string[] = [];
    const rpc = new RpcClient(url, {
      createSocket(address) {
        const ws = new WebSocket(address, connectionOnly ? { headers: { 'x-atg-session-view': 'connection' } } : {});
        ws.on('message', raw => {
          const line = raw.toString();
          if (JSON.parse(line).id === undefined) events.push(line);
        });
        return ws as unknown as RpcSocket;
      },
    });
    clients.push(rpc);
    const read = () => rpc.call<SessionSnapshot>('session.state');
    const states = () => events.map(line => JSON.parse(line)).filter(msg => msg.event === 'session-state')
      .map(msg => msg.data as SessionSnapshot & { scriptUnchanged?: boolean });
    const drain = () => {
      const snapshots = states();
      const bytes = events.splice(0).reduce((total, line) => total + Buffer.byteLength(line), 0);
      return { snapshots, bytes };
    };
    const pushed = (expected: object) => vi.waitFor(() => expect(states().at(-1)).toMatchObject(expected));
    return { rpc, events, read, states, pushed, drain };
  }
  const owner = subscribe().rpc;
  await owner.call('connect', [{ port: 9222 }]);
  return { owner, subscribe, clicks, fills };
}

it.each(['点击成功', '填写失败'])('%s时，已同步网页的起止推送量与历史稿大小无关', async outcome => {
  const { owner, subscribe, clicks, fills } = await workbench();
  const failed = outcome === '填写失败';
  const reason = '试填 731 未确认';
  const probe: Script = { ...draft(0), steps: [failed
    ? { id: 'memo', type: 'fill', source: 'agent', locator: { testId: 'memo' }, params: { value: '731' } }
    : click('submit')] };
  const mcp = subscribe(true);
  await mcp.pushed({ connected: true });
  async function measure(script: Script) {
    await owner.call('loadScript', [script]);
    const page = subscribe();
    await vi.waitFor(() => expect(page.states()[0]?.script).toEqual(script));
    const { sessionId, targets } = page.drain().snapshots[0];
    expect(targets).toMatchObject([{ id: 'main' }]);
    const identity = { sessionId, connected: true, connectedPort: 9222, targets };
    const held = gate();
    if (failed) fills.mockImplementationOnce(async () => { await held.wait(); throw new Error(reason); });
    else clicks.mockImplementationOnce(held.wait);
    const work = owner.call('playback', [probe, null, { kind: 'probe' }]);
    let start, joined: ReturnType<typeof subscribe>;
    try {
      await bounded(held.entered, outcome);
      // Check the push before another socket joins or a state query can prompt a broadcast.
      await page.pushed({ ...identity, mode: 'running', run: { id: expect.stringMatching(/\S/), kind: 'probe', status: 'running' } });
      const active = { ...identity, mode: 'running', script, run: { id: page.states()[0].run!.id, kind: 'probe', status: 'running' } };
      joined = subscribe();
      await vi.waitFor(() => expect(joined.states()[0]).toMatchObject(active));
      joined.drain();
      expect(await page.read()).toMatchObject(active);
      start = page.drain();
    } finally {
      held.release();
      await work;
    }
    const result = failed ? { ok: false, failedStepId: 'memo', error: expect.stringContaining(reason) } : { ok: true };
    expect(await work).toMatchObject(result);
    const running = start.snapshots[0];
    const finished = { ...identity, mode: 'idle', run: { id: running.run!.id, kind: 'probe', status: failed ? 'failed' : 'passed', result } };
    await Promise.all([page.pushed(finished), joined.pushed(finished)]);
    expect(await page.read()).toMatchObject({ ...finished, script });
    const end = page.drain(), joinedEnd = joined.drain();
    expect(end.snapshots.at(-1)!.revision).toBeGreaterThan(running.revision);
    for (const state of [...start.snapshots, ...end.snapshots, ...joinedEnd.snapshots]) {
      expect.soft('script' in state).toBe(false);
      expect.soft(state.scriptUnchanged).toBe(true);
    }
    page.rpc.close();
    joined.rpc.close();
    return [start.bytes, end.bytes, joinedEnd.bytes];
  }
  const small = await measure(draft(1));
  // Allow small differences in generated run IDs and revision digits. Count all events, including legacy pushes.
  for (const script of [draft(1, largeImage), draft(192)]) {
    const large = await measure(script);
    large.forEach((bytes, i) => expect.soft(bytes).toBeLessThanOrEqual(small[i] + 64));
  }
  expect(clicks.mock.calls.map(([locator]) => locator.testId)).toEqual(failed ? [] : Array(3).fill('submit'));
  expect(fills.mock.calls.map(([locator, value]) => [locator.testId, value])).toEqual(failed ? Array(3).fill(['memo', '731']) : []);
  expect(mcp.events.some(line => /"script"|"run"|"scriptUnchanged"|iVBORw0KGgo/.test(line))).toBe(false);
}, 20_000);

it('试跑后重新打开、载入新稿、整稿起止均下发完整脚本及本次步骤图', async () => {
  const { owner, subscribe, clicks } = await workbench();
  const before = draft(2);
  await owner.call('loadScript', [before]);
  const page = subscribe();
  await page.pushed({ script: before });
  await owner.call('playback', [{ ...draft(0), steps: [click('probe')] }, null, { kind: 'probe' }]);
  const reopened = subscribe();
  await vi.waitFor(() => expect(reopened.states()[0]).toMatchObject({ script: before, run: { kind: 'probe', status: 'passed' } }));
  await page.pushed({ run: { kind: 'probe', status: 'passed' } });
  page.drain();
  const next = draft(1);
  await owner.call('loadScript', [next]);
  await page.pushed({ script: next });
  page.drain();
  expect(await owner.call('playback', [next])).toMatchObject({ ok: true });
  await page.pushed({ run: { kind: 'script', status: 'passed' } });
  const states = page.states();
  expect(states[0]).toMatchObject({ mode: 'running', script: next, run: { kind: 'script', status: 'running' } });
  expect(states.at(-1)).toMatchObject({ mode: 'idle',
    script: { ...next, shots: { 'history-0': 'data:image/png;base64,' + fresh.toString('base64') } },
    run: { kind: 'script', status: 'passed', steps: { 'history-0': 'pass' } } });
  expect(clicks.mock.calls.map(([locator]) => locator.testId)).toEqual(['probe', 'history-0']);
}, 15_000);
