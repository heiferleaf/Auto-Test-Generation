import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { expect, it } from 'vitest';
import { dispatchTool, type McpDeps } from '../src/mcp/dispatch';
import { windowsTargetRuntime } from '../src/mcp/target-process';

// The fake session already owns one target. A malformed stop must not silently select that target.
function session() {
  const calls: Array<{ tool: string; port?: number; cdpPort?: number }> = [];
  const unexpected = () => { throw new Error('Unexpected dependency'); };
  const deps: McpDeps = {
    adapter: {
      connect: async options => { calls.push({ tool: 'app.connect', port: options?.port }); },
      disconnect: unexpected, listTargets: () => [], selectTarget: unexpected,
      click: unexpected, query: unexpected, wait: unexpected, hover: unexpected,
      eval: unexpected, fill: unexpected, select: unexpected, snapshot: unexpected,
    },
    stopTarget: async options => {
      calls.push({ tool: 'target.stop', port: options?.port });
      return { stopped: true, port: options?.port ?? 9122 };
    },
    launchTarget: async options => {
      calls.push({ tool: 'launch-target', port: options.port });
      const port = options.port ?? 9233;
      return { name: 'example', port, jsonUrl: 'http://localhost:' + port + '/json' };
    },
    startWorkbench: async options => {
      calls.push({ tool: 'workbench.start', port: options?.port, cdpPort: options?.cdpPort });
      return { url: 'http://localhost:' + (options?.port ?? 5173) };
    },
    stopWorkbench: unexpected, loadScript: unexpected,
  };
  return { calls, deps };
}

const ports = [
  { tool: 'launch-target', field: 'port', base: { name: 'example' } },
  { tool: 'target.stop', field: 'port', base: {} },
  { tool: 'app.connect', field: 'port', base: {} },
  { tool: 'workbench.start', field: 'port', base: { cdpPort: 9222 } },
  { tool: 'workbench.start', field: 'cdpPort', base: { port: 5173 } },
] as const;

it.each(ports)('rejects invalid explicit $tool $field before any effect', async ({ tool, field, base }) => {
  const accepted = [];
  for (const value of ['bad', {}, [9233], [], true, false, 0, -1, 123.5, 65536]) {
    const { calls, deps } = session();
    const result = await dispatchTool(tool, { ...base, [field]: value }, deps);
    if (result.ok || !result.error || calls.length) accepted.push({ value, result, calls });
  }
  expect(accepted).toEqual([]);
});

it.each(ports)('preserves omitted, null and valid $tool $field semantics', async ({ tool, field, base }) => {
  for (const value of [undefined, null, 1, 65535]) {
    const { calls, deps } = session();
    const args = value === undefined ? base : { ...base, [field]: value };
    const result = await dispatchTool(tool, args, deps);
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].tool).toBe(tool);
    expect(calls[0][field]).toBe(value ?? undefined);
  }
});

// HTTP discovery can change owners between requests. Distinct local WebSocket paths expose
// which endpoint received each command, without using any real child process or debugger.
it('never closes a different browser advertised after verifying the child process', async () => {
  const child = {
    pid: 2_000_000_000, exitCode: null as number | null, signalCode: null,
    kill() { this.exitCode = 0; return true; },
  };
  const commands: string[] = [];
  let discoveries = 0;
  const http = createServer((req, res) => {
    if (req.url !== '/json/version') { res.writeHead(404).end(); return; }
    const id = ++discoveries === 1 ? 'owned' : 'unrelated';
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/' + id }));
  });
  const sockets = new WebSocketServer({ server: http });
  sockets.on('connection', (socket, req) => {
    const owned = req.url === '/devtools/browser/owned';
    socket.on('message', bytes => {
      const { id, method } = JSON.parse(bytes.toString());
      commands.push((owned ? 'owned ' : 'unrelated ') + method);
      if (owned && method === 'Browser.close') child.exitCode = 0;
      const result = method === 'SystemInfo.getProcessInfo'
        ? { processInfo: [{ type: 'browser', id: owned ? child.pid : child.pid + 1 }] } : {};
      socket.send(JSON.stringify({ id, result }));
    });
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const port: number = (http.address() as AddressInfo).port;
  try {
    const stopped = await windowsTargetRuntime.terminate(child as unknown as ChildProcess, port);
    expect(commands).toContain('owned SystemInfo.getProcessInfo');
    expect(commands).not.toContain('unrelated Browser.close');
    expect(commands.filter(c => c.endsWith(' Browser.close'))).toEqual(['owned Browser.close']);
    expect(stopped).toBe(true);
  } finally {
    for (const client of sockets.clients) client.terminate();
    await new Promise<void>(resolve => sockets.close(() => resolve()));
    await new Promise<void>(resolve => http.close(() => resolve()));
  }
}, 8000);
