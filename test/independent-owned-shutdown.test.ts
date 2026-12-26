import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cdp from '../src/cdp/launch-process';
import { launchOwnedTarget } from '../src/mcp/launch-target';
import { windowsTargetRuntime, type TargetRuntime } from '../src/mcp/target-process';

const port = 9244;
const endpoint = 'ws://127.0.0.1:9244/devtools/browser/owned';
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(process, 'kill').mockReturnValue(true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function target() {
  const discover = vi.spyOn(cdp, 'localBrowserEndpoint').mockResolvedValue(endpoint);
  // A successful kill() only acknowledges the request. The OS confirms exit separately.
  const child = Object.assign(new EventEmitter(), {
    pid: 2_000_000_000,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(() => true),
  });
  // Reading a URL conveys no ownership. Only the connected browser can supply
  // the PID, and only a still-live owner may issue the close on that socket.
  const identify = vi.fn(async (): Promise<number | undefined> => child.pid);
  const reply = vi.fn(async (): Promise<unknown> => ({}));
  const send = vi.spyOn(cdp, 'sendBrowserCommand').mockImplementation(async (_url, _method, owner) => {
    if (typeof owner?.confirm !== 'function') throw new Error('Browser.close requires a live owner check');
    if (await identify() !== owner.pid || !await owner.confirm()) return undefined;
    return reply();
  });
  function exit(signal: NodeJS.Signals | null = null) {
    child.exitCode = signal ? null : 0;
    child.signalCode = signal;
    child.emit('exit', child.exitCode, child.signalCode);
  }
  const results: boolean[] = [];
  async function stop() {
    results.push(await windowsTargetRuntime.terminate(child as unknown as ChildProcess, port));
  }
  function checkCalls(kills: number, close = true, connected = true) {
    expect(discover.mock.calls).toEqual([[port]]);
    expect(send.mock.calls).toEqual(connected
      ? [[endpoint, 'Browser.close', { pid: child.pid, confirm: expect.any(Function) }]]
      : []);
    expect(identify).toHaveBeenCalledTimes(connected ? 1 : 0);
    expect(reply).toHaveBeenCalledTimes(close ? 1 : 0);
    expect(child.kill).toHaveBeenCalledTimes(kills);
    expect(process.kill).not.toHaveBeenCalled();
    expect(child.listenerCount('exit')).toBe(0);
  }
  return { discover, send, identify, reply, child, exit, stop, results, checkCalls };
}

it.each(['reply', 'disconnect'])('allows four seconds for a normal exit after CDP %s', async response => {
  const app = target();
  if (response === 'disconnect') app.reply.mockRejectedValueOnce(new Error('socket closed'));
  const stopped = app.stop();
  await advance(4_000);
  expect(app.reply).toHaveBeenCalledTimes(1);
  expect(app.child.kill).not.toHaveBeenCalled();
  expect(app.results).toEqual([]);
  app.exit();
  await advance(0);
  expect(app.results).toEqual([true]);
  await stopped;
  await advance(12_000);
  app.checkCalls(0);
});

it('finishes on actual exit even while the close response is pending', async () => {
  const app = target();
  app.reply.mockImplementationOnce(() => new Promise(resolve => setTimeout(resolve, 1_500)));
  const stopped = app.stop();
  await advance(123);
  expect(app.reply).toHaveBeenCalledTimes(1);
  expect(app.results).toEqual([]);
  app.exit();
  await advance(0);
  expect(app.results).toEqual([true]);
  await stopped;
  await advance(12_000);
  app.checkCalls(0);
});

it('counts the close response time within six seconds, then confirms a delayed signal exit', async () => {
  const app = target();
  // Ownership checks precede the grace period. Waiting for the close response consumes it.
  app.discover.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(endpoint), 800)));
  app.reply.mockImplementationOnce(() => new Promise(resolve => setTimeout(resolve, 1_500)));
  const stopped = app.stop();
  await advance(800 + 5_999);
  expect(app.child.kill).not.toHaveBeenCalled();
  await advance(1);
  expect(app.child.kill).toHaveBeenCalledTimes(1);
  await advance(4_000);
  expect(app.results).toEqual([]);
  app.exit('SIGTERM');
  await advance(0);
  expect(app.results).toEqual([true]);
  await stopped;
  app.checkCalls(1);
});

it('reports failure five seconds after a single accepted termination without actual exit', async () => {
  const app = target();
  const stopped = app.stop();
  await advance(6_000 + 4_999);
  expect(app.reply).toHaveBeenCalledTimes(1);
  expect(app.child.kill).toHaveBeenCalledTimes(1);
  expect(app.results).toEqual([]);
  await advance(1);
  expect(app.results).toEqual([false]);
  await stopped;
  app.checkCalls(1);
});

it('preserves a readiness failure and tells the caller when the application could not be cleaned up', async () => {
  const app = target();
  const cause = 'CDP readiness timeout: no usable page in specimen 73';
  const runtime: TargetRuntime = {
    resolveExecutable: async () => 'C:\\Fixture\\desktop.exe',
    freePort: async requested => requested,
    createProfile: async () => 'C:\\Fixture\\profile-73',
    spawn: () => app.child as unknown as ChildProcess,
    ready: async () => { throw new Error(cause); },
    ownsPort: async () => true,
    terminate: windowsTargetRuntime.terminate,
  };
  // The debugger answers but no page becomes ready. Neither a close reply
  // nor an accepted kill request removes this still-running application.
  const outcome = launchOwnedTarget({
    root: fileURLToPath(new URL('../', import.meta.url)), name: 'vscode', port, runtime,
  }).then(() => undefined, (error: unknown) => error);
  await advance(12_000);
  const error = await outcome;
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toContain(cause);
  expect(message.replace(cause, '')).toMatch(
    /(?:未|无法).{0,12}(?:退出|停止|关闭|终止|清理)|(?:清理|停止|终止).{0,8}(?:失败|超时|未完成)|仍.{0,8}(?:运行|存活)|still running|not (?:confirmed|stopped|exited)|cleanup (?:failed|timed out)/i,
  );
  expect(app.child.exitCode).toBeNull();
  expect(app.child.signalCode).toBeNull();
  app.checkCalls(1);
});

it.each(['different owner', 'missing PID', 'missing endpoint', 'unreachable', 'socket error'])(
  'keeps the short wait for a debugger with %s', async reason => {
  const app = target();
  if (reason === 'different owner') app.identify.mockResolvedValueOnce(app.child.pid + 1);
  if (reason === 'missing PID') app.identify.mockResolvedValueOnce(undefined);
  if (reason === 'missing endpoint') app.discover.mockResolvedValueOnce(undefined);
  if (reason === 'unreachable') app.discover.mockRejectedValueOnce(new Error('connection refused'));
  if (reason === 'socket error') app.identify.mockRejectedValueOnce(new Error('socket closed before PID'));
  const stopped = app.stop();
  await advance(999);
  expect(app.child.kill).not.toHaveBeenCalled();
  await advance(1);
  expect(app.child.kill).toHaveBeenCalledTimes(1);
  expect(app.results).toEqual([]);
  app.exit('SIGTERM');
  await advance(100);
  expect(app.results).toEqual([true]);
  await stopped;
  app.checkCalls(1, false, reason !== 'missing endpoint' && reason !== 'unreachable');
});

it('withholds close when the retained child exits during the same-socket identity check', async () => {
  const app = target();
  let answer!: (pid: number) => void;
  app.identify.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  const stopped = app.stop();
  await advance(0);
  expect(app.identify).toHaveBeenCalledTimes(1);
  app.exit();
  answer(app.child.pid);
  await advance(0);
  expect(app.results).toEqual([true]);
  await stopped;
  await advance(12_000);
  app.checkCalls(0, false);
});

it('leaves a process that already exited untouched', async () => {
  const app = target();
  app.exit();
  await app.stop();
  expect(app.results).toEqual([false]);
  expect(app.discover).not.toHaveBeenCalled();
  expect(app.send).not.toHaveBeenCalled();
  expect(app.child.kill).not.toHaveBeenCalled();
  expect(process.kill).not.toHaveBeenCalled();
});
