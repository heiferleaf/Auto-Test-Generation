import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { createMcpServer } from '../src/mcp/server';
import { createLiveSession } from '../src/mcp/session';
import * as workbench from '../src/mcp/workbench';
import { replyText } from './helpers/read-text-failure';

// ChildProcess.killed records a successful request. Only the test controls
// when the process actually exits, independently of the RPC listener.
class ControlledChild extends EventEmitter {
  readonly pid = 2_000_000_000;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  accept = true;
  kill = vi.fn(() => {
    if (!this.accept) return false;
    this.killed = true;
    return true;
  });
  finish(signal: NodeJS.Signals | null = null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = signal ? null : 0;
    this.signalCode = signal;
    this.emit('exit', this.exitCode, this.signalCode);
  }
}

async function fixture(owned = true) {
  const child = new ControlledChild();
  const identity = { service: 'electron-auto-test', protocol: 1, sessionId: 'workbench-A' };
  const received: { sessionId: string; method: string; args: unknown[] }[] = [];
  const http = createServer((request, response) => {
    if (request.url !== '/health') return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    response.end(JSON.stringify(identity));
  });
  const sockets = new WebSocketServer({ server: http, path: '/kernel-ws' });
  sockets.on('connection', socket => {
    const { sessionId } = identity;
    socket.on('message', raw => {
      const { id, method, args } = JSON.parse(raw.toString());
      received.push({ sessionId, method, args });
      if (method === 'session.state') {
        const result = { sessionId, revision: 1, connected: false, mode: 'idle', targets: [] };
        socket.send(JSON.stringify({ id, ok: true, result }));
      } else if (method === 'loadScript') {
        socket.send(JSON.stringify({ id, ok: true, result: args[0] }));
      } else socket.send(JSON.stringify({ id, ok: false, error: 'Unexpected method ' + method }));
    });
  });
  const session = createLiveSession();
  const server = createMcpServer(session);
  const client = new Client({ name: 'workbench-stop-receipt', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  onTestFinished(async () => {
    child.finish();
    try {
      await client.close();
      await server.close();
      await session.dispose();
    } finally {
      vi.restoreAllMocks();
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>(resolve => sockets.close(() => resolve()));
      http.closeAllConnections();
      if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
    }
  });
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const { port } = http.address() as AddressInfo;
  const url = 'http://127.0.0.1:' + port + '/';
  const { findExistingWorkbench, startWorkbench } = workbench;
  // Accidental rediscovery can only find this fixture. It must not contact a
  // user's workbench or start another process while the stop is pending.
  vi.spyOn(workbench, 'findExistingWorkbench').mockImplementation(probe => findExistingWorkbench(probe, port, port));
  const launch = vi.spyOn(workbench, 'startWorkbench').mockImplementation(options =>
    startWorkbench({ ...options, port, spawnUi: () => { throw new Error('Unexpected process launch'); } }));
  if (owned) launch.mockResolvedValueOnce({
    url, reused: false, sessionId: identity.sessionId, child: child as unknown as ChildProcess,
  });
  await server.connect(remote);
  await client.connect(local);
  async function call(name: string, args: Record<string, unknown> = {}) {
    const reply = await client.callTool({ name, arguments: args });
    const text = replyText(reply);
    expect(reply.isError, text).not.toBe(true);
    return JSON.parse(text);
  }
  const start = () => call('workbench.start', { port });
  const stop = async () => {
    const reply = await call('workbench.stop');
    expect(typeof reply.stopped).toBe('boolean');
    return reply.stopped as boolean;
  };
  const open = (id: string) => client.callTool({ name: 'script.open', arguments: {
    script: { schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps: [
      { id, type: 'click', source: 'agent', locator: { testId: id } },
    ] },
  } });
  const loads = () => received.filter(call => call.method !== 'session.state');
  async function assertHealthy() {
    const response = await fetch(url + 'health', { signal: AbortSignal.timeout(2000), redirect: 'error' });
    expect(await response.json()).toEqual(identity);
  }
  expect(await start()).toMatchObject({ reused: !owned });
  return { child, session, identity, start, stop, open, loads, assertHealthy, launch };
}

it.each([null, 'SIGTERM'] as const)('shares concurrent MCP stops until an actual exit (signal=%s)', async signal => {
  const f = await fixture();
  const receipts: boolean[] = [];
  const stop = () => f.stop().then(stopped => { receipts.push(stopped); return stopped; });
  const first = stop();
  await vi.waitFor(() => expect(f.child.kill).toHaveBeenCalledTimes(1));
  const second = stop();
  await setImmediate();
  expect(f.child.killed).toBe(true);
  expect(f.child.exitCode).toBeNull();
  expect(f.child.signalCode).toBeNull();
  expect.soft(receipts).toEqual([]);
  expect.soft(f.child.kill).toHaveBeenCalledTimes(1);
  f.child.finish(signal);
  expect(await Promise.all([first, second])).toEqual([true, true]);
  expect(f.child.kill).toHaveBeenCalledTimes(1);
});

it.each(['refused', 'timeout'])('retains the owned handle after a %s stop and confirms a later retry', async failure => {
  const f = await fixture();
  const listeners = f.child.listenerCount('exit');
  f.child.accept = failure !== 'refused';
  const first = await f.stop();
  expect.soft(first).toBe(false);
  expect(f.child.kill).toHaveBeenCalledTimes(1);
  expect(f.child.exitCode).toBeNull();
  expect(f.child.signalCode).toBeNull();
  expect(f.child.listenerCount('exit')).toBe(listeners);
  f.child.accept = true;
  let settled = false;
  const retry = f.stop().finally(() => { settled = true; });
  await setImmediate();
  expect.soft(settled).toBe(false);
  if (failure === 'refused') expect.soft(f.child.kill).toHaveBeenCalledTimes(2);
  f.child.finish();
  expect(await retry).toBe(true);
  expect(f.launch).toHaveBeenCalledTimes(1);
}, 25_000);

it('does not deliver a draft submitted during stop to either the old socket or a successor', async () => {
  const f = await fixture();
  expect((await f.open('original')).isError).not.toBe(true);
  const stopping = f.stop();
  await vi.waitFor(() => expect(f.child.kill).toHaveBeenCalledTimes(1));
  const during = f.open('during-stop');
  await setImmediate();
  f.identity.sessionId = 'workbench-B';
  f.child.finish();
  expect(await stopping).toBe(true);
  expect.soft((await during).isError).toBe(true);
  expect.soft(f.loads()).toMatchObject([{ sessionId: 'workbench-A', method: 'loadScript', args: [{ steps: [{ id: 'original' }] }] }]);
  expect(await f.start()).toMatchObject({ reused: true });
  expect((await f.open('fresh')).isError).not.toBe(true);
  expect(f.loads()).toMatchObject([
    { sessionId: 'workbench-A', method: 'loadScript', args: [{ steps: [{ id: 'original' }] }] },
    { sessionId: 'workbench-B', method: 'loadScript', args: [{ steps: [{ id: 'fresh' }] }] },
  ]);
});

it('does not claim it stopped a borrowed workbench or interrupt its owner', async () => {
  const f = await fixture(false);
  expect(await f.stop()).toBe(false);
  await f.session.dispose();
  await f.assertHealthy();
  expect(f.loads()).toEqual([]);
  expect(f.child.kill).not.toHaveBeenCalled();
});

it('does not signal an exited child or a successor that owns its former address', async () => {
  const f = await fixture();
  f.child.finish('SIGTERM');
  f.identity.sessionId = 'workbench-B';
  await f.stop();
  await f.session.dispose();
  expect(f.child.kill).not.toHaveBeenCalled();
  expect(f.launch).toHaveBeenCalledTimes(1);
  expect(f.loads()).toEqual([]);
  await f.assertHealthy();
});

it('does not finish session disposal while the signalled workbench is still running', async () => {
  const f = await fixture();
  let disposed = false;
  const closing = f.session.dispose().then(() => { disposed = true; });
  await vi.waitFor(() => expect(f.child.kill).toHaveBeenCalledTimes(1));
  await setImmediate();
  expect.soft(disposed).toBe(false);
  f.child.finish();
  await closing;
  expect(f.child.kill).toHaveBeenCalledTimes(1);
});
