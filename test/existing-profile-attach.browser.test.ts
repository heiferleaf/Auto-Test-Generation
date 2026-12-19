import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import WebSocket, { WebSocketServer } from 'ws';
import { expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import * as probes from '../src/ui/cdp-port';

// Relay the owned browser's real discovery and CDP traffic, recording policy changes
// at the application boundary. Some older Electron releases reject download setup.
async function observeAttachment(browserPort: number) {
  const origin = `http://127.0.0.1:${browserPort}`;
  const policyWrites: string[] = [];
  const http = createServer(async (request, response) => {
    try {
      const result = await fetch(origin + request.url);
      const body = (await result.text()).replaceAll(`ws://127.0.0.1:${browserPort}/`, `ws://127.0.0.1:${port}/`);
      response.writeHead(result.status, { 'Content-Type': 'application/json' }).end(body);
    } catch {
      response.writeHead(502).end();
    }
  });
  const sockets = new WebSocketServer({ server: http });
  sockets.on('connection', (client, request) => {
    const upstream = new WebSocket(`ws://127.0.0.1:${browserPort}${request.url}`);
    client.pause();
    upstream.once('open', () => client.resume());
    client.on('message', data => {
      const { id, method } = JSON.parse(data.toString());
      if (['Browser.setDownloadBehavior', 'Emulation.setEmulatedMedia', 'Emulation.setFocusEmulationEnabled'].includes(method)) {
        policyWrites.push(method);
      }
      if (method === 'Browser.setDownloadBehavior') {
        client.send(JSON.stringify({ id, error: { code: -32601, message: 'Browser.setDownloadBehavior unavailable' } }));
      } else if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(data, { binary: false });
      }
    });
    upstream.on('message', data => {
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary: false });
    });
    client.on('close', () => upstream.terminate());
    upstream.on('close', () => client.terminate());
    upstream.on('error', () => client.terminate());
    client.on('error', () => upstream.terminate());
  });
  await new Promise<void>((resolve, reject) => http.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = (http.address() as AddressInfo).port;
  return { port, policyWrites, async close() {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise<void>(resolve => http.close(() => resolve()));
  } };
}

it.runIf(process.env.EXISTING_PROFILE_ATTACH_LIVE === '1').each(['explicit', 'discovered'] as const)(
  'attaches at the %s port without changing the existing application profile', async mode => {
    const profile = await mkdtemp(join(tmpdir(), 'existing-profile-'));
    const adapter = new PlaywrightCdpAdapter();
    let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
    let relay: Awaited<ReturnType<typeof observeAttachment>> | undefined;
    try {
      context = await chromium.launchPersistentContext(profile, {
        executablePath: process.env.INDEPENDENT_CHROME_EXE, headless: true, args: ['--remote-debugging-port=0'],
      });
      const page = context.pages()[0];
      await page.setContent('<title>Independent attachment target</title><input id="draft">');
      const activePort = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
      relay = await observeAttachment(Number(activePort.split('\n')[0]));
      if (mode === 'discovered') {
        // Isolate discovery from any unrelated application already listening on the default port.
        vi.spyOn(chromium, 'connectOverCDP').mockRejectedValueOnce(new Error('default endpoint unavailable'));
        vi.spyOn(probes, 'probeLiveCdpPort').mockResolvedValue(relay.port);
      }
      try {
        await adapter.connect(mode === 'explicit' ? { port: relay.port } : undefined);
      } finally {
        expect(relay.policyWrites).toEqual([]);
      }
      expect(adapter.listTargets()).toContainEqual(expect.objectContaining({ type: 'page', title: 'Independent attachment target' }));
      expect(await adapter.eval('document.title')).toBe('Independent attachment target');
      await adapter.fill({ css: '#draft' }, 'owned target');
      await adapter.disconnect();
      expect(adapter.listTargets()).toEqual([]);
      expect(await page.locator('#draft').inputValue()).toBe('owned target');
      expect(relay.policyWrites).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      try {
        await adapter.disconnect();
      } finally {
        await relay?.close();
        await context?.close();
        await rm(profile, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }, 30_000,
);
