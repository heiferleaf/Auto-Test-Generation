import type { ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import * as workbench from '../src/mcp/workbench';
import type { Script } from '../src/types/step';

const identity = { service: 'electron-auto-test', protocol: 1 };
type RpcRequest = { method: string; args?: unknown[] };

// Even the unrelated endpoint accepts a valid loadScript RPC. A refused
// handshake or a broken reply cannot masquerade as a safe identity check.
async function endpoint(
  port = 0, health: 'healthy' | 'unrelated' | URL = 'healthy', sessionId?: string,
  rpc: { sessionId?: string; connected?: boolean } = { sessionId },
) {
  const upgrades: { path?: string; clientPort?: number }[] = [];
  const probes: string[] = [];
  const requests: RpcRequest[][] = [];
  let handoff: (() => Promise<void>) | undefined;
  const http = createServer(async (request, response) => {
    if (request.url !== '/health') return response.writeHead(404).end();
    probes.push(request.method ?? '');
    response.setHeader('Connection', 'close');
    if (health instanceof URL) return response.writeHead(302, { Location: health.href }).end();
    response.writeHead(200, { 'Content-Type': 'application/json' });
    const body = JSON.stringify(health === 'healthy' ? { ...identity, sessionId } : { ...identity, service: 'other' });
    if (handoff) {
      // Send A's complete health payload, but hold the terminating HTTP chunk
      // until B owns the port. The client cannot race the listener change.
      response.write(body);
      http.close();
      try { await handoff(); }
      catch { response.destroy(); return; }
      response.end();
      return;
    }
    response.end(body);
  });
  http.on('upgrade', request => upgrades.push({ path: request.url, clientPort: request.socket.remotePort }));
  const sockets = new WebSocketServer({ server: http, path: '/kernel-ws' });
  sockets.on('connection', socket => {
    const calls: RpcRequest[] = [];
    requests.push(calls);
    socket.on('message', raw => {
      const { id, ...request } = JSON.parse(raw.toString());
      calls.push(request);
      const { method, args } = request;
      if (method === 'loadScript') {
        socket.send(JSON.stringify({ id, ok: true, result: args[0] }));
      } else if (method === 'playback' && rpc.connected) {
        socket.send(JSON.stringify({ id, ok: true, result: { ok: true } }));
      } else if (method === 'session.state') {
        const result = {
          sessionId: rpc.sessionId, revision: 1, mode: 'idle', connected: rpc.connected ?? false,
          connectedPort: rpc.connected ? 9244 : undefined,
          targets: rpc.connected ? [{ id: 'main', type: 'page', title: 'Controlled' }] : [],
        };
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
    const publishRpcIdentity = () => { sessionId = rpc.sessionId; };
    const releaseListener = () => { http.close(); };
    return { port: actual, probes, upgrades, sockets, close, requests, transferOnHealth, publishRpcIdentity, releaseListener };
  } catch (error) { await close(); throw error; }
}

function draft(id: string): Script {
  return { schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps: [
    { id, type: 'click', source: 'agent', locator: { testId: id } },
  ] };
}

function businessRequests(service: Awaited<ReturnType<typeof endpoint>>) {
  const requests = service.requests.flat();
  for (const request of requests) {
    // A read-only probe must never carry a draft, even when the reply is rejected.
    if (request.method === 'session.state') {
      expect.soft({ args: [], ...request }).toEqual({ method: 'session.state', args: [] });
    }
  }
  return requests.filter(request => request.method !== 'session.state');
}

function expectScripts(service: Awaited<ReturnType<typeof endpoint>>, ...scripts: Script[]) {
  expect.soft(businessRequests(service))
    .toEqual(scripts.map(script => ({ method: 'loadScript', args: [script] })));
}

// If a refusal discards the binding, automatic discovery must be able to
// find B. Keep the real checks, but never discover a user's local workbench.
function restrictDiscovery(port: number) {
  const { findExistingWorkbench, startWorkbench } = workbench;
  const discover = vi.spyOn(workbench, 'findExistingWorkbench').mockImplementation(probe =>
    findExistingWorkbench(probe, port, port));
  const launch = vi.spyOn(workbench, 'startWorkbench').mockImplementation(options =>
    startWorkbench({ ...options, port, spawnUi: () => { throw new Error('Unexpected UI launch'); } }));
  onTestFinished(() => { discover.mockRestore(); launch.mockRestore(); });
  return launch;
}

async function expectRefused(session: ReturnType<typeof createLiveSession>, id: string) {
  const reply = await dispatchTool('script.open', { script: draft(id) }, session);
  expect.soft(reply.ok, id).toBe(false);
  if (!reply.ok) expect.soft(reply.error).toMatch(/工作台|身份|端口|重定向|会话|workbench|identity|port|redirect|session/i);
}

async function openAndDisconnect(service: Awaited<ReturnType<typeof endpoint>>, session: ReturnType<typeof createLiveSession>) {
  const initial = draft('original');
  const clients: Socket[] = [];
  const observe = (message: unknown) => { clients.push((message as { socket: Socket }).socket); };
  const channelSocket = channel('net.client.socket');
  channelSocket.subscribe(observe);
  try {
    expect(await dispatchTool('script.open', { script: initial }, session))
      .toMatchObject({ ok: true, data: { opened: true } });
  } finally { channelSocket.unsubscribe(observe); }
  expectScripts(service, initial);
  expect(service.sockets.clients.size).toBe(1);
  // The server may finish its close handshake before the client learns
  // of the disconnect. Observe the client end of this exact upgrade too.
  const [{ clientPort }] = service.upgrades;
  const client = clients.find(socket => socket.localPort === clientPort && socket.remotePort === service.port);
  if (!client) throw new Error('Missing client socket for the original workbench');
  const [socket] = service.sockets.clients;
  const closed = Promise.all([once(socket, 'close'), once(client, 'close')]);
  socket.close(1001);
  await closed;
}

it.each([
  { connected: false, status: 200 }, { connected: false, status: 302 },
  { connected: true, status: 200 }, { connected: true, status: 302 },
  { connected: false, status: '200 from another workbench', fromId: 'original-workbench', toId: 'replacement-workbench' },
  { connected: true, status: '200 from another workbench', fromId: 'original-workbench', toId: 'replacement-workbench' },
  { connected: false, status: '200 without a session ID', fromId: 'original-workbench' },
  { connected: true, status: '200 without a session ID', fromId: 'original-workbench' },
  { connected: false, status: '200 with a new session ID after legacy selection', toId: 'new' },
])('rejects a replaced borrowed endpoint before script.open (previous RPC=$connected, HTTP $status)', async ({
  connected, status, fromId, toId,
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
  const replaced = fromId !== undefined || toId !== undefined;
  try {
    current = await endpoint(0, 'healthy', fromId);
    const { port } = current;
    restrictDiscovery(port);
    await borrow(port);
    expect(current.probes).toContain('GET');
    expect(current.upgrades).toEqual([]);
    if (connected) await openAndDisconnect(current, session);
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
    current = await endpoint(port, health, toId);
    await expectRefused(session, 'must-stay-local');
    // A disconnected legacy session already requires explicit reselection.
    if (!connected || fromId !== undefined) expect.soft(current.probes).toContain('GET');
    for (const peer of [current, target]) {
      if (!peer) continue;
      if (!replaced) expect.soft(peer.upgrades).toEqual([]);
      expectScripts(peer);
    }
    if (!replaced) {
      await current.close();
      current = undefined;
      current = await endpoint(port, 'healthy', 'new-workbench');
    }
    // Now even the unrelated/redirect cases have a healthy successor which
    // would accept a draft sent by an accidental return to discovery.
    await expectRefused(session, 'still-for-original');
    expectScripts(current);
    if (target) expectScripts(target);
    // A different healthy instance stays on the port. Re-selecting it is
    // explicit consent to send the new draft, never to retry the old one.
    await borrow(port);
    expectScripts(current);
    const recovered = draft('recovered');
    expect(await open(recovered)).toMatchObject({ ok: true, data: { opened: true } });
    expect(current.upgrades.some(upgrade => upgrade.path === '/kernel-ws')).toBe(true);
    expectScripts(current, recovered);
  } finally {
    try { await session.dispose(); }
    finally { await Promise.all([current?.close(), target?.close()]); }
  }
}, 20_000);

it.each([false, true])('requires explicit reselection after a legacy RPC disconnect (listener replaced=%s)', async replaced => {
  const first = await endpoint();
  const { port } = first;
  restrictDiscovery(port);
  let service: typeof first | undefined = first;
  const session = createLiveSession();
  const select = () => dispatchTool('workbench.start', { port }, session);
  try {
    expect(await select()).toMatchObject({ ok: true, data: { reused: true } });
    expect(first.probes).toContain('GET');
    await openAndDisconnect(first, session);
    expect.soft(first.requests[0][0]?.method).toBe('session.state');
    if (replaced) {
      await first.close();
      service = undefined;
      service = await endpoint(port);
      expect(service.port).toBe(first.port);
    }
    const previous = replaced ? [] : [draft('original')];
    for (const id of ['only-for-original', 'still-for-original']) {
      await expectRefused(session, id);
      expectScripts(service, ...previous);
    }
    expect(await select()).toMatchObject({ ok: true, data: { reused: true } });
    expectScripts(service, ...previous);
    const next = draft('legacy-after-reselection');
    expect(await dispatchTool('script.open', { script: next }, session)).toMatchObject({ ok: true, data: { opened: true } });
    expectScripts(service, ...previous, next);
  } finally {
    try { await session.dispose(); }
    finally { await service?.close(); }
  }
});

it('automatically reconnects after verifying the same session ID on the new socket', async () => {
  const service = await endpoint(0, 'healthy', 'stable-session');
  const session = createLiveSession();
  try {
    expect(await dispatchTool('workbench.start', { port: service.port }, session))
      .toMatchObject({ ok: true, data: { reused: true } });
    await openAndDisconnect(service, session);
    const before = service.probes.length;
    const next = draft('verified-reconnect');
    expect(await dispatchTool('script.open', { script: next }, session)).toMatchObject({ ok: true, data: { opened: true } });
    expect(service.probes.slice(before)).toContain('GET');
    expect(service.requests).toHaveLength(2);
    expect(service.requests[1][0]?.method).toBe('session.state');
    expectScripts(service, draft('original'), next);
  } finally {
    try { await session.dispose(); }
    finally { await service.close(); }
  }
});

it.each(['workbench-B', undefined])('rejects a new RPC identity despite unchanged HTTP identity on reconnect (WS ID=%s)', async sessionId => {
  const first = await endpoint(0, 'healthy', 'workbench-A');
  const { port } = first;
  restrictDiscovery(port);
  const session = createLiveSession();
  let current: typeof first | undefined = first;
  try {
    expect(await dispatchTool('workbench.start', { port }, session))
      .toMatchObject({ ok: true, data: { reused: true } });
    await openAndDisconnect(first, session);
    await first.close();
    current = undefined;
    current = await endpoint(port, 'healthy', 'workbench-A', { sessionId });
    expect(current.port).toBe(first.port);
    await expectRefused(session, 'must-stay-with-A');
    expect(current.probes).toContain('GET');
    expect(current.requests.flat().map(request => request.method)).toContain('session.state');
    expectScripts(current);
    current.publishRpcIdentity();
    await expectRefused(session, 'also-for-A');
    expectScripts(current);
    expectScripts(first, draft('original'));
    // A becomes reachable again. Only an independently requested new
    // draft can be sent once its identity is verified on both transports.
    await current.close();
    current = undefined;
    current = await endpoint(port, 'healthy', 'workbench-A');
    const recovered = draft('fresh-for-restored-A');
    expect(await dispatchTool('script.open', { script: recovered }, session))
      .toMatchObject({ ok: true, data: { opened: true } });
    expect(current.probes).toContain('GET');
    expect(current.requests[0][0]?.method).toBe('session.state');
    expectScripts(current, recovered);
  } finally {
    try { await session.dispose(); }
    finally { await current?.close(); }
  }
});

it.each([
  { owned: true, connected: false }, { owned: true, connected: true },
  { owned: false, connected: false }, { owned: false, connected: true },
])('requires explicit selection of a successor after child exit or failed reselection (owned=$owned, previous RPC=$connected)', async ({
  owned, connected,
}) => {
  const first = await endpoint(0, 'healthy', 'workbench-A');
  const { port } = first;
  let unrelated: typeof first | undefined;
  let second: typeof first | undefined;
  const launch = restrictDiscovery(port);
  const child = Object.assign(new EventEmitter(), {
    pid: 2_000_000_000, exitCode: null as number | null, signalCode: null, kill: vi.fn(() => false),
  });
  if (owned) launch.mockResolvedValueOnce({
    url: 'http://127.0.0.1:' + port + '/', reused: false, sessionId: 'workbench-A', child: child as unknown as ChildProcess,
  });
  const session = createLiveSession();
  const select = () => dispatchTool('workbench.start', { port }, session);
  const open = (script: Script) => dispatchTool('script.open', { script }, session);
  try {
    expect(await select()).toMatchObject({ ok: true, data: { reused: !owned } });
    if (connected) await openAndDisconnect(first, session);
    await first.close();
    if (owned) {
      child.exitCode = 89;
      child.emit('exit', child.exitCode, null);
      child.emit('close', child.exitCode, null);
    } else {
      unrelated = await endpoint(port, 'unrelated');
      const failed = await select();
      expect(failed.ok).toBe(false);
      if (!failed.ok) expect(failed.error).toMatch(/占用|身份|端口|工作台|occupied|identity|port|workbench/i);
      expect(unrelated.probes).toContain('GET');
      expectScripts(unrelated);
      await unrelated.close();
    }
    second = await endpoint(port, 'healthy', 'workbench-B');
    expect(second.port).toBe(first.port);
    // A refusal must not reset the session to the initial discovery state.
    for (const id of ['only-for-A', 'also-for-A']) {
      await expectRefused(session, id);
      expectScripts(second);
    }
    expect(await select()).toMatchObject({ ok: true, data: { reused: true } });
    expectScripts(second);
    const recovered = draft('only-for-B');
    expect(await open(recovered)).toMatchObject({ ok: true, data: { opened: true } });
    expectScripts(second, recovered);
  } finally {
    try { await session.dispose(); }
    finally {
      await Promise.all([first.close(), unrelated?.close(), second?.close()]);
    }
  }
}, 20_000);

it.each(['workbench-B', 'workbench-A'])('never dispatches actions.execute_steps to B before explicit selection (HTTP ID=%s)', async advertised => {
  const first = await endpoint(0, 'healthy', 'workbench-A', { sessionId: 'workbench-A', connected: true });
  const { port } = first;
  restrictDiscovery(port);
  let current: typeof first | undefined = first;
  const session = createLiveSession();
  const select = () => dispatchTool('workbench.start', { port }, session);
  const execute = (script: Script) => dispatchTool('actions.execute_steps', { script }, session);
  try {
    expect(await select()).toMatchObject({ ok: true, data: { reused: true } });
    await openAndDisconnect(first, session);
    await first.close();
    current = undefined;
    current = await endpoint(port, 'healthy', advertised, { sessionId: 'workbench-B', connected: true });
    for (const id of ['execute-for-A', 'also-execute-for-A']) {
      const reply = await execute(draft(id));
      expect.soft(reply.ok ? reply.data : reply)
        .toMatchObject({ ok: false, error: expect.stringMatching(/工作台|身份|会话|workbench|identity|session/i) });
      expectScripts(current);
    }
    expect(current.probes).toContain('GET');
    if (advertised === 'workbench-A') {
      expect(current.requests.flat().map(request => request.method)).toContain('session.state');
      current.publishRpcIdentity();
    }
    expect(await select()).toMatchObject({ ok: true, data: { reused: true } });
    expectScripts(current);
    const recovered = draft('execute-for-B');
    expect(await execute(recovered)).toMatchObject({ ok: true, data: { ok: true } });
    const calls = businessRequests(current);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('playback');
    expect(calls[0].args?.[0]).toEqual(recovered);
  } finally {
    try { await session.dispose(); }
    finally { await current?.close(); }
  }
});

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
    expectScripts(service, ...drafts);
    expect(service.requests).toHaveLength(1);
    expect(service.requests[0][0].method).toBe('session.state');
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
    expectScripts(first, initial);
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
    if (second) {
      expect.soft(second.probes).toContain('GET');
      expectScripts(second);
    }
    expect(await open(next)).toMatchObject({ ok: true, data: { opened: true } });
    if (second) {
      expectScripts(first, initial);
      expectScripts(second, next);
    } else {
      expectScripts(first, initial, next);
      expect(first.upgrades).toHaveLength(1);
      expect(first.sockets.clients.has(originalSocket)).toBe(true);
      expect(originalSocket.readyState).toBe(WebSocket.OPEN);
    }
  } finally {
    try { await session.dispose(); }
    finally { await Promise.all([first.close(), second?.close()]); }
  }
}, 20_000);

it.each([
  { initialId: 'first-workbench', successorId: 'second-workbench' },
  { initialId: 'first-workbench', successorId: undefined },
  { initialId: undefined, successorId: 'second-workbench' },
])('refuses a handoff during the health probe (initial ID=$initialId, successor ID=$successorId)', async ({
  initialId, successorId,
}) => {
  const first = await endpoint(0, 'healthy', initialId);
  restrictDiscovery(first.port);
  const session = createLiveSession();
  let successor: ReturnType<typeof endpoint> | undefined;
  try {
    expect(await dispatchTool('workbench.start', { port: first.port }, session))
      .toMatchObject({ ok: true, data: { reused: true } });
    expect(first.probes).toContain('GET');
    const before = first.probes.length;
    first.transferOnHealth(async () => {
      // For legacy selection even repeated HTTP checks omit the identity.
      // B can only be distinguished by asking the actual RPC socket.
      const advertised = initialId === undefined ? undefined : successorId;
      successor = endpoint(first.port, 'healthy', advertised, { sessionId: successorId });
      await successor;
    });
    const reply = await dispatchTool('script.open', { script: draft('only-for-first') }, session);
    const second = await successor;
    if (!second) throw new Error('No health probe reached the original listener before script.open');
    expect(second.port).toBe(first.port);
    expect(first.probes.slice(before)).toContain('GET');
    expect(first.upgrades).toEqual([]);
    // A second health check can expose B before a WebSocket is needed.
    // Otherwise B must have answered the read-only RPC on the new socket.
    if (initialId === undefined || !second.probes.includes('GET')) {
      expect(second.upgrades).toContainEqual(expect.objectContaining({ path: '/kernel-ws' }));
      expect.soft(second.requests.flat().map(request => request.method)).toContain('session.state');
    }
    expectScripts(second);
    expect.soft(reply.ok).toBe(false);
    if (!reply.ok) expect(reply.error).toMatch(/工作台|身份|会话|workbench|identity|session/i);
    second.publishRpcIdentity();
    await expectRefused(session, 'still-only-for-first');
    expectScripts(second);
    expect(await dispatchTool('workbench.start', { port: second.port }, session))
      .toMatchObject({ ok: true, data: { reused: true } });
    expectScripts(second);
    const recovered = draft('only-for-second');
    expect(await dispatchTool('script.open', { script: recovered }, session))
      .toMatchObject({ ok: true, data: { opened: true } });
    expectScripts(second, recovered);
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
