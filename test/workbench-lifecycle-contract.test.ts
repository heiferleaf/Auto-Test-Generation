import { EventEmitter, once } from 'node:events';
import { createServer, get } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { findExistingWorkbench, startWorkbench, stopWorkbench } from '../src/mcp/workbench';
import type { ChildProcess } from 'node:child_process';

describe('workbench identity and termination', () => {
  it('probes independent candidates together and preserves port priority over response order', async () => {
    const complete = new Map<number, (healthy: boolean) => void>();
    const probe = (port: number) => new Promise<boolean>(resolve => complete.set(port, resolve));
    const found = findExistingWorkbench(probe, 5173, 5175);
    expect([...complete.keys()].sort()).toEqual([5173, 5174, 5175]);

    complete.get(5173)!(false);
    complete.get(5175)!(true);
    // Let all reactions to the higher port finish while the lower healthy port is unresolved.
    await new Promise<void>(resolve => setImmediate(resolve));
    complete.get(5174)!(true);
    expect(await found).toBe('http://localhost:5174/');
  });
  it('a healthy service with a delayed response is reused without spawning a duplicate', async () => {
    const server = createServer((_req, res) => { setTimeout(() => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ service: 'electron-auto-test', protocol: 1 })); }, 600); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const spawnUi = vi.fn(() => { throw new Error('duplicate launch'); });
    try {
      expect(await startWorkbench({ root: process.cwd(), port, spawnUi })).toMatchObject({ reused: true });
      expect(spawnUi).not.toHaveBeenCalled();
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
  it('recognizes a live loopback workbench on a port blocked by fetch', async ({ skip }) => {
    const identity = { service: 'electron-auto-test', protocol: 1, sessionId: 'blocked-port-fixture' };
    let healthy = true;
    const server = createServer((request, response) => {
      if (request.url !== '/health') return response.writeHead(404).end();
      response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      response.end(JSON.stringify(healthy ? identity : { ...identity, service: 'other' }));
    });
    const spawnUi = vi.fn(() => { throw new Error('duplicate launch'); });
    // Do not probe a fixed port until this fixture owns its listener.
    for (const port of [6000, 6665, 6666, 6667, 6668, 6669, 10080]) {
      try { await once(server.listen(port, '127.0.0.1'), 'listening'); }
      catch (error) {
        if (['EADDRINUSE', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) continue;
        throw error;
      }
      try {
        const url = 'http://127.0.0.1:' + port + '/health';
        await expect(fetch(url, { signal: AbortSignal.timeout(2000) })).rejects.toMatchObject({
          cause: { message: 'bad port' },
        });
        const body = await new Promise<string>((resolve, reject) => {
          get(url, { agent: false, signal: AbortSignal.timeout(2000) }, response => {
            let data = '';
            response.setEncoding('utf8').on('data', chunk => { data += chunk; });
            response.on('end', () => resolve(data)).on('error', reject);
          }).on('error', reject);
        });
        expect(JSON.parse(body)).toEqual(identity);
        const start = () => startWorkbench({ root: process.cwd(), port, spawnUi });
        expect.soft(await findExistingWorkbench(undefined, port, port)).toBe('http://localhost:' + port + '/');
        await expect.soft(start()).resolves.toMatchObject({ reused: true, url: expect.stringContaining(':' + port + '/') });
        healthy = false;
        await expect(start()).rejects.toThrow(/占用|身份/);
        expect(spawnUi).not.toHaveBeenCalled();
        return;
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }
    skip();
  });
  it('an occupied port with a different service is rejected before process creation', async () => {
    const server = createServer((_req, res) => res.end('unrelated'));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const spawnUi = vi.fn(() => { throw new Error('duplicate launch'); });
    try {
      await expect(startWorkbench({ root: process.cwd(), port, spawnUi })).rejects.toThrow(/占用|身份/);
      expect(spawnUi).not.toHaveBeenCalled();
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
  it('discards an HTTP 101 connection without blocking discovery of the next healthy workbench', async () => {
    const clients = new Set<Socket>();
    const requests: string[] = [];
    const upgrade = createTcpServer(socket => {
      clients.add(socket);
      socket.once('close', () => clients.delete(socket));
      socket.once('data', data => {
        requests.push(data.toString());
        // The fixture never initiates close. The health probe must release it.
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
      });
    });
    const healthy = createServer((request, response) => {
      if (request.url !== '/health') return response.writeHead(404).end();
      response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      response.end(JSON.stringify({ service: 'electron-auto-test', protocol: 1 }));
    });
    let port = 0;
    try {
      // The discovery range must contain only listeners owned by this test.
      for (let attempt = 0; attempt < 10; attempt++) {
        await once(upgrade.listen(0, '127.0.0.1'), 'listening');
        port = (upgrade.address() as AddressInfo).port;
        if (port < 65535) {
          try { await once(healthy.listen(port + 1, '127.0.0.1'), 'listening'); break; }
          catch (error) {
            if (!['EADDRINUSE', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          }
        }
        await new Promise<void>(resolve => upgrade.close(() => resolve()));
      }
      expect(healthy.listening, 'No adjacent fixture ports available').toBe(true);
      const found = await Promise.race([
        findExistingWorkbench(undefined, port, port + 1),
        once(AbortSignal.timeout(3500), 'abort').then(() => { throw new Error('Discovery stalled on HTTP 101'); }),
      ]);
      expect(requests.some(request => request.startsWith('GET /health '))).toBe(true);
      expect(found).toBe('http://localhost:' + (port + 1) + '/');
      await vi.waitFor(() => expect(clients.size).toBe(0));
    } finally {
      for (const socket of clients) socket.destroy();
      healthy.closeAllConnections();
      await Promise.all([upgrade, healthy].filter(server => server.listening)
        .map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    }
  }, 10_000);
  it('HTTP 200 from an unrelated site is insufficient to reuse it as a workbench', async () => {
    let valid = false;
    const server = createServer((req, res) => {
      if (req.url === '/health' && valid) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ service: 'electron-auto-test', protocol: 1 })); }
      else if (req.url === '/') res.end('<html>unrelated server</html>');
      else { res.statusCode = 404; res.end(); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      expect(await findExistingWorkbench(undefined, port, port)).toBeUndefined();
      valid = true;
      expect(await findExistingWorkbench(undefined, port, port)).toContain(String(port));
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });
  it('does not report a successful stop when the owned process refuses termination', async () => {
    const child = Object.assign(new EventEmitter(), {
      kill: vi.fn(() => false), exitCode: null, signalCode: null, pid: 2_000_000_000,
    });
    expect(await stopWorkbench({ url: 'http://controlled/', child: child as unknown as ChildProcess }))
      .toMatchObject({ stopped: false });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });
});
