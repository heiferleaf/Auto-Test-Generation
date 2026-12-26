import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { expect, it, vi } from 'vitest';
import { replyText } from './helpers/read-text-failure';
import { temporaryReports } from './helpers/temporary-reports';

const root = fileURLToPath(new URL('../', import.meta.url));
const suite = temporaryReports();

// Observe requests inside the real Node HTTP server. A healthy response from
// another process reusing this port cannot produce the expected evidence.
// The unref'ed fallback is armed only by this test's finally block.
const observer = `
  import { randomUUID } from 'node:crypto';
  import { channel } from 'node:diagnostics_channel';
  import { existsSync, writeFileSync } from 'node:fs';
  import { basename, join } from 'node:path';
  import { setTimeout as delay } from 'node:timers/promises';
  import { isMainThread } from 'node:worker_threads';
  const dir = process.env.ATG_EOF_DIR;
  const owner = Number(process.env.ATG_EOF_PARENT);
  const pendingPort = Number(process.env.ATG_EOF_PENDING_PORT);
  // Include helpers spawned by Node, even if the helper itself is not Node.
  channel('child_process').subscribe(({ process: child }) => {
    child.once('spawn', () => writeFileSync(join(dir, child.pid + '.spawn'), String(process.pid)));
  });
  if (isMainThread && !owner) {
    process.env.ATG_EOF_PARENT = String(process.pid);
    if (pendingPort) process.stdin.once('end', () => writeFileSync(join(dir, 'eof'), String(process.pid)));
  } else if (isMainThread && owner !== process.pid) {
    const instance = randomUUID();
    const record = JSON.stringify({ pid: process.pid, owner, instance });
    writeFileSync(join(dir, process.pid + '.child'), record);
    channel('http.server.request.start').subscribe(({ request }) => {
      const token = request.headers['x-atg-eof-probe'];
      if (request.url !== '/health') return;
      if (typeof token === 'string' && /^[a-f0-9-]{36}$/.test(token)) {
        writeFileSync(join(dir, token + '.probe'), record);
      }
    });
    setInterval(() => {
      if (existsSync(join(dir, 'cleanup'))) process.exit(88);
      if (existsSync(join(dir, instance + '.crash'))) process.exit(89);
    }, 100).unref();
    // Only hold the UI entry point itself. The tsx wrapper can also have
    // serve.ts in its argument list and must be free to spawn the actual UI.
    if (pendingPort && ['serve.ts', 'serve.js'].includes(basename(process.argv[1] ?? ''))
        && !existsSync(join(dir, 'pending'))) {
      writeFileSync(join(dir, 'pending'), record);
      const limit = Date.now() + 30_000;
      while (!existsSync(join(dir, 'eof'))) {
        if (Date.now() > limit) throw new Error('Missing stdin EOF in startup fixture');
        await delay(10);
      }
    }
  }
`;
const preload = '--import=data:text/javascript;base64,' + Buffer.from(observer).toString('base64');

function session(name: string, dir: string, pendingPort?: number) {
  const client = new Client({ name, version: '1' });
  const server = spawn(process.execPath, ['--import', 'tsx', 'src/mcp/main.ts'], {
    cwd: root, stdio: 'pipe', windowsHide: true,
    env: {
      ...process.env, ATG_EOF_PARENT: '', ATG_EOF_DIR: dir,
      ATG_EOF_PENDING_PORT: String(pendingPort ?? 0),
      NODE_OPTIONS: [process.env.NODE_OPTIONS, preload].filter(Boolean).join(' '),
    },
  });
  let diagnostic = '';
  server.stderr.on('data', data => { diagnostic = (diagnostic + String(data)).slice(-4096); });
  let connected = false;
  async function requestStart(port: number) {
    // This transport only owns the streams. It cannot send a timeout signal
    // to the server as part of the lifecycle under test.
    if (!connected) {
      await client.connect(new StdioServerTransport(server.stdout, server.stdin), { timeout: 12_000 });
      connected = true;
    }
    return client.callTool({ name: 'workbench.start', arguments: { port } },
      undefined, { timeout: 25_000 });
  }
  async function start(port: number, reused: boolean) {
    const reply = await requestStart(port);
    const text = replyText(reply);
    expect(reply.isError, text + '\n' + diagnostic).not.toBe(true);
    const result = JSON.parse(text);
    expect(result).toMatchObject({ reused, url: expect.any(String) });
    const url = new URL(result.url);
    expect(['localhost', '127.0.0.1', '[::1]']).toContain(url.hostname);
    expect(Number(url.port)).toBe(port);
  }
  async function eof() {
    expect(server.exitCode ?? server.signalCode).toBeNull();
    server.stdin.end();
    await vi.waitFor(() => expect(server.exitCode, diagnostic).toBe(0), { timeout: 10_000 });
    expect(server.signalCode).toBeNull();
  }
  async function cleanup() {
    try { await client.close(); }
    finally {
      if (server.pid && (server.exitCode ?? server.signalCode) === null) server.kill();
      if (server.pid) await vi.waitFor(() => expect(server.exitCode ?? server.signalCode).not.toBeNull(),
        { timeout: 5000 });
    }
  }
  return { server, start, requestStart, eof, cleanup };
}

async function probe(port: number, dir: string) {
  const token = randomUUID();
  const response = await fetch('http://127.0.0.1:' + port + '/health', {
    headers: { 'x-atg-eof-probe': token, Connection: 'close' }, redirect: 'error', signal: AbortSignal.timeout(3000),
  });
  expect(response.ok).toBe(true);
  expect(await response.json()).toMatchObject({ service: 'electron-auto-test', protocol: 1 });
  const identity = JSON.parse(await readFile(join(dir, token + '.probe'), 'utf8'));
  expect(Number.isSafeInteger(identity.pid) && identity.pid > 0).toBe(true);
  return identity as { pid: number; owner: number; instance: string };
}

function exited(pid: number) {
  // Only query existence. Never signal a process identified by port or PID.
  try { process.kill(pid, 0); return false; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    throw error;
  }
}

async function waitForRelease(pid: number, port: number) {
  await vi.waitFor(() => expect(exited(pid), 'workbench PID ' + pid).toBe(true), { timeout: 8000 });
  // Windows may report ESRCH before the listener is gone. Retry only the
  // fixture's bind, never an MCP launch or any operation against a service.
  const deadline = Date.now() + 3000;
  for (;;) {
    const check = createServer(socket => socket.destroy());
    try { await once(check.listen(port, '127.0.0.1'), 'listening'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || Date.now() >= deadline) throw error;
      await delay(50);
      continue;
    }
    await new Promise<void>((resolve, reject) => check.close(error => error ? reject(error) : resolve()));
    return;
  }
}

type Peer = ReturnType<typeof session>;
type Identity = Awaited<ReturnType<typeof probe>>;

async function expectNoDescendants(dir: string) {
  await vi.waitFor(async () => {
    const files = (await readdir(dir)).filter(file => /^\d+\.(child|spawn)$/.test(file));
    expect(files.filter(file => !exited(Number.parseInt(file, 10)))).toEqual([]);
  }, { timeout: 8000 });
}

type Scenario = {
  dir: string; port: number; open: (name: string, pendingPort?: number) => Peer;
  startOwned: (peer: Peer) => Promise<Identity>; inspect: () => Promise<Identity>;
};

async function withSessions(run: (context: Scenario) => Promise<void>) {
  const dir = await mkdtemp(join(suite, 'workbench-'));
  const reservation = createServer();
  const sessions: Peer[] = [];
  try {
    await new Promise<void>((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = (reservation.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const open = (name: string, pendingPort?: number) => {
      const peer = session(name, dir, pendingPort);
      sessions.push(peer);
      return peer;
    };
    const inspect = () => probe(port, dir);
    async function startOwned(peer: Peer) {
      await peer.start(port, false);
      const identity = await inspect();
      expect(identity.owner).toBe(peer.server.pid);
      expect(identity.pid).not.toBe(peer.server.pid);
      return identity;
    }
    await run({ dir, port, open, startOwned, inspect });
    // A cleanup-triggered exit must never turn a process leak into a pass.
    await expectNoDescendants(dir);
  } finally {
    if (reservation.listening) await new Promise<void>(resolve => reservation.close(() => resolve()));
    await writeFile(join(dir, 'cleanup'), '');
    const cleanup = await Promise.allSettled(sessions.map(peer => peer.cleanup()));
    await expectNoDescendants(dir);
    for (const result of cleanup) if (result.status === 'rejected') throw result.reason;
  }
}

async function sharedWorkbench(run: (context: Scenario & {
  owner: Peer; borrower: Peer; original: Identity;
}) => Promise<void>) {
  await withSessions(async context => {
    const owner = context.open('workbench-owner');
    const original = await context.startOwned(owner);
    const borrower = context.open('workbench-borrower');
    await borrower.start(context.port, true);
    expect(await context.inspect()).toEqual(original);
    await run({ ...context, owner, borrower, original });
  });
}

it('releases all descendants on real stdin EOF while the first workbench.start is pending', async () => {
  await withSessions(async ({ dir, port, open }) => {
    const owner = open('workbench-startup', port);
    let settled = false;
    const markSettled = () => { settled = true; };
    // Closing the transport may reject the request. An early reply of either
    // kind invalidates the scenario, including a failure before child creation.
    void owner.requestStart(port).then(markSettled, markSettled);
    const child = await vi.waitFor(async () =>
      JSON.parse(await readFile(join(dir, 'pending'), 'utf8')) as Identity, { timeout: 18_000 });
    expect(child.owner).toBe(owner.server.pid);
    expect(child.pid).not.toBe(owner.server.pid);
    expect(exited(child.pid)).toBe(false);
    expect(settled).toBe(false);
    await owner.eof();
    expect(await readFile(join(dir, 'eof'), 'utf8')).toBe(String(owner.server.pid));
  });
}, 65_000);

it('keeps the same workbench alive after borrower EOF and releases it after owner EOF', async () => {
  await sharedWorkbench(async ({ owner, borrower, original, inspect, port }) => {
    await borrower.eof();
    expect(await inspect()).toEqual(original);
    expect(owner.server.exitCode ?? owner.server.signalCode).toBeNull();

    await owner.eof();
    await waitForRelease(original.pid, port);
  });
}, 120_000);

async function refuseOccupied(peer: Peer, port: number, redirect: boolean) {
  const identity = { service: 'unrelated-fixture', protocol: 1, token: randomUUID() };
  const requests: string[] = [];
  const target = createHttpServer((request, response) => {
    if (request.url !== '/health') return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    response.end(JSON.stringify({ service: 'electron-auto-test', protocol: 1 }));
  });
  let location: string | undefined;
  const foreign = createHttpServer((request, response) => {
    requests.push(request.method + ' ' + request.url);
    if (location) return response.writeHead(302, { Location: location, Connection: 'close' }).end();
    response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    response.end(JSON.stringify(identity));
  });
  foreign.on('upgrade', (_request, socket) => { requests.push('upgrade'); socket.destroy(); });
  async function verifyForeign() {
    expect(foreign.listening).toBe(true);
    const response = await fetch('http://127.0.0.1:' + port + '/health', {
      signal: AbortSignal.timeout(3000), redirect: 'manual', headers: { Connection: 'close' },
    });
    if (location) {
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(location);
      const healthy = await fetch(location, { signal: AbortSignal.timeout(3000), redirect: 'error' });
      expect(healthy.status).toBe(200);
      expect(await healthy.json()).toEqual({ service: 'electron-auto-test', protocol: 1 });
      return;
    }
    expect(await response.json()).toEqual(identity);
  }
  try {
    await new Promise<void>((resolve, reject) => foreign.once('error', reject).listen(port, '127.0.0.1', resolve));
    if (redirect) {
      await new Promise<void>((resolve, reject) => target.once('error', reject).listen(0, '127.0.0.1', resolve));
      location = 'http://127.0.0.1:' + (target.address() as AddressInfo).port + '/health';
    }
    await verifyForeign();
    requests.length = 0;
    const refused = await peer.requestStart(port);
    const text = replyText(refused);
    expect(refused.isError, text).toBe(true);
    expect(text).toMatch(/占用|身份|其它服务|其他服务|冲突|重定向|occupied|in use|different service|conflict|redirect/i);
    expect(requests).toContain('GET /health');
    expect(requests.filter(request => !/^(GET|HEAD) /.test(request))).toEqual([]);
    await verifyForeign();
  } finally {
    await Promise.all([foreign, target].filter(server => server.listening).map(server => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }));
  }
}

it.each([
  { kind: 'unrelated HTTP 200', redirect: false },
  { kind: 'HTTP 302 to another healthy workbench', redirect: true },
])('rechecks a borrowed port after owner EOF, rejects $kind and recovers on the same session', async ({ redirect }) => {
  await sharedWorkbench(async ({ owner, borrower, port, original, startOwned }) => {
    await owner.eof();
    await waitForRelease(original.pid, port);
    await refuseOccupied(borrower, port, redirect);
    // No new MCP initialization between reuse, refusal, and this fresh launch.
    const replacement = await startOwned(borrower);
    expect(replacement.instance).not.toBe(original.instance);
    await borrower.eof();
  });
}, 165_000);

it.each([false, true])('restarts after an owned workbench crash on the same port (occupied first=%s)', async occupied => {
  await withSessions(async ({ open, startOwned, dir, port }) => {
    const owner = open('workbench-restart');
    const original = await startOwned(owner);
    // The HTTP responder exits itself. No signal is sent to a PID or port.
    await writeFile(join(dir, original.instance + '.crash'), '');
    await waitForRelease(original.pid, port);
    if (occupied) await refuseOccupied(owner, port, false);
    const replacement = await startOwned(owner);
    expect(replacement.instance).not.toBe(original.instance);
    await owner.eof();
  });
}, 120_000);
