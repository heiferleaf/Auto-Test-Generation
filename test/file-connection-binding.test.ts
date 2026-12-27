import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { CdpConnectionState } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { barrier, pauseFileReceipt } from './helpers/file-read-barrier';
import { replyText } from './helpers/read-text-failure';
import { temporaryReports } from './helpers/temporary-reports';

const directory = temporaryReports();
const A = 39441, B = 39442;
const draft = (id: string) => ({
  schema: 'electron-auto-test/step/v2', app: { name: 'Orders' },
  steps: [{ id, type: 'click', source: 'agent', locator: { css: '#' + id } }],
});

async function observe(gate: ReturnType<typeof barrier>, request: Promise<unknown>, event: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    expect(await Promise.race([
      gate.started, request.then(() => 'returned too soon'),
      new Promise<string>(resolve => { timer = setTimeout(() => resolve('no pending operation observed'), 4000); }),
    ])).toBe(event);
  } finally { clearTimeout(timer); }
}

// Install after the owner is connected. Only the reader asks for session.state
// before the file gate opens. Delay its broadcasts, never replies or owner traffic.
function delayBroadcasts(sessionId: string) {
  const send = WebSocket.prototype.send;
  const waiting: (() => void)[] = [];
  const changes: { connectedPort?: number; connectionGeneration?: unknown }[] = [];
  const requests: { method: string; args: unknown[] }[] = [];
  let reader: WebSocket | undefined;
  let generation: unknown;
  let delaying = false;
  const spy = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, ...args: Parameters<typeof send>) {
    if (typeof args[0] === 'string') {
      const frame = JSON.parse(args[0]);
      if (!reader && frame.ok && frame.result?.sessionId === sessionId && frame.result.connectedPort === A) {
        reader = this;
        generation = frame.result.connectionGeneration;
        reader.on('message', raw => {
          const request = JSON.parse(raw.toString());
          if (request.method === 'playback') requests.push(request);
        });
      }
      if (delaying && reader === this && frame.event === 'session-state') {
        changes.push(frame.data);
        waiting.push(() => send.apply(this, args));
        return;
      }
    }
    return send.apply(this, args);
  });
  function flush() {
    delaying = false;
    for (const deliver of waiting.splice(0)) deliver();
  }
  onTestFinished(() => { spy.mockRestore(); });
  return {
    hold() { expect(reader?.readyState).toBe(WebSocket.OPEN); delaying = true; },
    verify(port: number) {
      expect(changes.some(change => change.connectedPort === B)).toBe(true);
      expect(changes.at(-1)?.connectedPort).toBe(port);
      const current = changes.at(-1)?.connectionGeneration;
      expect.soft(generation).toEqual(expect.anything());
      expect.soft(current).toEqual(expect.anything());
      expect.soft(current).not.toEqual(generation);
      expect.soft(requests.map(request => request.args[0])).toEqual([draft('private')]);
      // Check the actual token, excluding the draft itself. A numeric prefix
      // or incidental match inside the file must not stand in for its generation.
      const carried = requests.flatMap(({ args, ...header }) => [header, ...args.slice(1)].flatMap(value =>
        value && typeof value === 'object' ? Object.entries(value)
          .filter(([key]) => /connectionGeneration$/i.test(key)).map(([, token]) => token) : []));
      expect.soft(carried).toStrictEqual([generation]);
      flush();
    },
  };
}

async function workbench(path: string, mode = 'owner') {
  const gate = barrier();
  const startup = barrier();
  let holdStart = false;
  const owner = new Client({ name: 'connection-owner', version: '1' });
  const reader = mode === 'owner' ? owner : new Client({ name: 'file-reader', version: '1' });
  const http = createServer(async (req, res) => {
    if (req.url === '/fixture/read-complete') {
      await gate.hold('read');
      return res.writeHead(204, { Connection: 'close' }).end();
    }
    if (req.url !== '/health') return res.writeHead(404).end();
    if (holdStart) { holdStart = false; await startup.hold('health'); }
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: bridge.getState().sessionId }));
  });
  // Keep the page identity identical across connections. Only the fixture knows
  // which generation received a playback, even after reconnecting the same port.
  let generation = 0;
  let connection: CdpConnectionState = { connected: false };
  const listeners = new Set<(state: CdpConnectionState) => void>();
  const plays: unknown[] = [], clicks: unknown[] = [];
  const recipient = () => ({ generation, port: connection.connected ? connection.connectedPort : undefined });
  const capture = () => readFile(new URL('./fixtures/independent-png/blue-2x1-stored.png', import.meta.url));
  const unexpected = () => { throw new Error('Unexpected target operation'); };
  const adapter: BridgeAdapter = {
    async connect(options) {
      if (!options?.port) throw new Error('The fixture requires an explicit app port');
      generation++;
      connection = { connected: true, connectedPort: options.port };
      for (const listener of listeners) listener(connection);
    },
    async disconnect() {
      connection = { connected: false };
      for (const listener of listeners) listener(connection);
    },
    getConnectionState: () => connection,
    onConnectionChanged(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    listTargets: () => connection.connected ? [{ id: 'orders', type: 'page', title: 'Orders' }] : [],
    selectTarget() {},
    playback(script, onStep, fromStepId) {
      plays.push({ ...recipient(), script: structuredClone(script) });
      // The workbench already owns the selected connection. CLI setup and
      // teardown must not introduce extra app connections in this fixture.
      const connected = { ...adapter, connect: async () => {}, disconnect: async () => {} };
      return runCli({ adapter: connected, script, onStep, fromStepId });
    },
    async click(locator) { clicks.push({ ...recipient(), css: locator.css }); },
    captureClickScene: capture, captureRunScene: capture, screenshot: capture,
    locateVisual: async () => ({ x: 1, y: 1, width: 1, height: 1, visible: true, inViewport: true }),
    fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected, eval: unexpected,
    snapshot: unexpected, query: unexpected, startRecording: unexpected, stopRecording: unexpected,
    startPick: unexpected, cancelPick: unexpected,
  };
  const bridge = attachKernelBridge(http, undefined, adapter);
  onTestFinished(async () => {
    gate.resume();
    startup.resume();
    try { await Promise.all([...new Set([owner, reader])].map(client => client.close())); }
    finally {
      try { await bridge.close(); }
      finally {
        http.closeAllConnections();
        if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
      }
    }
  });
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const port = (http.address() as AddressInfo).port;
  const { preload, verifyRelease } = pauseFileReceipt(path, port);
  async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
    const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
    expect(reply.isError, replyText(reply)).not.toBe(true);
    return JSON.parse(replyText(reply));
  }
  async function borrow(client: Client) {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [...(client === reader ? preload : []), '--import', 'tsx', 'src/mcp/main.ts'],
    }));
    const selected = await call(client, 'workbench.start', { port });
    expect(selected.reused).toBe(true);
    expect(Number(new URL(selected.url).port)).toBe(port);
  }
  const sessionId = bridge.getState().sessionId;
  async function connect(port: number, expected: number) {
    expect(await call(owner, 'app.connect', { port })).toMatchObject({ connected: true, port });
    expect(bridge.getState()).toMatchObject({ sessionId, connected: true, connectedPort: port });
    expect(generation).toBe(expected);
  }
  async function disconnect() {
    await call(owner, 'app.disconnect');
    expect(bridge.getState()).toMatchObject({ sessionId, connected: false });
    expect(connection.connected).toBe(false);
  }
  await borrow(owner);
  await connect(A, 1);
  // The second process has no app.connect history. It can inspect session.state
  // on the real bridge, but must not take over the connection while preparing.
  const delay = mode === 'delayed' ? delayBroadcasts(sessionId) : undefined;
  holdStart = mode === 'starting';
  const borrowing = reader !== owner ? borrow(reader) : Promise.resolve();
  if (mode === 'starting') await observe(startup, borrowing, 'health');
  else await borrowing;
  async function finishStartup() { startup.resume(); await borrowing; }
  const execute = () => reader.callTool({ name: 'actions.execute_steps', arguments: { path } });
  function expectOriginalConnection() {
    expect(bridge.getState()).toMatchObject({ sessionId, connected: true, connectedPort: A });
    expect(generation).toBe(1);
  }
  return { gate, verifyRelease, connect, disconnect, execute, plays, clicks, expectOriginalConnection, delay, finishStartup };
}

it.each([
  { change: 'A to B', next: [B] },
  { change: 'disconnect and reconnect A', next: [0, A] },
  { change: 'A to B and back to A', next: [B, A] },
  { change: 'A to B by another MCP client', next: [B], mode: 'reader' },
  { change: 'A to B before the reader receives the broadcast', next: [B], mode: 'delayed' },
  { change: 'A to B to A before the reader receives the broadcasts', next: [B, A], mode: 'delayed' },
  { change: 'A to B while borrowing the workbench', next: [B], mode: 'starting' },
  { change: 'unchanged A on the first read', next: [], mode: 'reader' },
])('checks the recipient of a pending file execution, $change', async ({ change, next, mode }) => {
  const path = join(directory, change + '.json');
  await writeFile(path, JSON.stringify(draft('private')));
  const { gate, verifyRelease, connect, disconnect, execute, plays, clicks, expectOriginalConnection, delay, finishStartup } =
    await workbench(path, mode);
  const pending = execute();
  let generation = 1;
  try {
    await observe(gate, pending, 'read');
    expectOriginalConnection();
    delay?.hold();
    for (const port of next) {
      if (port) await connect(port, ++generation);
      else await disconnect();
    }
    await finishStartup();
    expect(plays).toEqual([]);
    expect(clicks).toEqual([]);
  } finally { gate.resume(); }
  const stale = await pending;
  await verifyRelease();
  if (!next.length) {
    expect(stale.isError, replyText(stale)).not.toBe(true);
    expect(JSON.parse(replyText(stale))).toMatchObject({ ok: true });
    expect(plays).toEqual([{ generation: 1, port: A, script: draft('private') }]);
    expect(clicks).toEqual([{ generation: 1, port: A, css: '#private' }]);
    return;
  }
  delay?.verify(next.at(-1)!);
  expect.soft(plays).toEqual([]);
  expect.soft(clicks).toEqual([]);
  expect.soft(stale.isError, replyText(stale)).toBe(true);
  const script = draft('fresh');
  await writeFile(path, JSON.stringify(script));
  const fresh = await execute();
  expect(fresh.isError, replyText(fresh)).not.toBe(true);
  expect(JSON.parse(replyText(fresh))).toMatchObject({ ok: true });
  const port = next.at(-1);
  expect.soft(plays).toEqual([{ generation, port, script }]);
  expect(clicks).toEqual([{ generation, port, css: '#fresh' }]);
}, 30_000);
