import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { dispatchTool } from '../src/mcp/dispatch';
import { launchOwnedTarget } from '../src/mcp/launch-target';
import { createLiveSession } from '../src/mcp/session';
import { windowsTargetRuntime, type TargetRuntime } from '../src/mcp/target-process';

const root = fileURLToPath(new URL('../', import.meta.url));

function handle(pid: number) {
  const child = Object.assign(new EventEmitter(), {
    pid, exitCode: null as number | null, signalCode: null,
    kill: vi.fn(() => true),
  });
  function exit() {
    if (child.exitCode !== null) return;
    child.exitCode = 0;
    child.emit('exit', 0, null);
  }
  return { child, process: child as unknown as ChildProcess, exit };
}

it.each([
  { identity: 'changed', exits: true },
  { identity: 'foreign', exits: true },
  { identity: 'unidentified', exits: true },
  { identity: 'exited-during-check', exits: true },
  { identity: 'owned', exits: true },
  { identity: 'owned', exits: false },
])('checks identity on the close socket and waits for OS exit ($identity, exits=$exits)', async ({ identity, exits }) => {
  const original = handle(2_000_000_000);
  const connections: string[][] = [];
  const premature: number[] = [];
  const stalePids: number[] = [];
  let allowReply!: () => void;
  const identityGate = new Promise<void>(resolve => { allowReply = resolve; });
  let stopping: Promise<boolean> | undefined;
  let acknowledged = false;
  const returned: boolean[] = [];
  const server = createServer((_request, response) => {
    const { port } = server.address() as AddressInfo;
    response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    response.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/same' }));
  });
  const peers = new WebSocketServer({ server, path: '/devtools/browser/same' });
  peers.on('connection', socket => {
    const index = connections.length;
    const samePid = identity === 'owned' || identity === 'exited-during-check';
    const pid = original.child.pid + (samePid ? 0 : identity === 'changed' ? index : 1);
    const processInfo = identity === 'unidentified' ? [] : [{ type: 'browser', id: pid }];
    let answered = false;
    const methods: string[] = [];
    connections.push(methods);
    socket.on('message', async packet => {
      const { method, id } = JSON.parse(packet.toString());
      methods.push(method);
      if (method === 'SystemInfo.getProcessInfo') {
        await identityGate;
        if (original.child.exitCode !== null) stalePids.push(pid);
        if (socket.readyState !== socket.OPEN) return;
        socket.send(JSON.stringify({ id, result: { processInfo } }));
        answered = true;
        return;
      }
      if (method === 'Browser.close') {
        if (!answered) premature.push(index);
        socket.send(JSON.stringify({ id, result: {} }), error => { if (!error) acknowledged = true; });
        return;
      }
      socket.send(JSON.stringify({ id, result: {} }));
    });
  });
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    stopping = windowsTargetRuntime.terminate(original.process, port).then(result => {
      returned.push(result);
      return result;
    });
    await vi.waitFor(() => expect(connections[0]?.[0]).toBe('SystemInfo.getProcessInfo'), { timeout: 2500 });
    expect(connections.flat()).not.toContain('Browser.close');
    if (identity === 'exited-during-check') {
      expect(returned).toEqual([]);
      original.exit();
      allowReply();
      expect(await stopping).toBe(true);
      // A client may drop the socket on exit or receive the old PID. Wait for
      // all peer traffic to finish before asserting neither path sent close.
      await vi.waitFor(() => {
        expect(stalePids).toContain(original.child.pid);
        expect(peers.clients.size).toBe(0);
      }, { timeout: 2500 });
      expect(connections.flat()).not.toContain('Browser.close');
      expect(original.child.kill).not.toHaveBeenCalled();
      return;
    }
    allowReply();
    await vi.waitFor(() => expect(acknowledged || original.child.kill.mock.calls.length > 0).toBe(true),
      { timeout: 3500 });
    // The socket may have replied and disconnected, or the OS may have
    // accepted a kill request. Neither event is an exit notification.
    await delay(100);
    expect(returned).toEqual([]);
    expect(original.child.exitCode).toBeNull();
    if (identity === 'owned') expect(acknowledged).toBe(true);
    if (acknowledged) expect(original.child.kill).not.toHaveBeenCalled();
    if (exits) original.exit();
    const stopped = await stopping;
    expect(premature).toEqual([]);
    const closes = connections.flat().filter(method => method === 'Browser.close');
    if (identity === 'changed') expect(connections.slice(1).flat()).not.toContain('Browser.close');
    if (identity !== 'owned') {
      if (identity !== 'changed') expect(closes).toHaveLength(0);
      else if (!acknowledged) expect(connections.slice(1).flat()).toContain('SystemInfo.getProcessInfo');
    }
    expect(closes).toHaveLength(acknowledged ? 1 : 0);
    expect(original.child.kill).toHaveBeenCalledTimes(acknowledged && exits ? 0 : 1);
    expect(original.child.exitCode).toBe(exits ? 0 : null);
    expect(stopped).toBe(exits);
  } finally {
    allowReply();
    original.exit();
    await stopping?.catch(() => {});
    for (const socket of peers.clients) socket.terminate();
    await new Promise<void>(resolve => peers.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 17_000); // A non-exiting process consumes both the 6 s grace and the 5 s termination wait.

// Supply only a controlled OS runtime. Keep launchOwnedTarget, its returned
// stop operation, the live session's ownership registry and MCP dispatch real.
vi.mock('../src/mcp/launch-target', async importOriginal => ({
  ...await importOriginal<typeof import('../src/mcp/launch-target')>(),
  launchOwnedTarget: vi.fn(),
  runLaunchTarget: vi.fn(async () => { throw new Error('Uncontrolled desktop launch forbidden in this fixture'); }),
}));

async function controlledSession() {
  const launch = await vi.importActual<typeof import('../src/mcp/launch-target')>('../src/mcp/launch-target');
  const port = 42868;
  const instances: ReturnType<typeof handle>[] = [];
  const requests: number[] = [];
  let finish!: (success: boolean) => void;
  const pending = new Promise<boolean>(resolve => { finish = resolve; });
  let blocked = true;
  const runtime: TargetRuntime = {
    resolveExecutable: async () => 'C:\\Fixture\\desktop.exe',
    freePort: async requested => requested,
    createProfile: async () => 'C:\\Fixture\\profile-' + instances.length,
    spawn: () => {
      const instance = handle(2_000_000_000 + instances.length);
      instances.push(instance);
      return instance.process;
    },
    ready: async () => {},
    ownsPort: async (pid, candidate) => candidate === port && instances.at(-1)?.child.pid === pid,
    terminate: async (process, candidate) => {
      const instance = instances.find(entry => entry.process === process);
      if (!instance || candidate !== port) throw new Error('Unexpected stop handle or port');
      requests.push(instance.child.pid);
      if (blocked && !await pending) return false;
      // The caller controls exit separately from accepting the stop request.
      if (instance.child.exitCode === null) await once(instance.child, 'exit');
      return true;
    },
  };
  vi.mocked(launchOwnedTarget).mockImplementation(options => launch.launchOwnedTarget({ ...options, runtime }));
  const session = createLiveSession(root);
  function release(success: boolean) { blocked = false; finish(success); }
  const start = async () => {
    const reply = await dispatchTool('launch-target', { name: 'vscode', port }, session);
    expect(reply).toMatchObject({ ok: true, data: { name: 'vscode', port } });
  };
  const stop = () => dispatchTool('target.stop', { port }, session);
  async function stopAndExit(instance: ReturnType<typeof handle>) {
    const count = requests.length;
    const result = stop();
    await vi.waitFor(() => expect(requests.slice(count)).toEqual([instance.child.pid]));
    instance.exit();
    return result;
  }
  const stopped = { ok: true, data: { port, stopped: true } };
  async function dispose() {
    release(false);
    for (const instance of instances) instance.exit();
    try { await session.dispose(); }
    finally { vi.mocked(launchOwnedTarget).mockReset(); }
  }
  return { start, stop, stopAndExit, stopped, instances, requests, release, dispose };
}

// The live session manages Windows launch handles. Other platforms use the
// manual launcher, which is deliberately disabled above even on a regression.
describe.runIf(process.platform === 'win32')('UC-01 explicit stop in one MCP session', () => {
  function expectUnstopped(reply: Awaited<ReturnType<typeof dispatchTool>>) {
    if (reply.ok) expect(reply.data).toMatchObject({ stopped: false });
    else expect(reply.error).toBeTruthy();
  }

  it.each([true, false])('retains a new instance when an old stop completes late (success=%s)', async success => {
    const f = await controlledSession();
    try {
      await f.start();
      const old = f.instances[0];
      const stopping = f.stop().then(reply => ({ reply, exitAtReturn: old.child.exitCode }));
      await vi.waitFor(() => expect(f.requests).toEqual([old.child.pid]));
      // Its port is free before the caller receives the original stop result.
      await f.start();
      expect(f.instances).toHaveLength(2);
      const next = f.instances[1];
      expect(next.child.pid).not.toBe(old.child.pid);
      f.release(success);
      await setImmediate();
      if (success) old.exit();
      const { reply, exitAtReturn } = await stopping;
      if (success) {
        expect(reply).toMatchObject(f.stopped);
        expect(exitAtReturn).toBe(0);
      } else expectUnstopped(reply);
      expect(old.child.exitCode).toBe(success ? 0 : null);
      expect(next.child.exitCode).toBeNull();
      expect(f.requests).toEqual([old.child.pid]);
      expect(await f.stopAndExit(next)).toMatchObject(f.stopped);
      expect(f.requests).toEqual([old.child.pid, next.child.pid]);
      expect(next.child.exitCode).toBe(0);
    } finally { await f.dispose(); }
  });

  it.each([true, false])('sends one close for overlapping stops and permits retry after failure (success=%s)', async success => {
    const f = await controlledSession();
    try {
      await f.start();
      const owned = f.instances[0];
      // Capture the exit state in each caller's continuation. Comparing it
      // only after Promise.all would hide an early success from either caller.
      const observe = () => f.stop().then(reply => ({ reply, exitAtReturn: owned.child.exitCode }));
      const first = observe();
      await vi.waitFor(() => expect(f.requests).toEqual([owned.child.pid]));
      const second = observe();
      await setImmediate();
      expect(owned.child.exitCode).toBeNull();
      f.release(success);
      await setImmediate();
      if (success) owned.exit();
      const replies = await Promise.all([first, second]);
      expect(f.requests).toEqual([owned.child.pid]);
      if (success) {
        expect(replies[0].reply).toMatchObject(f.stopped);
        for (const { reply, exitAtReturn } of replies) {
          if (reply.ok && (reply.data as { stopped?: boolean }).stopped === true) {
            expect(exitAtReturn).toBe(0);
            expect(reply).toMatchObject(f.stopped);
          } else expectUnstopped(reply);
        }
        expect(owned.child.exitCode).toBe(0);
      } else {
        for (const { reply } of replies) expectUnstopped(reply);
        expect(owned.child.exitCode).toBeNull();
        expect(await f.stopAndExit(owned)).toMatchObject(f.stopped);
        expect(f.requests).toEqual([owned.child.pid, owned.child.pid]);
        expect(owned.child.exitCode).toBe(0);
      }
    } finally { await f.dispose(); }
  });
});
