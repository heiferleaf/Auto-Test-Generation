import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { waitForTargetReady } from '../src/mcp/target-process';

it.each(['request times out', 'endpoint returns valid targets'] as const)(
  'reports the observed launcher exit when it occurs during a CDP request and the %s',
  async (outcome) => {
    const child = spawn(process.execPath, [
      '-e', "process.once('message', () => process.exit(0)); process.send('ready');",
    ], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    const childClosed = new Promise<void>(resolve => child.once('close', () => resolve()));
    let targetListsWritten = 0;
    const server = createServer((req, res) => {
      if (outcome === 'request times out') {
        if (child.connected) child.send('exit');
        return;
      }
      if (req.url === '/json/version') {
        res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://controlled/browser' }));
      } else if (req.url === '/json') {
        // The last CDP request is already in flight when the OS reports the exit.
        res.once('finish', () => { targetListsWritten++; });
        child.once('exit', () => res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: 'ws://controlled/page' }])));
        child.send('exit');
      } else {
        res.writeHead(404).end();
      }
    });
    try {
      await once(child, 'message');
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const port = (server.address() as AddressInfo).port;
      const readiness = waitForTargetReady(child, port, 650);
      await expect(readiness).rejects.toThrow(/\b0\b/);
      await expect(readiness).rejects.toThrow(/app\.connect/);
      expect(child.exitCode).toBe(0);
      if (outcome === 'endpoint returns valid targets') expect(targetListsWritten).toBe(1);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await childClosed;
      if (server.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
    }
  },
);
