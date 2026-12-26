import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import * as ports from '../src/cdp/launch-process';
import { runCli } from '../src/cli';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import * as workbench from '../src/mcp/workbench';
import type { RunResultWithTrace } from '../src/types/run';
import type { Script, Step } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';

const probe = 'script.capabilities';
const operations = ['loadScript', 'playback', 'playbackTrace'] as const;
type Operation = typeof operations[number];
type Frame = { method: string; args?: unknown[] };
const shot = 'data:image/png;base64,' +
  readFileSync(new URL('./fixtures/independent-png/blue-2x1-stored.png', import.meta.url)).toString('base64');

function draft(group: boolean): Script {
  const receipt = { kind: 'exists', locator: { css: '#receipt' } } as const;
  const send: Step = { id: 'send', source: 'agent', type: 'click', locator: { css: '#submit' },
    control: { kind: 'sequence' }, ...(!group && { expect: receipt }) };
  return {
    schema: 'electron-auto-test/step/v2', app: { name: 'Orders' }, shots: { send: shot },
    steps: [{
      id: 'outer', source: 'agent', type: 'repeat', control: { kind: 'sequence' },
      children: [{
        id: 'batch', source: 'agent', type: 'repeat', control: { kind: 'sequence' }, children: [send],
        ...(group && { expect: receipt }),
      }],
    }],
  };
}

// Even a legacy endpoint accepts every business operation. Rejection by the
// server after receiving the draft cannot pass for a client-side refusal.
async function endpoint(sessionId: string, capabilities?: unknown, holdProbe?: Promise<void>) {
  const connections: Frame[][] = [];
  const http = createServer((request, response) => {
    if (request.url !== '/health') return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    response.end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId }));
  });
  const sockets = new WebSocketServer({ server: http, path: '/kernel-ws' });
  let connectedPort = 9244;
  sockets.on('connection', socket => {
    const frames: Frame[] = [];
    connections.push(frames);
    socket.on('message', async raw => {
      const { id, ...frame } = JSON.parse(raw.toString());
      frames.push(frame);
      const { method, args } = frame;
      const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
      const targets = [{ id: sessionId, title: 'Orders', type: 'page' }];
      if (method === 'session.state') return reply({ sessionId, connected: true, connectedPort, targets, mode: 'idle', revision: 1 });
      if (method === probe && capabilities !== undefined) {
        await holdProbe;
        if (socket.readyState === WebSocket.OPEN) reply(capabilities);
        return;
      }
      if (method === 'loadScript') return reply(args[0]);
      if (method === 'playback') return reply({ ok: true });
      if (method === 'playbackTrace') {
        const ids = args[0].steps[0].children[0].expect ? ['send', 'batch'] : ['send'];
        return reply({
          ok: true, runId: sessionId, progress: Object.fromEntries(ids.map(key => [key, 'pass'])),
          trace: { counts: Object.fromEntries(ids.map(key => [key, 1])), omitted: 0,
            events: ids.map(stepId => ({ stepId, status: 'pass' })) },
        });
      }
      if (method === 'connect') { connectedPort = args[0].port; return reply(null); }
      if (method === 'listTargets' || method === 'refreshTargets') return reply(targets);
      socket.send(JSON.stringify({ id, ok: false, error: '未知方法 ' + method }));
    });
  });
  onTestFinished(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>(resolve => sockets.close(() => resolve()));
    http.closeAllConnections();
    if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
  });
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const { port } = http.address() as AddressInfo;
  const requests = () => connections.flat().filter(frame => {
    if (frame.method !== 'session.state' && frame.method !== probe) return true;
    expect({ args: [], ...frame }).toEqual({ method: frame.method, args: [] });
    return frame.method === probe;
  });
  return { port, connections, requests, url: 'http://127.0.0.1:' + port + '/' };
}

function client(url: string, replacementPort?: number) {
  const session = createLiveSession(undefined, { workbenchUrl: url });
  onTestFinished(async () => {
    try { await session.dispose(); } finally { vi.restoreAllMocks(); }
  });
  if (replacementPort !== undefined) {
    const { startWorkbench } = workbench;
    vi.spyOn(workbench, 'startWorkbench').mockImplementation(options =>
      startWorkbench({ ...options, port: replacementPort, spawnUi: () => { throw new Error('Unexpected UI launch'); } }));
  }
  const call = (name: string, args: Record<string, unknown>) => dispatchTool(name, args, session);
  const send = (operation: Operation, script: Script) => operation === 'loadScript'
    ? call('script.open', { script })
    : call('actions.execute_steps', { script, includeTrace: operation === 'playbackTrace' });
  return { call, send };
}

for (const method of operations) {
  it.each([
    { type: 'repeat', control: { kind: 'sequence' }, empty: false },
    { type: 'wait', control: { kind: 'sequence' }, empty: true },
    { type: 'assert', control: { kind: 'if', condition: { kind: 'exists', locator: { css: '#ready' } } }, empty: false },
    { type: 'click', control: { kind: 'while', loopCount: 0 }, empty: true },
  ] satisfies { type: Step['type']; control: Step['control']; empty: boolean }[])(
    method + ' refuses nested $type/$control.kind (empty=$empty) on an old workbench', async ({ type, control, empty }) => {
      const service = await endpoint('old');
      const script = draft(true);
      const batch = script.steps[0].children![0];
      Object.assign(batch, { type, control });
      if (empty) { batch.children = []; script.shots = { batch: shot }; }
      const reply = await client(service.url).send(method, script);
      expect.soft(service.requests().map(frame => frame.method)).toEqual([probe]);
      expect.soft(reply.ok ? reply.data : reply).toMatchObject({ ok: false, error: expect.stringMatching(/升级|更新|upgrade|update/i) });
    });

  it.each([
    { advertised: ['other'] }, { advertised: 'groupExpectation' }, { advertised: ['groupExpectation', false] },
  ])(method + ' rejects missing or malformed support ($advertised)', async ({ advertised }) => {
    const service = await endpoint('unsupported', advertised);
    const reply = await client(service.url).send(method, draft(true));
    expect.soft(service.requests().map(frame => frame.method)).toEqual([probe]);
    expect.soft(reply.ok ? reply.data : reply).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) });
  });
}

for (const group of [true, false]) {
  it.each(operations)(group ? 'probes on the same socket before %s' : 'keeps leaf-only %s compatible without a probe', async method => {
    const service = await endpoint('selected', group ? ['other', 'groupExpectation'] : undefined);
    const script = draft(group);
    const expected = structuredClone(script);
    const reply = await client(service.url).send(method, script);
    expect(reply).toMatchObject({ ok: true, data: method === 'loadScript' ? { opened: true } : { ok: true } });
    if (method === 'playbackTrace') expect(reply).toMatchObject({ data: { runId: 'selected', trace: {
      events: (group ? ['send', 'batch'] : ['send']).map(stepId => ({ stepId, status: 'pass' })),
    } } });
    const requests = service.requests();
    expect(service.connections).toHaveLength(1);
    expect(requests.map(frame => frame.method)).toEqual(group ? [probe, method] : [method]);
    expect(requests.at(-1)?.args?.[0]).toEqual(expected);
  });
}

it('opens and runs against the current bridge, checking the real nested receipt once per run', async () => {
  const observed: string[] = [];
  let accepted = true;
  const unexpected = () => { throw new Error('Unexpected adapter call'); };
  const capture = async () => Buffer.from(shot.split(',')[1], 'base64');
  const adapter: BridgeAdapter = {
    connect: async () => {}, disconnect: async () => {}, listTargets: () => [], selectTarget: unexpected,
    async click(locator) { observed.push('click ' + locator.css); },
    async query(locator) {
      observed.push('read ' + locator.css);
      return accepted && locator.css === '#receipt' ? {} : null;
    },
    playback: (script, onStep, fromStepId) => runCli({ adapter, script, onStep, fromStepId }),
    captureClickScene: capture, captureRunScene: capture, screenshot: capture,
    locateVisual: async () => ({ x: 1, y: 1, width: 1, height: 1, visible: true, inViewport: true }),
    fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected, eval: unexpected, snapshot: unexpected,
    startRecording: unexpected, stopRecording: unexpected, startPick: unexpected, cancelPick: unexpected,
  };
  const http = createServer();
  const bridge = attachKernelBridge(http, undefined, adapter);
  onTestFinished(async () => {
    await bridge.close();
    if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
  });
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const { send } = client('http://127.0.0.1:' + (http.address() as AddressInfo).port);
  const script = draft(true);
  script.steps.push({ id: 'finish', source: 'agent', type: 'click', locator: { css: '#finish' } });
  const original = structuredClone(script);
  expect(await send('loadScript', script)).toMatchObject({ ok: true, data: { opened: true } });
  expect(bridge.getState().script?.steps).toEqual(original.steps);
  expect(observed).toEqual([]);
  expect(await send('playback', script)).toMatchObject({ ok: true, data: { ok: true } });
  expect(observed.splice(0)).toEqual(['click #submit', 'read #receipt', 'click #finish']);
  accepted = false;
  const failed = await send('playbackTrace', script);
  if (!failed.ok) throw new Error(failed.error);
  const result = failed.data as RunResultWithTrace;
  expect(result).toMatchObject({ ok: false, failedStepId: 'batch', error: expect.stringMatching(/\S/) });
  expect(result.trace.events).toStrictEqual([
    { stepId: 'send', status: 'pass' }, { stepId: 'batch', status: 'fail' },
  ]);
  expect(result.progress).toEqual({ send: 'pass', batch: 'fail' });
  expect(observed).toEqual(['click #submit', 'read #receipt']);
});

it.each(operations)('does not transfer %s when the workbench changes during the capability probe', async method => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const first = await endpoint('before', ['groupExpectation'], waiting);
  const second = await endpoint('after', ['groupExpectation']);
  const { call, send } = client(first.url, second.port);
  let settled = false;
  const pending = send(method, draft(true)).finally(() => { settled = true; });
  try {
    await vi.waitFor(() => expect(first.requests().length).toBeGreaterThan(0), { timeout: 3000 });
    expect(first.requests().map(frame => frame.method)).toEqual([probe]);
    expect(settled).toBe(false);
    expect(await call('workbench.start', { port: second.port })).toMatchObject({ ok: true, data: { reused: true } });
  } finally {
    release();
    await pending;
  }
  const reply = await pending;
  expect.soft(reply.ok ? reply.data : reply).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) });
  expect.soft(first.requests().map(frame => frame.method)).toEqual([probe]);
  expect.soft(second.requests()).toEqual([]);

  // B is operable, but only a fresh, explicitly requested draft belongs there.
  const next = draft(true);
  next.app.name = 'After switch';
  const expected = structuredClone(next);
  expect(await send(method, next)).toMatchObject({ ok: true, data: method === 'loadScript' ? { opened: true } : { ok: true } });
  expect(first.requests().map(frame => frame.method)).toEqual([probe]);
  expect(second.requests().map(frame => frame.method)).toEqual([probe, method]);
  expect(second.requests()[1].args?.[0]).toEqual(expected);
});

it('does not transfer an appPath connection while choosing a port after reading the old state', async () => {
  const first = await endpoint('before');
  const second = await endpoint('after');
  const { call } = client(first.url, second.port);
  let release!: (port: number) => void;
  const waiting = new Promise<number>(resolve => { release = resolve; });
  const choose = vi.spyOn(ports, 'chooseFreePort').mockReturnValueOnce(waiting).mockResolvedValue(9432);
  const pending = call('app.connect', { appPath: 'C:/fixture/old.exe' });
  try {
    await vi.waitFor(() => expect(choose).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(first.connections.flat().some(frame => frame.method === 'session.state')).toBe(true);
    expect(first.requests()).toEqual([]);
    expect(await call('workbench.start', { port: second.port })).toMatchObject({ ok: true, data: { reused: true } });
  } finally {
    release(9431);
    await pending;
  }
  expect.soft(first.requests()).toEqual([]);
  expect.soft(second.requests()).toEqual([]);
  expect.soft(await pending).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) });
  const appPath = 'C:/fixture/new.exe';
  expect(await call('app.connect', { appPath })).toMatchObject({ ok: true, data: { connected: true, port: 9432 } });
  expect(second.requests().filter(frame => frame.method === 'connect'))
    .toMatchObject([{ args: [{ appPath, port: 9432 }] }]);
});
