import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as reservePort, type AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import * as workbench from '../src/mcp/workbench';

class Child extends EventEmitter {
  readonly pid = 2_000_000_001;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: Array<NodeJS.Signals | number> = [];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  acceptNormal = false;
  acceptForce = false;
  unref() {}
  kill(signal: NodeJS.Signals | number = 'SIGTERM') {
    this.signals.push(signal === 9 ? 'SIGKILL' : signal === 15 ? 'SIGTERM' : signal);
    const accepted = signal === 'SIGKILL' || signal === 9 ? this.acceptForce : this.acceptNormal;
    if (accepted) this.killed = true;
    return accepted;
  }
  exit(signal: NodeJS.Signals | null = null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = signal ? null : 0;
    this.signalCode = signal;
    this.emit('exit', this.exitCode, this.signalCode);
  }
}

async function fixture() {
  const child = new Child();
  const session = createLiveSession();
  const identity = { service: 'electron-auto-test', protocol: 1, sessionId: 'external-workbench' };
  const targets = [{ id: 'main', type: 'page', title: 'Controlled' }];
  const requests: Array<{ method: string; args: unknown[] }> = [];
  const external = createServer((req, res) => {
    if (req.url !== '/health') return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' }).end(JSON.stringify(identity));
  });
  const ws = new WebSocketServer({ server: external, path: '/kernel-ws' });
  ws.on('connection', socket => socket.on('message', bytes => {
    const { id, method, args } = JSON.parse(bytes.toString());
    requests.push({ method, args });
    const result = method === 'session.state'
      ? { sessionId: identity.sessionId, revision: 1, connected: true, connectedPort: 9244, mode: 'idle', targets }
      : method === 'listTargets' || method === 'refreshTargets' ? targets
      : method === 'loadScript' ? args[0] : { ok: true };
    socket.send(JSON.stringify({ id, ok: true, result }));
  }));
  const reservation = reservePort();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  // Guard against accidental PID-based termination. All signals in this
  // suite must go through the synthetic child's own handle.
  const byPid = vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('Unexpected PID signal'); });
  onTestFinished(async () => {
    release();
    child.exit();
    try { await session.dispose(); }
    finally {
      expect.soft(byPid).not.toHaveBeenCalled();
      vi.restoreAllMocks();
      child.stdout.destroy();
      child.stderr.destroy();
      for (const socket of ws.clients) socket.terminate();
      await new Promise<void>(resolve => ws.close(() => resolve()));
      external.closeAllConnections();
      for (const server of [reservation, external]) {
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }
  });
  await once(external.listen(0, '127.0.0.1'), 'listening');
  const port = (external.address() as AddressInfo).port;
  const url = 'http://127.0.0.1:' + port + '/';
  const { findExistingWorkbench, startWorkbench } = workbench;
  vi.spyOn(workbench, 'findExistingWorkbench').mockImplementation(probe => findExistingWorkbench(probe, port, port));
  const launch = vi.spyOn(workbench, 'startWorkbench').mockImplementation(options =>
    startWorkbench({ ...options, port, spawnUi: () => { throw new Error('Unexpected UI launch'); } }));
  const start = (requested = port) => dispatchTool('workbench.start', { port: requested }, session);
  const stop = () => dispatchTool('workbench.stop', {}, session);
  const dispose = () => session.dispose();
  const script = (id: string) => ({
    schema: 'electron-auto-test/step/v2', app: { name: 'controlled' },
    steps: [{ id, type: 'click', source: 'agent', locator: { testId: id } }],
  });
  const open = (id: string) => dispatchTool('script.open', { script: script(id) }, session);
  function ownNextLaunch() {
    launch.mockImplementationOnce(async () => {
      await pending;
      return { url, reused: false, child: child as unknown as ChildProcess, sessionId: 'owned-workbench' };
    });
  }
  async function timeout() {
    // Run the real launcher through its readiness deadline. No child is
    // actually spawned, and a readiness probe can never select a live UI.
    await once(reservation.listen(0, '127.0.0.1'), 'listening');
    const unused = (reservation.address() as AddressInfo).port;
    await new Promise<void>(resolve => reservation.close(() => resolve()));
    const probe = vi.fn(async () => false);
    const spawnUi = vi.fn(() => child as unknown as ChildProcess);
    launch.mockImplementationOnce(options => startWorkbench({ ...options, port: unused, probe, spawnUi, waitMs: 100 }));
    const reply = await start(unused);
    expect(spawnUi).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalled();
    expect(reply.ok).toBe(false);
    if (!reply.ok) expect(reply.error).toMatch(/超时|未就绪|timeout|timed out|not ready/i);
    expect(child.signals).toEqual(['SIGTERM']);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  }
  async function healthy() {
    const response = await fetch(url + 'health', { signal: AbortSignal.timeout(2000), redirect: 'error' });
    expect(await response.json()).toEqual(identity);
  }
  return { child, start, stop, dispose, launch, release, ownNextLaunch, timeout, healthy, requests, open, script,
    execute: (id: string) => dispatchTool('actions.execute_steps', { script: script(id) }, session),
    connect: () => dispatchTool('app.connect', { port: 9244 }, session),
  };
}

it.each([false, true])('keeps the timed-out child until a confirmed stop (signal accepted=%s)', async accepted => {
  const f = await fixture();
  f.child.acceptNormal = accepted;
  await f.timeout();
  expect.soft((await f.open('abandoned')).ok).toBe(false);
  expect.soft((await f.execute('not-for-B')).ok).toBe(false);
  expect.soft((await f.connect()).ok).toBe(false);
  expect.soft((await f.start()).ok).toBe(false);
  expect.soft(f.launch).toHaveBeenCalledTimes(1);
  expect.soft(f.requests).toEqual([]);
  f.child.acceptNormal = true;
  let settled = false;
  const retry = f.stop().finally(() => { settled = true; });
  await setImmediate();
  expect.soft(settled).toBe(false);
  expect.soft(f.child.signals).not.toContain('SIGKILL');
  if (!accepted) expect.soft(f.child.signals).toEqual(['SIGTERM', 'SIGTERM']);
  f.child.exit();
  expect.soft(await retry).toMatchObject({ ok: true, data: { stopped: true } });
  expect(await f.start()).toMatchObject({ ok: true, data: { reused: true } });
  expect(await f.open('fresh')).toMatchObject({ ok: true, data: { opened: true } });
  expect(f.requests.filter(request => request.method !== 'session.state'))
    .toEqual([{ method: 'loadScript', args: [f.script('fresh')] }]);
  // The same connection and execution paths must work once the old handle
  // has been released. An invalid tool request cannot count as a safe refusal.
  expect(await f.connect()).toMatchObject({ ok: true, data: { connected: true, port: 9244 } });
  expect(await f.execute('fresh-action')).toMatchObject({ ok: true, data: { ok: true } });
  expect(f.requests.filter(request => request.method === 'connect')).toMatchObject([{ args: [{ port: 9244 }] }]);
  expect(f.requests.filter(request => request.method === 'playback').map(request => request.args[0]))
    .toEqual([f.script('fresh-action')]);
}, 25_000);

it.each([false, true])('EOF reclaims an unconfirmed timed-out launch without an explicit stop (accepted=%s)', async accepted => {
  const f = await fixture();
  f.child.acceptNormal = accepted;
  await f.timeout();
  // A dispose implementation can reuse the unconfirmed startup stop or
  // try one more ordinary signal. Neither is evidence of process exit.
  f.child.acceptNormal = false;
  f.child.acceptForce = true;
  let settled = false;
  const closing = f.dispose().finally(() => { settled = true; });
  await vi.waitFor(() => expect(settled || f.child.signals.includes('SIGKILL')).toBe(true), { timeout: 10_000 });
  await setImmediate();
  expect.soft(settled).toBe(false);
  expect([['SIGTERM', 'SIGKILL'], ['SIGTERM', 'SIGTERM', 'SIGKILL']]).toContainEqual(f.child.signals);
  const count = f.child.signals.length;
  f.child.exit('SIGKILL');
  await closing;
  await f.dispose();
  expect(f.child.signals).toHaveLength(count);
  expect(f.launch).toHaveBeenCalledTimes(1);
  expect(f.requests).toEqual([]);
  await f.healthy();
}, 25_000);

it('EOF escalates an in-flight explicit stop of a timed-out launch and waits for the same child', async () => {
  const f = await fixture();
  await f.timeout();
  f.child.acceptNormal = true;
  f.child.acceptForce = true;
  let stopSettled = false;
  const stopping = f.stop().then(reply => {
    stopSettled = true;
    return { reply, exitCode: f.child.exitCode, signalCode: f.child.signalCode };
  });
  // The first SIGTERM belongs to failed startup, the second to the explicit
  // retry. EOF must join that retry without sending a third ordinary signal.
  await vi.waitFor(() => expect(f.child.signals).toEqual(['SIGTERM', 'SIGTERM']));
  await setImmediate();
  expect(stopSettled).toBe(false);
  let disposed = false;
  const closing = f.dispose().finally(() => { disposed = true; });
  await setImmediate();
  expect.soft(disposed).toBe(false);
  expect.soft(f.child.signals).toEqual(['SIGTERM', 'SIGTERM']);
  await vi.waitFor(() => expect(disposed || f.child.signals.includes('SIGKILL')).toBe(true), { timeout: 10_000 });
  await setImmediate();
  expect.soft(disposed).toBe(false);
  expect.soft(f.child.signals).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL']);
  expect(f.child.exitCode).toBeNull();
  expect(f.child.signalCode).toBeNull();
  f.child.exit('SIGKILL');
  const [{ reply, exitCode, signalCode }] = await Promise.all([stopping, closing]);
  // The explicit stop may time out independently or wait for EOF cleanup.
  expect(reply).toMatchObject({ ok: true, data: { stopped: expect.any(Boolean) } });
  if (exitCode === null && signalCode === null) expect(reply).toMatchObject({ data: { stopped: false } });
  await f.dispose();
  expect(f.child.signals).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL']);
  expect(f.launch).toHaveBeenCalledTimes(1);
  expect(f.requests).toEqual([]);
  await f.healthy();
}, 25_000);

it.each([
  { when: 'ready', accepted: false },
  { when: 'late', accepted: false },
  { when: 'ready', accepted: true },
])('EOF escalates only on the owned $when child and waits for exit (normal signal accepted=$accepted)', async ({
  when, accepted,
}) => {
  const f = await fixture();
  f.ownNextLaunch();
  f.child.acceptNormal = accepted;
  f.child.acceptForce = true;
  const starting = f.start();
  await vi.waitFor(() => expect(f.launch).toHaveBeenCalledTimes(1));
  if (when === 'ready') {
    f.release();
    expect(await starting).toMatchObject({ ok: true, data: { reused: false } });
  }
  let settled = false;
  const closing = f.dispose().finally(() => { settled = true; });
  if (when === 'late') {
    await setImmediate();
    expect.soft(settled).toBe(false);
    expect.soft(f.child.signals).toEqual([]);
    f.release();
  }
  await vi.waitFor(() => expect(settled || f.child.signals.length >= 2).toBe(true), { timeout: 10_000 });
  await setImmediate();
  expect.soft(f.child.signals).toEqual(['SIGTERM', 'SIGKILL']);
  expect.soft(settled).toBe(false);
  f.child.exit('SIGKILL');
  await closing;
  if (when === 'late') expect((await starting).ok).toBe(false);
  await f.dispose();
  expect(f.child.signals).toEqual(['SIGTERM', 'SIGKILL']);
  await f.healthy();
  expect(f.requests).toEqual([]);
}, 15_000);

it('does not escalate when the owned process exits after the ordinary EOF signal', async () => {
  const f = await fixture();
  f.ownNextLaunch();
  f.child.acceptNormal = true;
  f.release();
  expect(await f.start()).toMatchObject({ ok: true, data: { reused: false } });
  const closing = f.dispose();
  await vi.waitFor(() => expect(f.child.signals).toEqual(['SIGTERM']));
  f.child.exit();
  await closing;
  await f.dispose();
  expect(f.child.signals).toEqual(['SIGTERM']);
  await f.healthy();
});

it.each([false, true])('warns on stderr and retries disposal if forced exit was not confirmed (accepted=%s)', async accepted => {
  const f = await fixture();
  f.ownNextLaunch();
  f.release();
  expect(await f.start()).toMatchObject({ ok: true, data: { reused: false } });
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  f.child.acceptForce = accepted;
  await f.dispose();
  expect.soft(f.child.signals).toEqual(['SIGTERM', 'SIGKILL']);
  expect.soft(f.child.exitCode).toBeNull();
  expect.soft(f.child.signalCode).toBeNull();
  const warning = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
  expect.soft(warning).toMatch(/工作台|workbench/i);
  expect.soft(warning).toMatch(/未确认|未退出|无法|失败|未能|not confirmed|failed|unable|still running/i);
  const prior = f.child.signals.length;
  f.child.acceptNormal = true;
  f.child.acceptForce = true;
  let settled = false;
  const retry = f.dispose().finally(() => { settled = true; });
  await setImmediate();
  expect.soft(settled).toBe(false);
  expect.soft(f.child.signals.length).toBeGreaterThan(prior);
  f.child.exit();
  await retry;
  const count = f.child.signals.length;
  await f.dispose();
  expect(f.child.signals).toHaveLength(count);
  await f.healthy();
}, 25_000);

it('does not force a borrowed workbench on EOF', async () => {
  const f = await fixture();
  expect(await f.start()).toMatchObject({ ok: true, data: { reused: true } });
  expect(await f.open('borrowed')).toMatchObject({ ok: true, data: { opened: true } });
  await f.dispose();
  await f.healthy();
  expect(f.child.signals).toEqual([]);
  expect(f.requests.filter(request => request.method !== 'session.state'))
    .toEqual([{ method: 'loadScript', args: [f.script('borrowed')] }]);
});
