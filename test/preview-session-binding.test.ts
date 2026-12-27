import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { expect, it, onTestFinished } from 'vitest';
import { WebSocketServer } from 'ws';
import { barrier, pauseFileReceipt } from './helpers/file-read-barrier';
import { replyText } from './helpers/read-text-failure';
import { temporaryReports } from './helpers/temporary-reports';

const directory = temporaryReports();

function draft(id: string) {
  return { schema: 'electron-auto-test/step/v2', app: { name: id },
    steps: [{ id, type: 'click', source: 'agent', locator: { testId: id } }] };
}

// Two borrowed workbenches deliberately accept the same drafts. Record before replying:
// failing the public call after another workbench received a draft cannot undo that delivery.
async function endpoint(connected = false, generation: { connectionGeneration?: unknown } = {
  connectionGeneration: connected ? 1 : 0,
}) {
  const sessionId = randomUUID();
  const gate = barrier();
  let holdIdentity = false;
  let healthChecks = 0;
  const calls: { method: string; args: unknown[] }[] = [];
  const snapshots = new Map<string, ReturnType<typeof draft>>();
  const http = createServer(async (request, response) => {
    if (request.url === '/?preview=1') {
      response.writeHead(200, { 'Content-Type': 'text/html', Connection: 'close' });
      return response.end('<title>' + sessionId + '</title>');
    }
    if (request.url === '/fixture/read-complete') {
      await gate.hold('file read');
      return response.writeHead(204, { Connection: 'close' }).end();
    }
    if (request.url === '/health') {
      healthChecks++;
      if (holdIdentity) await gate.hold('health');
    }
    const payload = request.url === '/health' ? { service: 'electron-auto-test', protocol: 1, sessionId }
      : snapshots.get(request.url ?? '');
    response.writeHead(payload ? 200 : 404, { 'Content-Type': 'application/json', Connection: 'close' });
    response.end(JSON.stringify(payload));
  });
  const sockets = new WebSocketServer({ server: http, path: '/kernel-ws' });
  sockets.on('connection', socket => socket.on('message', async raw => {
    const { id, ...frame } = JSON.parse(raw.toString());
    const { method, args = [] } = frame;
    calls.push({ ...frame, args });
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
    if (method === 'session.state') {
      if (holdIdentity) await gate.hold('session.state');
      if (socket.readyState === socket.OPEN) reply({
        sessionId, mode: 'idle', revision: 1, connected, connectedPort: connected ? 9244 : undefined, ...generation,
        targets: connected ? [{ id: 'fixture', type: 'page', title: 'Controlled' }] : [],
      });
      return;
    }
    if (method === 'readText' && connected) return reply({ text: 'Order 17', truncated: false });
    if (method === 'playback' && connected) return reply({ ok: true });
    if (method === 'previewScript' && args?.[0]?.steps) {
      const key = randomUUID();
      snapshots.set('/preview/' + key, args[0]);
      if (snapshots.size > 4) snapshots.delete([...snapshots.keys()][0]);
      return reply({ id: key, steps: args[0].steps.length });
    }
    socket.send(JSON.stringify({ id, ok: false, error: 'Unexpected method ' + method }));
  }));
  onTestFinished(async () => {
    gate.resume();
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>(resolve => sockets.close(() => resolve()));
    http.closeAllConnections();
    if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
  });
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const port = (http.address() as AddressInfo).port;
  async function read(link: string) {
    const page = new URL(link);
    expect(page.protocol).toBe('http:');
    expect(['127.0.0.1', 'localhost', '[::1]']).toContain(page.hostname);
    expect(page.username + page.password).toBe('');
    expect(Number(page.port)).toBe(port);
    expect(page.pathname + page.search).toBe('/?preview=1');
    expect(page.hash).toMatch(/^#[a-zA-Z0-9_-]+$/);
    const get = (url: URL) => fetch(url, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    const shell = await get(page);
    expect(shell.status).toBe(200);
    expect(await shell.text()).toBe('<title>' + sessionId + '</title>');
    const response = await get(new URL('/preview/' + page.hash.slice(1), page));
    return response.ok ? await response.json() : response.status;
  }
  return { port, calls, read, gate, get healthChecks() { return healthChecks; }, pauseIdentity() { holdIdentity = true; } };
}

type Reply = Awaited<ReturnType<Client['callTool']>>;
function success(reply: Reply) {
  const text = replyText(reply);
  expect(reply.isError, text).not.toBe(true);
  return JSON.parse(text);
}

async function stdio(preload: string[]) {
  const client = new Client({ name: 'preview-binding', version: '1' });
  const server = spawn(process.execPath, [...preload, '--import', 'tsx', 'src/mcp/main.ts'], { windowsHide: true, stdio: 'pipe' });
  const exit = once(server, 'exit');
  const requests = new PassThrough();
  server.stderr.resume();
  onTestFinished(async () => {
    try { await client.close(); }
    finally {
      requests.destroy();
      server.stdin.end();
      const timeout = setTimeout(() => server.kill(), 4000);
      try { expect(await exit).toEqual([0, null]); }
      finally { clearTimeout(timeout); }
    }
  });
  // One write reproduces back-to-back submissions. It does not establish their
  // processing order in the child. The gated cases below verify actual overlap.
  let batch: Buffer[] | undefined;
  requests.on('data', (chunk: Buffer) => {
    if (!batch) return server.stdin.write(chunk);
    batch.push(chunk);
    if (batch.length === 2) {
      server.stdin.write(Buffer.concat(batch));
      batch = undefined;
    }
  });
  await client.connect(new StdioServerTransport(server.stdout, requests));
  return { client, batchNextTwo() { batch = []; } };
}

type Endpoint = Awaited<ReturnType<typeof endpoint>>;

// Only an empty identity probe is allowed. Keep requests with no arguments,
// unknown methods and any extra payload on a purported probe in the evidence.
function nonProbes(endpoint: Endpoint, start = 0) {
  return endpoint.calls.slice(start).filter(call => !(
    call.method === 'session.state' && Array.isArray(call.args) && call.args.length === 0
    && Object.keys(call).every(key => key === 'method' || key === 'args')
  ));
}

function expectSingleDelivery(endpoint: Endpoint, method: string, expected: ReturnType<typeof draft>,
  other: ReturnType<typeof draft>, start = 0) {
  const calls = nonProbes(endpoint, start);
  expect(calls).toHaveLength(1);
  const [{ args, ...fields }] = calls;
  expect(fields.method).toBe(method);
  expect(Array.isArray(args)).toBe(true);
  expect(args[0]).toStrictEqual(expected);
  // Optional execution metadata is legitimate. Neither it nor any other wire
  // field may carry a copy of either draft, even inside a nested object.
  const extras = JSON.stringify([fields, args.slice(1)]);
  for (const marker of [expected.app.name, other.app.name]) expect(extras).not.toContain(marker);
}

async function selectWorkbench(client: Client, port: number) {
  const selected = success(await client.callTool({ name: 'workbench.start', arguments: { port } }, undefined, { timeout: 5000 }));
  expect(selected.reused).toBe(true);
  expect(Number(new URL(selected.url).port)).toBe(port);
}

async function expectUpgrade(client: Client, service: Endpoint, path: string) {
  const rejected = await client.callTool({ name: 'actions.execute_steps', arguments: { path } });
  const diagnostic = replyText(rejected);
  expect.soft(rejected.isError, diagnostic).toBe(true);
  expect.soft(diagnostic).toMatch(/工作台|workbench/i);
  expect.soft(diagnostic).toMatch(/更新|升级|重启|重新启动|update|upgrade|restart/i);
  expect.soft(nonProbes(service)).toEqual([]);
}

it('refuses file execution on a legacy workbench but keeps object playback and read-only tools available', async () => {
  const legacy = await endpoint(true, {});
  const { client } = await stdio([]);
  await selectWorkbench(client, legacy.port);
  const path = join(directory, 'orders.json');
  const file = draft('file-only');
  const object = draft('in-memory');
  await writeFile(path, JSON.stringify(file));
  await expectUpgrade(client, legacy, path);

  const query = { targetId: 'fixture', locator: { css: '#receipt' } };
  expect(success(await client.callTool({ name: 'page.read_text', arguments: query })))
    .toEqual({ text: 'Order 17', truncated: false });
  const start = legacy.calls.length;
  expect(success(await client.callTool({ name: 'actions.execute_steps', arguments: { script: object } })))
    .toMatchObject({ ok: true });
  expectSingleDelivery(legacy, 'playback', object, file, start);
  const preview = success(await client.callTool({ name: 'script.preview', arguments: { path } }));
  expect(await legacy.read(preview.url)).toStrictEqual(file);
  expect(nonProbes(legacy).map(call => call.method)).toEqual(['readText', 'playback', 'previewScript']);
  expect(nonProbes(legacy)[0].args).toEqual([query]);
}, 30_000);

it('requires a nonnegative safe integer connection generation before file playback', async () => {
  const { client } = await stdio([]);
  const path = join(directory, 'generation.json');
  const script = draft('valid-file');
  await writeFile(path, JSON.stringify(script));
  for (const connectionGeneration of [null, '1', -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = await endpoint(true, { connectionGeneration });
    await selectWorkbench(client, invalid.port);
    await expectUpgrade(client, invalid, path);
  }
  for (const connectionGeneration of [0, Number.MAX_SAFE_INTEGER]) {
    const current = await endpoint(true, { connectionGeneration });
    await selectWorkbench(client, current.port);
    const result = success(await client.callTool({ name: 'actions.execute_steps', arguments: { path } }));
    expect(result).toMatchObject({ ok: true });
    expect(nonProbes(current).map(call => [call.method, call.args[0]])).toEqual([['playback', script]]);
  }
}, 30_000);

async function expectPending(held: Endpoint, request: Promise<unknown>, expected: string[]) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const observed = await Promise.race([
      held.gate.started,
      request.then(() => 'request already returned'),
      new Promise<string>(resolve => { timer = setTimeout(() => resolve('no pending read observed'), 4000); }),
    ]);
    expect(expected).toContain(observed);
    expect(nonProbes(held)).toEqual([]);
  } finally { clearTimeout(timer); }
}

async function switchWhilePending(client: Client, request: Promise<Reply>, held: Endpoint, b: Endpoint, fromFile: boolean,
  opening?: { first: Endpoint; started: Promise<void> }) {
  try {
    await expectPending(held, request, fromFile ? ['file read'] : ['health', 'session.state']);
    if (opening) {
      opening.first.gate.resume();
      await opening.started;
    }
    const before = b.healthChecks;
    await selectWorkbench(client, b.port);
    expect(b.healthChecks).toBeGreaterThan(before);
  } finally {
    opening?.first.gate.resume();
    held.gate.resume();
  }
}

// Implementation-level race regression. Force the overlap at the real file
// read boundary, and on first startup also at A's health response. Only those
// events and B's confirmed selection advance the test. Timers fail stalled
// fixtures. Ordinary unrestricted previews are covered by script-preview-mcp.
it.each([
  { name: 'script.preview', phase: 'unbound' }, { name: 'actions.execute_steps', phase: 'unbound' },
  { name: 'script.preview', phase: 'starting A' }, { name: 'actions.execute_steps', phase: 'starting A' },
  { name: 'actions.execute_steps', phase: 'already on A' },
])('never sends a $name file to a later selection while $phase', async ({ name, phase }) => {
  const b = await endpoint(true);
  const file = join(directory, name + ' ' + phase + '.json');
  const privateDraft = draft('before-b');
  await writeFile(file, JSON.stringify(privateDraft));
  const { preload, verifyRelease } = pauseFileReceipt(file, b.port);
  const { client } = await stdio(preload);
  let opening: { first: Endpoint; started: Promise<void> } | undefined;
  if (phase !== 'unbound') {
    const first = await endpoint(true);
    if (phase === 'starting A') first.pauseIdentity();
    opening = { first, started: selectWorkbench(client, first.port) };
    if (phase === 'starting A') await expectPending(first, opening.started, ['health']);
    else await opening.started;
  }
  const submit = () => client.callTool({ name, arguments: { path: file } });
  const request = submit();
  await switchWhilePending(client, request, b, b, true, opening);
  const prior = await request;
  await verifyRelease();
  const method = name === 'script.preview' ? 'previewScript' : 'playback';
  expect.soft(nonProbes(b)).toEqual([]);
  const priorCalls = opening && structuredClone(nonProbes(opening.first));
  if (opening && !prior.isError) {
    if (method === 'previewScript') expect(await opening.first.read(success(prior).url)).toEqual(privateDraft);
    else expect(success(prior)).toMatchObject({ ok: true });
  } else {
    expect.soft(prior.isError, replyText(prior)).toBe(true);
    if (opening) expect(priorCalls).toEqual([]);
  }
  const fresh = draft('explicitly-for-b');
  await writeFile(file, JSON.stringify(fresh));
  const response = success(await submit());
  if (method === 'previewScript') expect(await b.read(response.url)).toEqual(fresh);
  else expect(response).toMatchObject({ ok: true });
  expectSingleDelivery(b, method, fresh, privateDraft);
  if (opening) {
    expect(nonProbes(opening.first)).toStrictEqual(priorCalls);
    if (!prior.isError) expectSingleDelivery(opening.first, method, privateDraft, fresh);
  }
}, 30_000);

it.each([
  { input: 'script', interleave: 'same write' }, { input: 'path', interleave: 'same write' },
  { input: 'script', interleave: 'identity' }, { input: 'path', interleave: 'file read' },
])('binds a pending $input preview to the original workbench, $interleave', async ({ input, interleave }) => {
  const a = await endpoint();
  const b = await endpoint();
  const file = join(directory, 'A 的专用稿件 ' + interleave + '.json');
  const fromFile = input === 'path';
  const receipt = interleave === 'file read' ? pauseFileReceipt(file, a.port) : undefined;
  const { client, batchNextTwo } = await stdio(receipt?.preload ?? []);
  const select = (port: number) => selectWorkbench(client, port);
  const preview = (script: ReturnType<typeof draft>) => client.callTool({ name: 'script.preview', arguments: { script } });
  const link = (reply: Reply): string => success(reply).url;

  await select(b.port);
  const original = new Map<string, ReturnType<typeof draft>>();
  for (const id of ['b-1', 'b-2', 'b-3', 'b-4']) {
    const script = draft(id);
    original.set(link(await preview(script)), script);
  }
  expect(original.size).toBe(4);
  for (const [path, script] of original) expect(await b.read(path)).toEqual(script);
  await select(a.port);
  const boundary = b.calls.length;
  const privateDraft = draft(fromFile ? 'only-for-a-file' : 'only-for-a-script');
  if (fromFile) await writeFile(file, JSON.stringify(privateDraft));
  const args = fromFile ? { path: file } : { script: privateDraft };
  if (interleave === 'identity') a.pauseIdentity();
  if (interleave === 'same write') batchNextTwo();
  const request = client.callTool({ name: 'script.preview', arguments: args });
  if (interleave === 'same write') {
    await Promise.all([request, select(b.port)]);
  } else await switchWhilePending(client, request, a, b, fromFile);
  const pending = await request;
  await receipt?.verifyRelease();
  const priorCalls = structuredClone(nonProbes(a));
  expect.soft(nonProbes(b, boundary)).toEqual([]);
  for (const [path, script] of original) expect.soft(await b.read(path)).toEqual(script);
  // The next request explicitly belongs to B, using the same input form. Reuse the
  // filename with different contents so a stale read or blanket refusal cannot pass.
  const fresh = draft(fromFile ? 'only-for-b-file' : 'only-for-b-script');
  if (fromFile) await writeFile(file, JSON.stringify(fresh));
  const freshArgs = fromFile ? { path: file } : { script: fresh };
  const reply = await client.callTool({ name: 'script.preview', arguments: freshArgs });
  expect(await b.read(link(reply))).toEqual(fresh);
  expectSingleDelivery(b, 'previewScript', fresh, privateDraft, boundary);
  expect(nonProbes(a)).toStrictEqual(priorCalls);
  if (pending.isError) {
    expect(replyText(pending)).toMatch(/\S/);
    expect(priorCalls).toEqual([]);
  } else {
    expectSingleDelivery(a, 'previewScript', privateDraft, fresh);
    expect(await a.read(link(pending))).toEqual(privateDraft);
  }
}, 30_000);
