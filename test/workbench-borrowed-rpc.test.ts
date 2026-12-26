import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import type { Script } from '../src/types/step';

const identity = { service: 'electron-auto-test', protocol: 1 };

// Even the unrelated endpoint accepts a valid loadScript RPC. A refused
// handshake or a broken reply cannot masquerade as a safe identity check.
async function endpoint(port = 0, health: 'healthy' | 'unrelated' | URL = 'healthy', sessionId?: string) {
  const upgrades: { path?: string; clientPort?: number }[] = [];
  const loads: unknown[] = [];
  const probes: string[] = [];
  const methods: string[][] = [];
  let handoff: (() => Promise<void>) | undefined;
  const http = createServer(async (request, response) => {
    if (request.url !== '/health') return response.writeHead(404).end();
    probes.push(request.method ?? '');
    response.setHeader('Connection', 'close');
    if (health instanceof URL) return response.writeHead(302, { Location: health.href }).end();
    if (handoff) {
      // Release the listener but keep this request alive. The new listener
      // owns the port before the original health response reaches the client.
      http.close();
      try { await handoff(); }
      catch { response.destroy(); return; }
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(health === 'healthy' ? { ...identity, sessionId } : { ...identity, service: 'other' }));
  });
  http.on('upgrade', request => upgrades.push({ path: request.url, clientPort: request.socket.remotePort }));
  const sockets = new WebSocketServer({ server: http, path: '/kernel-ws' });
  sockets.on('connection', socket => {
    const calls: string[] = [];
    methods.push(calls);
    socket.on('message', raw => {
      const { id, method, args } = JSON.parse(raw.toString());
      calls.push(method);
      if (method === 'loadScript') {
        loads.push(args);
        socket.send(JSON.stringify({ id, ok: true, result: args[0] }));
      } else if (method === 'session.state') {
        const result = { sessionId: sessionId ?? 'controlled', revision: 1, connected: false, mode: 'idle', targets: [] };
        socket.send(JSON.stringify({ id, ok: true, result }));
      } else socket.send(JSON.stringify({ id, ok: false, error: 'Unexpected RPC ' + method }));
    });
  });
  async function close() {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>(resolve => sockets.close(() => resolve()));
    if (http.listening) {
      http.closeAllConnections();
      await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
    }
  }
  try {
    await new Promise<void>((resolve, reject) => http.once('error', reject).listen(port, '127.0.0.1', resolve));
    const actual = (http.address() as AddressInfo).port;
    const transferOnHealth = (start: () => Promise<void>) => { handoff = start; };
    const releaseListener = () => { http.close(); };
    return { port: actual, probes, upgrades, loads, sockets, close, methods, transferOnHealth, releaseListener };
  } catch (error) { await close(); throw error; }
}

function draft(id: string): Script {
  return { schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps: [
    { id, type: 'click', source: 'agent', locator: { testId: id } },
  ] };
}

it.each([
  { connected: false, status: 200 }, { connected: false, status: 302 },
  { connected: true, status: 200 }, { connected: true, status: 302 },
  { connected: false, status: '200 from another workbench' },
  { connected: true, status: '200 from another workbench' },
])('rejects a replaced borrowed endpoint before script.open (previous RPC=$connected, HTTP $status)', async ({
  connected, status,
}) => {
  const session = createLiveSession();
  const open = (script: Script) => dispatchTool('script.open', { script }, session);
  const borrow = async (port: number) => {
    const reply = await dispatchTool('workbench.start', { port }, session);
    expect(reply).toMatchObject({ ok: true, data: { reused: true } });
    if (reply.ok) expect(new URL((reply.data as { url: string }).url).port).toBe(String(port));
  };
  let current: Awaited<ReturnType<typeof endpoint>> | undefined;
  let target: typeof current;
  const replaced = status === '200 from another workbench';
  try {
    current = await endpoint(0, 'healthy', replaced ? 'original-workbench' : undefined);
    const { port } = current;
    await borrow(port);
    expect(current.upgrades).toEqual([]);
    if (connected) {
      const initial = draft('original');
      const clients: Socket[] = [];
      const observe = (message: unknown) => { clients.push((message as { socket: Socket }).socket); };
      const channelSocket = channel('net.client.socket');
      channelSocket.subscribe(observe);
      try { expect(await open(initial)).toMatchObject({ ok: true, data: { opened: true } }); }
      finally { channelSocket.unsubscribe(observe); }
      expect(current.loads).toEqual([[initial]]);
      expect(current.sockets.clients.size).toBe(1);
      // The server may finish its close handshake before the client learns
      // of the disconnect. Observe the client end of this exact upgrade too.
      const [{ clientPort }] = current.upgrades;
      const client = clients.find(socket => socket.localPort === clientPort && socket.remotePort === port);
      if (!client) throw new Error('Missing client socket for the original workbench');
      const [socket] = current.sockets.clients;
      const closed = Promise.all([once(socket, 'close'), once(client, 'close')]);
      socket.close(1001);
      await closed;
    }
    let health: 'healthy' | 'unrelated' | URL = replaced ? 'healthy' : 'unrelated';
    if (status === 302) {
      target = await endpoint();
      expect(target.port).not.toBe(port);
      health = new URL('http://127.0.0.1:' + target.port + '/health');
      const check = await fetch(health, { redirect: 'error', signal: AbortSignal.timeout(2000) });
      expect(check.status).toBe(200);
      expect(await check.json()).toEqual(identity);
    }
    await current.close();
    current = undefined;
    current = await endpoint(port, health, replaced ? 'replacement-workbench' : undefined);
    const refused = await open(draft('must-stay-local'));
    expect.soft(refused.ok).toBe(false);
    if (!refused.ok) expect.soft(refused.error).toMatch(/工作台|身份|端口|重定向|会话|workbench|identity|port|redirect|session/i);
    expect.soft(current.probes).toContain('GET');
    for (const peer of [current, target]) {
      if (!peer) continue;
      if (!replaced) expect.soft(peer.upgrades).toEqual([]);
      expect.soft(peer.loads).toEqual([]);
    }
    if (!replaced) {
      await current.close();
      current = undefined;
      current = await endpoint(port);
    }
    // A different healthy instance stays on the port. Re-selecting it is
    // explicit consent to send the new draft, never to retry the old one.
    await borrow(port);
    const recovered = draft('recovered');
    expect(await open(recovered)).toMatchObject({ ok: true, data: { opened: true } });
    if (replaced) expect(current.upgrades.some(upgrade => upgrade.path === '/kernel-ws')).toBe(true);
    else expect(current.upgrades).toMatchObject([{ path: '/kernel-ws' }]);
    expect(current.loads).toEqual([[recovered]]);
  } finally {
    try { await session.dispose(); }
    finally { await Promise.all([current?.close(), target?.close()]); }
  }
}, 20_000);

it('checks the session on the actual RPC socket before loading a draft and keeps using that socket', async () => {
  const service = await endpoint(0, 'healthy', 'stable-workbench');
  const session = createLiveSession();
  try {
    expect(await dispatchTool('workbench.start', { port: service.port }, session))
      .toMatchObject({ ok: true, data: { reused: true } });
    const drafts = [draft('first'), draft('next')];
    for (const script of drafts) {
      expect(await dispatchTool('script.open', { script }, session)).toMatchObject({ ok: true, data: { opened: true } });
    }
    expect(service.loads).toEqual(drafts.map(script => [script]));
    expect(service.methods).toHaveLength(1);
    expect(service.methods[0][0]).toBe('session.state');
  } finally {
    try { await session.dispose(); }
    finally { await service.close(); }
  }
});

it.each([false, true])('explicitly reselects the same port with the old RPC still open (changed=%s)', async changed => {
  const first = await endpoint(0, 'healthy', 'workbench-A');
  let second: typeof first | undefined;
  const session = createLiveSession();
  const select = () => dispatchTool('workbench.start', { port: first.port }, session);
  const open = (script: Script) => dispatchTool('script.open', { script }, session);
  const initial = draft('for-A');
  const next = draft(changed ? 'for-B' : 'still-for-A');
  try {
    expect(await select()).toMatchObject({ ok: true, data: { reused: true } });
    expect(await open(initial)).toMatchObject({ ok: true, data: { opened: true } });
    expect(first.loads).toEqual([[initial]]);
    expect(first.sockets.clients.size).toBe(1);
    const [originalSocket] = first.sockets.clients;
    if (changed) {
      // Stop accepting connections without ending the upgraded RPC socket.
      first.releaseListener();
      second = await endpoint(first.port, 'healthy', 'workbench-B');
      expect(second.port).toBe(first.port);
    }
    expect(originalSocket.readyState).toBe(WebSocket.OPEN);
    expect(await select()).toMatchObject({ ok: true, data: { reused: true } });
    if (second) expect.soft(second.probes).toContain('GET');
    expect(await open(next)).toMatchObject({ ok: true, data: { opened: true } });
    if (second) {
      expect.soft(first.loads).toEqual([[initial]]);
      expect.soft(second.loads).toEqual([[next]]);
    } else {
      expect(first.loads).toEqual([[initial], [next]]);
      expect(first.upgrades).toHaveLength(1);
      expect(first.sockets.clients.has(originalSocket)).toBe(true);
      expect(originalSocket.readyState).toBe(WebSocket.OPEN);
    }
  } finally {
    try { await session.dispose(); }
    finally { await Promise.all([first.close(), second?.close()]); }
  }
}, 20_000);

it('refuses to send a draft when a different workbench takes the port during the health probe', async () => {
  const first = await endpoint(0, 'healthy', 'first-workbench');
  const session = createLiveSession();
  let successor: ReturnType<typeof endpoint> | undefined;
  try {
    expect(await dispatchTool('workbench.start', { port: first.port }, session))
      .toMatchObject({ ok: true, data: { reused: true } });
    first.transferOnHealth(async () => {
      successor = endpoint(first.port, 'healthy', 'second-workbench');
      await successor;
    });
    const reply = await dispatchTool('script.open', { script: draft('only-for-first') }, session);
    const second = await successor;
    if (!second) throw new Error('No health probe reached the original listener before script.open');
    expect(second.port).toBe(first.port);
    expect(first.upgrades).toEqual([]);
    expect(second.upgrades).toMatchObject([{ path: '/kernel-ws' }]);
    expect.soft(second.methods.flat()).toContain('session.state');
    expect.soft(second.loads).toEqual([]);
    expect.soft(reply.ok).toBe(false);
    if (!reply.ok) expect(reply.error).toMatch(/工作台|身份|会话|workbench|identity|session/i);
  } finally {
    try { await session.dispose(); }
    finally { await Promise.all([first.close(), successor?.then(peer => peer.close())]); }
  }
}, 20_000);

it('disposing the session interrupts a pending WebSocket upgrade and releases the connection', async () => {
  const sockets = new Set<Duplex>();
  const upgrades: string[] = [];
  const server = createServer((request, response) => {
    if (request.url !== '/health') return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    response.end(JSON.stringify({ ...identity, sessionId: 'delayed-upgrade' }));
  });
  server.on('upgrade', (request, socket) => {
    upgrades.push(request.url ?? '');
    sockets.add(socket);
    // Withhold the handshake. Respond to a client FIN but never initiate it.
    socket.once('end', () => socket.end());
    socket.once('close', () => sockets.delete(socket));
    socket.resume();
  });
  const session = createLiveSession();
  let disposal: Promise<void> | undefined;
  let opening: ReturnType<typeof dispatchTool> | undefined;
  try {
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const { port } = server.address() as AddressInfo;
    expect(await dispatchTool('workbench.start', { port }, session))
      .toMatchObject({ ok: true, data: { reused: true } });
    let settled = false;
    opening = dispatchTool('script.open', { script: draft('interrupted') }, session)
      .then(reply => { settled = true; return reply; });
    await vi.waitFor(() => expect(upgrades).toEqual(['/kernel-ws']), { timeout: 3000 });
    expect(sockets.size).toBe(1);
    expect(settled).toBe(false);
    disposal = session.dispose();
    const [, reply] = await Promise.race([
      Promise.all([disposal, opening]),
      once(AbortSignal.timeout(2000), 'abort').then(() => { throw new Error('Pending upgrade blocked disposal'); }),
    ]);
    expect(reply.ok).toBe(false);
    await vi.waitFor(() => expect(sockets.size).toBe(0));
    expect(upgrades).toEqual(['/kernel-ws']);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.allSettled([disposal ?? session.dispose(), opening]);
  }
}, 10_000);
