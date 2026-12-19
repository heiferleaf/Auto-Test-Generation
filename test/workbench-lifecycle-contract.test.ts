import { createServer } from 'node:http';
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
  it('does not report a successful stop when the owned process refuses termination', () => {
    const child = { kill: vi.fn(() => false), exitCode: null } as unknown as ChildProcess;
    expect(stopWorkbench({ url: 'http://controlled/', child })).toMatchObject({ stopped: false });
  });
});
