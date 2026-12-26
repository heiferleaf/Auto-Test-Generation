import { once } from 'node:events';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { dispatchTool, type McpDeps } from '../src/mcp/dispatch';
import { WorkbenchAdapter } from '../src/mcp/workbench-adapter';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';

async function listen(server: Server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function close(server: Server) {
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
}

// Exercise app.connect and the real workbench client. Only the kernel is simulated:
// a launch succeeds when its requested port can actually be bound on loopback.
it.each(['omitted', 'omitted with stale port 65535', 'explicit free', 'explicit occupied', 0, -1, 65536] as const)(
  'handles a direct appPath with the debugging port %s', async mode => {
    let receivedBytes = 0;
    const listenerErrors: Error[] = [];
    const unrelated = createServer(socket => {
      // A bare TCP availability check is harmless. Read until the peer closes
      // so a request or shutdown command cannot disappear in an immediate reset.
      socket.on('data', chunk => {
        receivedBytes += chunk.length;
        socket.destroy();
      });
      socket.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ECONNRESET') listenerErrors.push(error);
      });
      socket.setTimeout(1000, () => socket.destroy());
    });
    const application = createServer(socket => socket.destroy());
    const kernel = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/kernel-ws' });
    const attempts: { appPath?: string; port?: number }[] = [];
    const appPath = process.execPath;
    let rpc: RpcClient | undefined;
    let connectedPort: number | undefined;
    try {
      await once(kernel, 'listening');
      // An earlier session may have ended on the highest TCP port. A new path-only
      // launch still has the rest of the free range available to it.
      const stale = mode === 'omitted with stale port 65535';
      // Windows also refuses a bind with EACCES when the port is reserved.
      // A port held outside this test can be released at any time.
      const unavailable = process.platform === 'win32' ? /^(EADDRINUSE|EACCES)$/ : /^EADDRINUSE$/;
      const occupied = await listen(unrelated, stale ? 65535 : 0).catch(error => {
        if (!stale || !unavailable.test(error.code)) throw error;
        return 65535;
      });
      const owned = unrelated.listening;
      const requested = mode === 'explicit free' ? await listen(application) : occupied;
      await close(application);
      kernel.on('connection', socket => socket.on('message', async raw => {
        const { id, method, args } = JSON.parse(raw.toString());
        const targets = connectedPort ? [{ id: 'new', title: 'New application', type: 'page' }] : [];
        let result: unknown;
        try {
          if (method === 'connect') {
            const options = args[0] ?? {};
            attempts.push(options);
            if (options.appPath !== appPath || !Number.isInteger(options.port) || options.port <= 0) {
              throw new Error('Missing executable or usable debugging port');
            }
            connectedPort = await listen(application, options.port);
          } else if (method === 'session.state') {
            result = { sessionId: 'owned', revision: 1, mode: 'idle', connected: !!connectedPort, connectedPort, targets };
          } else if (method === 'listTargets' || method === 'refreshTargets') result = targets;
          else throw new Error('Unexpected RPC ' + method);
          socket.send(JSON.stringify({ id, ok: true, result }));
        } catch (error) {
          socket.send(JSON.stringify({ id, ok: false, error: String(error) }));
        }
      }));
      const url = 'ws://127.0.0.1:' + (kernel.address() as AddressInfo).port + '/kernel-ws';
      rpc = new RpcClient(url, { createSocket: url => new WebSocket(url) as unknown as RpcSocket, requestTimeoutMs: 3000 });
      const unexpected = (): never => { throw new Error('Unexpected catalog or workbench action'); };
      const deps: McpDeps = {
        adapter: new WorkbenchAdapter(async () => rpc!, () => occupied),
        launchTarget: unexpected, stopTarget: unexpected, startWorkbench: unexpected,
        stopWorkbench: unexpected, loadScript: unexpected,
      };
      const port = typeof mode === 'number' ? mode : requested;
      const args = typeof mode === 'string' && mode.startsWith('omitted') ? { appPath } : { appPath, port };
      const reply = await dispatchTool('app.connect', args, deps);
      if (owned) expect(unrelated.listening).toBe(true);
      if (typeof mode === 'number') {
        expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/端口|port/i) });
        expect(attempts).toEqual([]);
        expect(application.listening).toBe(false);
      } else if (mode === 'explicit occupied') {
        expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/占用|冲突|已在使用|in use|EADDRINUSE|occupied|busy/i) });
        expect(attempts.length).toBeLessThanOrEqual(1);
        if (attempts.length) expect(attempts[0]).toMatchObject(args);
        expect(application.listening).toBe(false);
      } else {
        expect(reply, JSON.stringify({ reply, attempts })).toMatchObject({ ok: true, data: { connected: true, port: expect.any(Number) } });
        const actual = (application.address() as AddressInfo).port;
        if (owned) expect(actual).not.toBe(occupied);
        if (mode === 'explicit free') expect(actual).toBe(requested);
        expect(attempts).toMatchObject([{ appPath, port: actual }]);
        expect(reply).toMatchObject({ data: { port: actual } });
      }
    } finally {
      rpc?.close();
      for (const socket of kernel.clients) socket.terminate();
      await new Promise<void>(resolve => kernel.close(() => resolve()));
      await Promise.all([close(unrelated), close(application)]);
    }
    expect(listenerErrors).toEqual([]);
    expect(receivedBytes, 'Unexpected data sent to the old port').toBe(0);
  }, 10_000);
