import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import { startWorkbench, stopWorkbench } from '../src/mcp/workbench';

// Exercise the real dispatcher and session at the disposal boundary used by
// stdio EOF. A borrowed workbench is an independent loopback health server.
vi.mock('../src/mcp/workbench', async importOriginal => {
  const workbench = await importOriginal<typeof import('../src/mcp/workbench')>();
  return {
    ...workbench,
    findExistingWorkbench: vi.fn(async () => undefined),
    startWorkbench: vi.fn(),
    stopWorkbench: vi.fn(workbench.stopWorkbench),
  };
});
const probe = vi.hoisted(() => ({
  rpc: vi.fn((_url: string) => { throw new Error('Stopped at the RPC connection boundary'); }),
}));
vi.mock('../src/transport/rpc-client', async importOriginal => ({
  ...await importOriginal<typeof import('../src/transport/rpc-client')>(),
  RpcClient: probe.rpc,
}));

afterEach(() => {
  vi.mocked(startWorkbench).mockReset();
  vi.clearAllMocks();
});

type Reply = Awaited<ReturnType<typeof dispatchTool>>;

function ownedChild(index: number) {
  const child = Object.assign(new EventEmitter(), {
    pid: 2_000_000_000 + index, exitCode: null as number | null, signalCode: null,
    kill: vi.fn((): boolean => {
      child.exitCode = 0;
      child.emit('exit', 0, null);
      return true;
    }),
  });
  return child;
}

function delayedWorkbench(port: number, reused: boolean) {
  const instances: Array<{ port: number; child?: ReturnType<typeof ownedChild> }> = [];
  const requests: Promise<Reply>[] = [];
  const url = (value: number) => 'http://127.0.0.1:' + value + '/';
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  // Produce a distinct child per actual call. Returning the same promise and
  // handle for duplicate launches would conceal a lost or overwritten child.
  vi.mocked(startWorkbench).mockImplementation(async options => {
    const requested = options?.port ?? port;
    if (typeof requested !== 'number' || !Number.isInteger(requested) || requested < 1 || requested > 65535) {
      throw new Error('Invalid workbench port in startup fixture');
    }
    const selected = reused ? port : requested;
    const child = reused ? undefined : ownedChild(instances.length);
    instances.push({ port: selected, child });
    await pending;
    return child ? { url: url(selected), reused: false, child: child as unknown as ChildProcess }
      : { url: url(port), reused: true };
  });
  const session = createLiveSession();
  function call(name: string, args: Record<string, unknown> = {}) {
    const reply = dispatchTool(name, args, session);
    requests.push(reply);
    return reply;
  }
  const connect = () => call('app.connect', { port: 9244 });
  const start = (requested = port) => call('workbench.start', { port: requested, cdpPort: 9244 });
  const stop = () => call('workbench.stop');
  const started = () => vi.waitFor(() => expect(instances.length).toBeGreaterThan(0));
  async function checkOwnership() {
    expect(instances.length).toBeGreaterThan(0);
    for (const { child } of instances) {
      if (!child) continue;
      expect.soft(child.kill, 'owned PID ' + child.pid).toHaveBeenCalledTimes(1);
      expect.soft(child.exitCode, 'owned PID ' + child.pid).toBe(0);
    }
    if (!reused) return;
    // A no-op release is legal. The external server must continue to serve
    // the same endpoint and no release may report that it stopped the server.
    const health = await fetch(url(port) + 'health', { signal: AbortSignal.timeout(1500) });
    expect(await health.json()).toMatchObject({ service: 'electron-auto-test', protocol: 1, port });
    const stops = vi.mocked(stopWorkbench).mock;
    for (const [i, [handle]] of stops.calls.entries()) {
      if (handle?.url === url(port)) {
        expect(await stops.results[i].value).toMatchObject({ stopped: false });
      }
    }
  }
  async function checkClosed() {
    const starts = instances.length;
    const attempts = probe.rpc.mock.calls.length;
    expect((await start()).ok).toBe(false);
    expect((await connect()).ok).toBe(false);
    await setImmediate();
    expect(instances).toHaveLength(starts);
    expect(probe.rpc).toHaveBeenCalledTimes(attempts);
    await checkOwnership();
  }
  return { port, session, connect, start, stop, started, release, instances, requests, checkOwnership, checkClosed };
}

async function exercise(reused: boolean, run: (f: ReturnType<typeof delayedWorkbench>) => Promise<void>) {
  const external = createServer((req, res) => {
    if (req.url !== '/health') { res.writeHead(404).end(); return; }
    res.setHeader('Connection', 'close');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, port: (external.address() as AddressInfo).port }));
  });
  try {
    if (reused) await new Promise<void>((resolve, reject) => external.once('error', reject).listen(0, '127.0.0.1', resolve));
    const f = delayedWorkbench(reused ? (external.address() as AddressInfo).port : 45671, reused);
    try { await run(f); }
    finally {
      f.release();
      await Promise.allSettled(f.requests);
      await f.session.dispose();
      await f.checkOwnership();
    }
  } finally {
    if (external.listening) {
      external.closeAllConnections();
      await new Promise<void>(resolve => external.close(() => resolve()));
    }
  }
}

function expectStarted(reply: Reply, port: number) {
  expect(reply).toMatchObject({ ok: true, data: { url: expect.any(String) } });
  if (reply.ok) expect(Number(new URL((reply.data as { url: string }).url).port)).toBe(port);
}

function observeStop(request: Promise<Reply>) {
  let received: Reply | undefined;
  const reply = request.then(result => { received = result; return result; });
  function expectPendingOrRefused() {
    // No process handle has reached this session yet. A later cleanup on
    // release must not make an early success receipt look legitimate.
    if (received?.ok) expect.soft(received.data).toMatchObject({ stopped: false });
    else if (received) expect.soft(received.error.trim()).not.toBe('');
  }
  return { reply, expectPendingOrRefused };
}

describe('late workbench startup during MCP session disposal', () => {
  it.each([
    { path: 'workbench.start', reused: false },
    { path: 'workbench.start', reused: true },
    { path: 'lazy app.connect', reused: false },
    { path: 'lazy app.connect', reused: true },
  ])('does not revive $path after EOF (reused=$reused)', async ({ path, reused }) => {
    await exercise(reused, async f => {
      const request = path === 'workbench.start' ? f.start() : f.connect();
      await vi.waitFor(() => expect(startWorkbench).toHaveBeenCalledTimes(1));
      expect(probe.rpc).not.toHaveBeenCalled();
      // Allow disposal to start first, including implementations which wait
      // for pending work before resolving their own disposal promise.
      const disposal = f.session.dispose();
      await setImmediate();
      expect(probe.rpc).not.toHaveBeenCalled();
      f.release();
      await Promise.all([request, disposal]);
      await f.checkOwnership();
      expect(probe.rpc).not.toHaveBeenCalled();
      await f.checkClosed();
    });
  });

  it('observes an RPC attempt when a live session receives the same default workbench', async () => {
    await exercise(true, async f => {
      const request = f.connect();
      f.release();
      expect((await request).ok).toBe(false);
      expect(startWorkbench).toHaveBeenCalledTimes(1);
      expect(probe.rpc).toHaveBeenCalledTimes(1);
    });
  });
});

describe('one current workbench per MCP session', () => {
  it.each(['http://127.0.0.1/', 'http://127.0.0.1:80/'])('rejects port 81 and keeps the owned default port at %s', async url => {
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected real HTTP probe'));
    const child = ownedChild(0);
    const launch = vi.mocked(startWorkbench).mockClear().mockResolvedValue({
      url, reused: false, child: child as unknown as ChildProcess,
    });
    const session = createLiveSession();
    const start = (port: number) => dispatchTool('workbench.start', { port }, session);
    async function expectDefaultPort() {
      const reply = await start(80);
      expect(reply).toMatchObject({ ok: true, data: { url: expect.any(String) } });
      if (reply.ok) expect(new URL((reply.data as { url: string }).url).href).toBe('http://127.0.0.1/');
    }
    try {
      await expectDefaultPort();
      const rejected = await start(81);
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.error).toMatch(/端口|工作台|冲突|port|workbench|conflict/i);
      await expectDefaultPort();
      expect(launch).toHaveBeenCalledTimes(1);
      expect(launch).toHaveBeenCalledWith(expect.objectContaining({ port: 80 }));
      expect(child.kill).not.toHaveBeenCalled();
      expect(child.exitCode).toBeNull();
    } finally {
      try { await session.dispose(); }
      finally { network.mockRestore(); }
    }
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.exitCode).toBe(0);
  });

  it.each([false, true])('shares concurrent explicit starts on the same port (reused=%s)', async reused => {
    await exercise(reused, async f => {
      const first = f.start();
      await f.started();
      const second = f.start();
      await setImmediate();
      f.release();
      for (const reply of await Promise.all([first, second])) expectStarted(reply, f.port);
      expect(f.instances).toHaveLength(1);
      if (!reused) expect(f.instances[0].child?.exitCode).toBeNull();
      await f.session.dispose();
      await f.checkClosed();
    });
  });

  it.each(['pending', 'ready'])('rejects a different port while preserving a %s owned workbench', async phase => {
    await exercise(false, async f => {
      const first = f.start();
      await f.started();
      if (phase === 'ready') {
        f.release();
        expectStarted(await first, f.port);
      }
      const conflict = f.start(f.port + 1);
      await setImmediate();
      f.release();
      expectStarted(await first, f.port);
      const rejected = await conflict;
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.error).toMatch(/端口|工作台|冲突|port|workbench|conflict/i);
      expectStarted(await f.start(), f.port);
      expect(f.instances).toHaveLength(1);
      expect(f.instances[0].child?.kill).not.toHaveBeenCalled();
      expect(f.instances[0].child?.exitCode).toBeNull();
      expect(await f.stop()).toMatchObject({ ok: true, data: { stopped: true } });
      await f.checkOwnership();
    });
  });

  it.each([
    { first: 'implicit', reused: false },
    { first: 'explicit', reused: false },
    { first: 'implicit', reused: true },
    { first: 'explicit', reused: true },
  ])('shares the compatible launch when $first starts first (reused=$reused)', async ({ first, reused }) => {
    await exercise(reused, async f => {
      const initial = first === 'implicit' ? f.connect() : f.start();
      await f.started();
      // The default launcher chooses its own actual port. Match it explicitly
      // even if a configured default differs from the fixture's fallback.
      const selected = first === 'implicit' ? f.instances[0].port : f.port;
      const other = first === 'implicit' ? f.start(selected) : f.connect();
      await setImmediate();
      f.release();
      const [explicit, implicit] = first === 'implicit'
        ? await Promise.all([other, initial]) : await Promise.all([initial, other]);
      expectStarted(explicit, selected);
      expect(f.instances).toHaveLength(1);
      // The deliberate RPC boundary error proves the implicit caller really
      // reached this exact workbench rather than failing before acquisition.
      expect(implicit.ok).toBe(false);
      expect(probe.rpc).toHaveBeenCalledTimes(1);
      expect(Number(new URL(probe.rpc.mock.calls[0][0]).port)).toBe(selected);
      if (!reused) expect(f.instances[0].child?.exitCode).toBeNull();
      await f.session.dispose();
      await f.checkClosed();
    });
  });

  it('never reports a successful stop and then restores the delayed instance', async () => {
    await exercise(false, async f => {
      const starting = f.start();
      await f.started();
      const stopping = observeStop(f.stop());
      await setImmediate();
      stopping.expectPendingOrRefused();
      f.release();
      const [start, stop] = await Promise.all([starting, stopping.reply]);
      expect(f.instances).toHaveLength(1);
      if (stop.ok && (stop.data as { stopped: boolean }).stopped) {
        await f.checkOwnership();
        // An explicit restart must acquire a fresh live handle.
        expectStarted(await f.start(), f.port);
        expect(f.instances).toHaveLength(2);
        expect(f.instances[1].child?.exitCode).toBeNull();
      } else {
        if (stop.ok) expect(stop.data).toMatchObject({ stopped: false });
        else expect(stop.error).toMatch(/启动|工作台|忙|等待|starting|workbench|busy|pending/i);
        expectStarted(start, f.port);
        expect(f.instances[0].child?.exitCode).toBeNull();
        expect(await f.stop()).toMatchObject({ ok: true, data: { stopped: true } });
        await f.checkOwnership();
      }
    });
  });

  it.each([false, true])('releases overlapping start, connect and stop on EOF (reused=%s)', async reused => {
    await exercise(reused, async f => {
      const explicit = f.start();
      await f.started();
      const implicit = f.connect();
      const samePort = f.start();
      const stop = observeStop(f.stop());
      await setImmediate();
      stop.expectPendingOrRefused();
      const disposal = f.session.dispose();
      await setImmediate();
      stop.expectPendingOrRefused();
      f.release();
      const [, , , stopReply] = await Promise.all([explicit, implicit, samePort, stop.reply, disposal]);
      expect(probe.rpc).not.toHaveBeenCalled();
      expect(f.instances).toHaveLength(1);
      if (reused && stopReply.ok) expect(stopReply.data).toMatchObject({ stopped: false });
      await f.checkClosed();
    });
  });
});
