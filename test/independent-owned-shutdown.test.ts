import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cdp from '../src/cdp/launch-process';
import { windowsTargetRuntime } from '../src/mcp/target-process';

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
  const verify = vi.spyOn(cdp, 'ownedBrowserEndpoint').mockResolvedValue(endpoint);
  const send = vi.spyOn(cdp, 'sendBrowserCommand').mockResolvedValue({});
  // A successful kill() only acknowledges the request. The OS confirms exit separately.
  const child = Object.assign(new EventEmitter(), {
    pid: 2_000_000_000,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(() => true),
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
  function checkCalls(kills: number, close = true) {
    expect(verify.mock.calls).toEqual([[child.pid, port]]);
    expect(send.mock.calls).toEqual(close ? [[endpoint, 'Browser.close']] : []);
    expect(child.kill).toHaveBeenCalledTimes(kills);
    expect(process.kill).not.toHaveBeenCalled();
    expect(child.listenerCount('exit')).toBe(0);
  }
  return { verify, send, child, exit, stop, results, checkCalls };
}

it.each(['reply', 'disconnect'])('allows four seconds for a normal exit after CDP %s', async response => {
  const app = target();
  if (response === 'disconnect') app.send.mockRejectedValueOnce(new Error('socket closed'));
  const stopped = app.stop();
  await advance(4_000);
  expect(app.results).toEqual([]);
  app.exit();
  await advance(0);
  expect(app.results).toEqual([true]);
  await stopped;
  app.checkCalls(0);
});

it('finishes on actual exit even while the close response is pending', async () => {
  const app = target();
  app.send.mockImplementationOnce(() => new Promise(resolve => setTimeout(resolve, 1_500)));
  const stopped = app.stop();
  await advance(123);
  expect(app.send).toHaveBeenCalledTimes(1);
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
  app.verify.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(endpoint), 800)));
  app.send.mockImplementationOnce(() => new Promise(resolve => setTimeout(resolve, 1_500)));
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
  expect(app.child.kill).toHaveBeenCalledTimes(1);
  expect(app.results).toEqual([]);
  await advance(1);
  expect(app.results).toEqual([false]);
  await stopped;
  app.checkCalls(1);
});

it.each(['different owner', 'unreachable'])('keeps the short wait for a debugger with %s', async reason => {
  const app = target();
  if (reason === 'different owner') app.verify.mockResolvedValueOnce(undefined);
  else app.verify.mockRejectedValueOnce(new Error('connection refused'));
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
  app.checkCalls(1, false);
});

it('leaves a process that already exited untouched', async () => {
  const app = target();
  app.exit();
  await app.stop();
  expect(app.results).toEqual([false]);
  expect(app.verify).not.toHaveBeenCalled();
  expect(app.send).not.toHaveBeenCalled();
  expect(app.child.kill).not.toHaveBeenCalled();
  expect(process.kill).not.toHaveBeenCalled();
});
