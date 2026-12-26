import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import * as workbench from '../src/mcp/workbench';

const A = 'workbench-A';
const B = 'workbench-B';

class Child extends EventEmitter {
  readonly pid = 2_000_000_001;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  unref() {}
  finish(signal: NodeJS.Signals | null = null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = signal ? null : 0;
    this.signalCode = signal;
    this.emit('exit', this.exitCode, this.signalCode);
  }
  kill = vi.fn(() => { this.finish('SIGTERM'); return true; });
}

function draft(id: string) {
  return { schema: 'electron-auto-test/step/v2', app: { name: 'controlled' },
    steps: [{ id, type: 'click', source: 'agent', locator: { testId: id } }] };
}

async function fixture(exitAtReady?: 'exit' | 'signal') {
  const child = new Child();
  const session = createLiveSession();
  const owner = { http: A, ws: A, exitOnState: false, exitOnHealth: false };
  const probes: string[] = [];
  let nextLink = 0;
  const calls: { link: number; owner: string; method: string; args: unknown[] }[] = [];
  const http = createServer((request, response) => {
    if (request.url !== '/health') return response.writeHead(404).end();
    const sessionId = owner.http;
    probes.push(sessionId);
    response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    response.write(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId }));
    if (owner.exitOnHealth) {
      // A's valid reply is already in flight when A exits and B takes over.
      owner.exitOnHealth = false;
      child.finish();
      owner.http = owner.ws = B;
    }
    response.end();
  });
  const sockets = new WebSocketServer({ server: http, path: '/kernel-ws' });
  sockets.on('connection', socket => {
    const link = ++nextLink;
    const sessionId = owner.ws;
    socket.on('message', raw => {
      const { id, method, args = [] } = JSON.parse(raw.toString());
      calls.push({ link, owner: sessionId, method, args });
      if (method === 'session.state' && owner.exitOnState) child.finish();
      const result = method === 'session.state'
        ? { sessionId, revision: 1, connected: false, mode: 'idle', targets: [] }
        : args[0];
      socket.send(JSON.stringify({ id, ok: true, result }));
    });
  });
  onTestFinished(async () => {
    child.finish();
    try { await session.dispose(); }
    finally {
      vi.restoreAllMocks();
      child.stdout.destroy();
      child.stderr.destroy();
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>(resolve => sockets.close(() => resolve()));
      http.closeAllConnections();
      if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
    }
  });

  // Leave the port vacant for the real launcher's preflight. Only spawnUi
  // substitutes for the process. HTTP and kernel WS both accept a real draft.
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const { port } = http.address() as AddressInfo;
  await new Promise<void>(resolve => http.close(() => resolve()));
  const url = 'http://localhost:' + port + '/';
  const spawnUi = vi.fn(() => {
    http.listen(port, '127.0.0.1', () => {
      child.stdout.write('可视化蒙版面板已启动: ' + url + '  sessionId=' + A + '  (Ctrl+C 退出)\r\n');
      if (exitAtReady) child.finish(exitAtReady === 'signal' ? 'SIGTERM' : null);
    });
    return child as unknown as ChildProcess;
  });
  const { startWorkbench, findExistingWorkbench } = workbench;
  vi.spyOn(workbench, 'findExistingWorkbench').mockImplementation(probe => findExistingWorkbench(probe, port, port));
  vi.spyOn(workbench, 'startWorkbench').mockImplementation(options =>
    startWorkbench({ ...options, port, spawnUi: () => { throw new Error('Unexpected process launch'); } }))
    .mockImplementationOnce(options => startWorkbench({ ...options, port, spawnUi, waitMs: 2000 }));
  const start = () => dispatchTool('workbench.start', { port }, session);
  const open = (id: string) => dispatchTool('script.open', { script: draft(id) }, session);
  const loads = () => {
    const checked = new Set<number>();
    const business = [];
    for (const { link, ...call } of calls) {
      if (call.method === 'session.state') {
        expect(call.args).toEqual([]);
        checked.add(link);
      } else {
        expect(checked.has(link), 'RPC before session.state on socket ' + link).toBe(true);
        business.push(call);
      }
    }
    return business;
  };
  return { child, owner, probes, calls, start, open, loads, spawnUi, url };
}

async function expectExplicitSelection(f: Awaited<ReturnType<typeof fixture>>) {
  Object.assign(f.owner, { http: B, ws: B, exitOnState: false });
  expect.soft((await f.open('still-private')).ok).toBe(false);
  expect.soft(f.loads()).toEqual([]);
  expect(await f.start()).toMatchObject({ ok: true, data: { reused: true } });
  expect(f.loads()).toEqual([]);
  expect(await f.open('fresh')).toMatchObject({ ok: true, data: { opened: true } });
  expect(f.loads()).toEqual([{ owner: B, method: 'loadScript', args: [draft('fresh')] }]);
  expect(f.spawnUi).toHaveBeenCalledTimes(1);
}

it.each(['exit', 'signal'] as const)('does not publish a ready URL followed immediately by %s', async mode => {
  const f = await fixture(mode);
  expect.soft((await f.start()).ok).toBe(false);
  expect(f.spawnUi).toHaveBeenCalledTimes(1);
  expect(f.child.exitCode ?? f.child.signalCode).toBe(mode === 'exit' ? 0 : 'SIGTERM');
  await expectExplicitSelection(f);
  expect(f.child.kill).not.toHaveBeenCalled();
});

it('checks the original workbench before sending the first draft exactly once', async () => {
  const f = await fixture();
  const started = await f.start();
  expect(started).toMatchObject({ ok: true, data: { reused: false } });
  if (started.ok) expect(new URL((started.data as { url: string }).url).href).toBe(f.url);
  expect(f.spawnUi).toHaveBeenCalledTimes(1);
  expect(await f.open('first')).toMatchObject({ ok: true, data: { opened: true } });
  expect(f.probes).toContain(A);
  expect(f.calls[0]).toMatchObject({ owner: A, method: 'session.state', args: [] });
  expect(f.loads()).toEqual([{ owner: A, method: 'loadScript', args: [draft('first')] }]);
});

it('reuses a healthy A on repeated workbench.start and sends its first draft once', async () => {
  const f = await fixture();
  const byPid = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid !== f.child.pid || signal !== 0) throw new Error('Unexpected PID signal');
    return true as const;
  });
  expect(await f.start()).toMatchObject({ ok: true, data: { reused: false } });
  const before = f.probes.length;
  const recheck = await f.start();
  expect(recheck.ok).toBe(true);
  if (recheck.ok) expect(new URL((recheck.data as { url: string }).url).href).toBe(f.url);
  expect(f.probes.slice(before)).toContain(A);
  expect(f.loads()).toEqual([]);
  expect(await f.open('first')).toMatchObject({ ok: true, data: { opened: true } });
  expect(f.loads()).toEqual([{ owner: A, method: 'loadScript', args: [draft('first')] }]);
  expect(f.spawnUi).toHaveBeenCalledTimes(1);
  expect(f.child.exitCode).toBeNull();
  expect(f.child.signalCode).toBeNull();
  expect(f.child.kill).not.toHaveBeenCalled();
  expect(byPid.mock.calls.every(([pid, signal]) => pid === f.child.pid && signal === 0)).toBe(true);
});

it('rejects a repeated workbench.start when A exits during its health check', async () => {
  const f = await fixture();
  // Model a live PID for a zero-signal existence check only. Never signal a real process.
  const byPid = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid !== f.child.pid || signal !== 0) throw new Error('Unexpected PID signal');
    if (f.child.exitCode !== null || f.child.signalCode !== null) {
      throw Object.assign(new Error('Process exited'), { code: 'ESRCH' });
    }
    return true as const;
  });
  expect(await f.start()).toMatchObject({ ok: true, data: { reused: false } });
  expect(f.child.exitCode).toBeNull();
  const before = f.probes.length;
  f.owner.exitOnHealth = true;
  const recheck = await f.start();
  expect(f.probes.slice(before)[0]).toBe(A);
  expect(f.child.exitCode).toBe(0);
  expect(f.owner).toMatchObject({ http: B, ws: B });
  expect.soft(recheck.ok).toBe(false);
  expect.soft(recheck).not.toHaveProperty('data.url');
  await expectExplicitSelection(f);
  expect(byPid.mock.calls.every(([pid, signal]) => pid === f.child.pid && signal === 0)).toBe(true);
  expect(f.child.kill).not.toHaveBeenCalled();
});

it.each([
  { http: B, ws: B, exit: 'before-probe' },
  { http: B, ws: B, exit: 'before' },
  { http: B, ws: B, exit: 'unobserved' },
  { http: A, ws: B, exit: 'unobserved' },
  { http: B, ws: A, exit: 'unobserved' },
  { http: A, ws: A, exit: 'during' },
])('refuses the first draft with HTTP=$http WS=$ws and exit=$exit until explicit selection', async ({
  http, ws, exit,
}) => {
  const f = await fixture();
  // The process report is the sole evidence of A if B already serves the
  // very first health probe, even when that probe occurs inside start().
  if (exit === 'before-probe') Object.assign(f.owner, { http, ws });
  const started = await f.start();
  expect(f.spawnUi).toHaveBeenCalledTimes(1);
  if (exit === 'before-probe' && !started.ok) expect(started.error).toMatch(/\S/);
  else expect(started).toMatchObject({ ok: true, data: { reused: false } });
  Object.assign(f.owner, { http, ws, exitOnState: exit === 'during' });
  if (exit === 'before') f.child.finish();
  expect.soft((await f.open('private')).ok).toBe(false);
  if (exit === 'during') {
    expect(f.calls[0]).toMatchObject({ owner: A, method: 'session.state', args: [] });
    expect(f.child.exitCode).toBe(0);
  }
  expect.soft(f.loads()).toEqual([]);

  f.child.finish();
  await expectExplicitSelection(f);
});
