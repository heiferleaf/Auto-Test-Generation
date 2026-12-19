import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { launchOwnedTarget } from '../src/mcp/launch-target';
import type { TargetRuntime } from '../src/mcp/target-process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { browserCommand, chooseFreePort, waitForTargetReady, windowsTargetRuntime } from '../src/mcp/target-process';

const root = fileURLToPath(new URL('../', import.meta.url));
function fixture() {
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null });
  const runtime: TargetRuntime = {
    resolveExecutable: vi.fn(async () => 'C:\\installed\\Code.exe'),
    freePort: vi.fn(async port => port),
    createProfile: vi.fn(async () => 'C:\\Temp\\atg-owned-unique'),
    spawn: vi.fn((_exe, args) => {
      return child as any;
    }),
    ready: vi.fn(async () => {}),
    ownsPort: vi.fn(async () => true),
    terminate: vi.fn(async handle => { Object.assign(handle, { exitCode: 0 }); return true; }),
  };
  return { child, runtime };
}

describe('owned target launch and stop', () => {
  it('returns when CDP is ready while the GUI is still running, without a cmd wrapper', async () => {
    const f = fixture();
    const launched = await launchOwnedTarget({ root, name: 'vscode', runtime: f.runtime });
    expect(launched.result).toMatchObject({ name: 'vscode', port: 9244 });
    expect(f.child.exitCode).toBeNull();
    expect(f.runtime.spawn).toHaveBeenCalledWith('C:\\installed\\Code.exe', expect.arrayContaining(['--remote-debugging-port=9244', '--user-data-dir=C:\\Temp\\atg-owned-unique']), false);
    expect(await launched.stop()).toBe(true);
    expect(f.runtime.terminate).toHaveBeenCalledTimes(1);
    expect(f.runtime.terminate).toHaveBeenCalledWith(f.child, 9244);
  });
  it('an occupied explicit port fails before starting an application', async () => {
    const f = fixture();
    f.runtime.freePort = vi.fn(async () => { throw new Error('port occupied'); });
    await expect(launchOwnedTarget({ root, name: 'vscode', port: 9255, runtime: f.runtime })).rejects.toThrow(/occupied/);
    expect(f.runtime.freePort).toHaveBeenCalledWith(9255, true);
    expect(f.runtime.spawn).not.toHaveBeenCalled();
  });
  it('a readiness timeout cleans only the owned application and preserves the cause', async () => {
    const f = fixture();
    const selectedPort = 9259;
    f.runtime.freePort = vi.fn(async () => selectedPort);
    f.runtime.ready = vi.fn(async () => { throw new Error('CDP readiness timeout'); });
    await expect(launchOwnedTarget({ root, name: 'vscode', runtime: f.runtime })).rejects.toThrow(/CDP readiness timeout/);
    expect(f.runtime.terminate).toHaveBeenCalledTimes(1);
    const [handle, port] = vi.mocked(f.runtime.terminate).mock.calls[0];
    expect(handle).toBe(f.child);
    expect(port).toBe(selectedPort);
    expect(f.child.exitCode).toBe(0);
  });
  it('offers manual recovery when a launcher exits normally before CDP is ready', async () => {
    const f = fixture();
    f.runtime.spawn = vi.fn(() => spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true }));
    f.runtime.ready = async (child, port, timeoutMs) => {
      // Observe a real successful process exit before the first CDP poll.
      await once(child, 'close');
      await waitForTargetReady(child, port, timeoutMs);
    };
    const launch = launchOwnedTarget({ root, name: 'vscode', runtime: f.runtime });
    await expect(launch).rejects.toThrow(/CDP/i);
    await expect(launch).rejects.toThrow(/\b0\b/);
    await expect(launch).rejects.toThrow(/app\.connect|连接|接入/i);
    await expect(launch).rejects.toThrow(/调试端口|远程调试|remote.debugging/i);
    await expect(launch).rejects.toThrow(/托盘/);
    await expect(launch).rejects.toThrow(/退出/);
    await expect(launch).rejects.toThrow(/重试|重新启动|再次启动|重新运行/);
    expect(f.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(f.runtime.ownsPort).not.toHaveBeenCalled();
    expect(f.runtime.terminate).not.toHaveBeenCalled();
  });
  it.each([
    { exitCode: 23, signalCode: null, reason: /\b23\b/ },
    { exitCode: null, signalCode: 'SIGTERM', reason: /SIGTERM/ },
  ])('preserves the actual early failure ($exitCode, $signalCode)', async ({ exitCode, signalCode, reason }) => {
    const f = fixture();
    Object.assign(f.child, { exitCode, signalCode });
    f.runtime.ready = waitForTargetReady;
    const launch = launchOwnedTarget({ root, name: 'vscode', runtime: f.runtime });
    await expect(launch).rejects.toThrow(reason);
    await expect(launch).rejects.not.toThrow(/托盘/);
    expect(f.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(f.runtime.terminate).not.toHaveBeenCalled();
  });
  it('refuses a CDP port owned by another process', async () => {
    const f = fixture();
    const conflictingPort = 9263;
    const listeningPid = 54321;
    f.runtime.ownsPort = vi.fn(async (pid, port) => port === conflictingPort && pid === listeningPid);
    await expect(launchOwnedTarget({ root, name: 'vscode', port: conflictingPort, runtime: f.runtime })).rejects.toThrow(/所有权|ownership/i);
    expect(f.runtime.ownsPort).toHaveBeenCalledWith(f.child.pid, conflictingPort);
    expect(f.runtime.terminate).toHaveBeenCalledTimes(1);
    const [handle, port] = vi.mocked(f.runtime.terminate).mock.calls[0];
    expect(handle).toBe(f.child);
    expect(port).toBe(conflictingPort);
    expect(f.child.exitCode).toBe(0);
  });
  it('a foreign debugger receives no close command when the retained launcher handle is terminated', async () => {
    const f = fixture();
    const kill = vi.fn(() => { f.child.exitCode = 0; return true; });
    const handle = Object.assign(f.child, { kill }) as unknown as ChildProcess;
    const listeningPid = 54321;
    const methods: string[] = [];
    const server = createServer((_req, res) => {
      const port = (server.address() as AddressInfo).port;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/peer` }));
    });
    const ws = new WebSocketServer({ server, path: '/devtools/browser/peer' });
    ws.on('connection', socket => socket.on('message', data => {
      const { id, method } = JSON.parse(data.toString());
      methods.push(method);
      socket.send(JSON.stringify({ id, result: { processInfo: [{ type: 'browser', id: listeningPid }] } }));
    }));
    try {
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      expect(handle.pid).not.toBe(listeningPid);
      await expect(windowsTargetRuntime.terminate(handle, port)).resolves.toBe(true);
      expect(kill).toHaveBeenCalledTimes(1);
      expect(methods).toContain('SystemInfo.getProcessInfo');
      expect(methods).not.toContain('Browser.close');
      // The protected endpoint still serves its own process identity after launcher cleanup.
      await expect(browserCommand(port, 'SystemInfo.getProcessInfo')).resolves.toEqual({ processInfo: [{ type: 'browser', id: listeningPid }] });
    } finally {
      for (const socket of ws.clients) socket.terminate();
      await new Promise<void>(resolve => ws.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  it('an exited child cannot be used to stop a new process that reuses its PID', async () => {
    const f = fixture();
    const launched = await launchOwnedTarget({ root, name: 'vscode', runtime: f.runtime });
    f.child.exitCode = 0;
    expect(await launched.stop()).toBe(false);
    expect(f.runtime.terminate).not.toHaveBeenCalled();
  });
  it('readiness requires both DevTools identity and an operable target, with a bounded timeout', async () => {
    let ready = false;
    const server = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(req.url === '/json/version' ? { webSocketDebuggerUrl: 'ws://controlled/browser' } : ready ? [{ type: 'page', webSocketDebuggerUrl: 'ws://controlled/page' }] : []));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const f = fixture();
      await expect(waitForTargetReady(f.child as any, port, 60)).rejects.toThrow(/超时/);
      ready = true;
      await waitForTargetReady(f.child as any, port, 1000);
      await expect(chooseFreePort(port, true)).rejects.toThrow(/占用/);
      const next = await chooseFreePort(port, false);
      expect(next).toBeGreaterThan(port);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  }, 20_000); // Two real Windows port probes each have an 8s bound; the readiness assertion remains 60ms.
});
