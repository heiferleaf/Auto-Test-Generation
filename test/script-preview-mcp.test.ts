import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { basename, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { replyText } from './helpers/read-text-failure';
import { temporaryReports } from './helpers/temporary-reports';

const directory = temporaryReports();
const client = new Client({ name: 'offline-script-preview', version: '1' });
const tool = 'script.preview';
let owned = false;
let port: number;
let observer: RpcClient;

async function call(name: string, args: Record<string, unknown> = {}) {
  const reply = await client.callTool({ name, arguments: args });
  const text = replyText(reply);
  expect(reply.isError, text).not.toBe(true);
  return JSON.parse(text);
}

async function reserveAndRelease(requested: number) {
  const server = createServer();
  await once(server.listen(requested, '127.0.0.1'), 'listening');
  const bound = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return bound;
}

beforeAll(async () => {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'],
  }));
  port = await reserveAndRelease(0);
  const started = await call('workbench.start', { port });
  owned = started.reused === false;
  expect(owned).toBe(true);
  expect(Number(new URL(started.url).port)).toBe(port);
  // Only this independent observer uses WS. No app, CDP port or execution is needed.
  observer = new RpcClient('ws://127.0.0.1:' + port + '/kernel-ws', {
    createSocket: url => new WebSocket(url) as unknown as RpcSocket,
  });
}, 45_000);

afterAll(async () => {
  try {
    observer?.close();
    if (owned) {
      expect(await call('workbench.stop')).toMatchObject({ stopped: true });
      await vi.waitFor(async () => expect(await reserveAndRelease(port)).toBe(port), { timeout: 3000 });
    }
  } finally { await client.close(); }
}, 30_000);

// Reuse all step IDs across drafts, varying both the business target and saved image.
function draft(number: number) {
  const image = new PNG({ width: 1, height: 1 });
  image.data.set([number, 0, 255 - number, 255]);
  return {
    schema: 'electron-auto-test/step/v2', app: { name: '私有工单-' + number },
    steps: [{
      id: 'ticket-group', type: 'wait', source: 'agent',
      control: { kind: 'sequence', name: '提交工单-' + number },
      children: [
        { id: 'submit-ticket', type: 'click', source: 'agent', locator: { testId: 'private-target-' + number } },
        { id: 'verify-ticket', type: 'waitUntil', source: 'agent', params: {
          assertion: { kind: 'textContains', locator: { testId: 'receipt' }, value: '已提交-' + number },
        } },
      ],
    }],
    shots: { 'submit-ticket': 'data:image/png;base64,' + PNG.sync.write(image).toString('base64') },
  };
}

async function openOnline() {
  const script = draft(1);
  expect(await call('script.open', { script })).toMatchObject({ opened: true });
  const state = await observer.call('session.state');
  expect(state).toMatchObject({ connected: false, mode: 'idle', script });
  return async () => expect(await observer.call('session.state')).toStrictEqual(state);
}

async function preview(script: ReturnType<typeof draft>, path?: string) {
  const reply = await call(tool, path ? { path } : { script });
  expect(reply).toStrictEqual({ url: expect.any(String), steps: script.steps.length });
  const page = new URL(reply.url);
  expect(page.protocol).toBe('http:');
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(page.hostname);
  expect(Number(page.port)).toBe(port);
  expect(page.username + page.password).toBe('');
  expect(page.search).toBe('?preview=1');
  const id = page.hash.slice(1);
  expect(id).toMatch(/^[a-zA-Z0-9_-]+$/);
  const address = decodeURIComponent(page.href);
  if (path) expect(address).not.toContain(basename(path));
  for (const marker of ['机密文件', 'private-file', '私有工单', 'private-target', 'submit-ticket', 'iVBORw0KGgo']) {
    expect(address).not.toContain(marker);
  }
  return { page, data: new URL('/preview/' + id, page), script };
}

type Preview = Awaited<ReturnType<typeof preview>>;

function get(url: URL) {
  return fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
}

async function readSnapshot({ data, script }: Preview) {
  const response = await get(data);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toMatch(/\bno-store\b/i);
  expect(await response.json()).toStrictEqual(script);
}

it('opens and refreshes the returned preview URL without replacing the live draft', async () => {
  const unchanged = await openOnline();
  expect((await client.listTools()).tools.map(entry => entry.name)).toContain(tool);
  const link = await preview(draft(2));
  await unchanged();
  for (let visit = 0; visit < 2; visit++) {
    const page = await get(link.page);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toMatch(/text\/html/i);
    expect(await page.text()).toMatch(/<script\b/i);
    await readSnapshot(link);
    await unchanged();
  }
}, 30_000);

it('keeps distinct snapshots even when a file is changed or registered again', async () => {
  const unchanged = await openOnline();
  const path = join(directory, '机密文件 private-file.json');
  const before = draft(3);
  const after = draft(4);
  after.steps.push({ ...after.steps[0], id: 'second-group',
    children: after.steps[0].children.map(step => ({ ...step, id: 'second-' + step.id })) });
  await writeFile(path, JSON.stringify(before));
  const first = await preview(before, path);
  expect(await readFile(path, 'utf8')).toBe(JSON.stringify(before));
  await writeFile(path, JSON.stringify(after));
  await readSnapshot(first);
  const second = await preview(after, path);
  const third = await preview(after, path);
  expect(new Set([first.page.hash, second.page.hash, third.page.hash]).size).toBe(3);
  for (const link of [third, first, second]) await readSnapshot(link);
  expect(await call('script.import', { path })).toStrictEqual(after);
  await unchanged();
}, 30_000);

it('rejects missing, ambiguous or invalid inputs and expires only the oldest of five registrations', async () => {
  const unchanged = await openOnline();
  const recent: Preview[] = [];
  for (const n of [5, 6, 7, 8]) recent.push(await preview(draft(n)));
  const script = draft(9);
  const path = join(directory, 'valid.json');
  const invalid = join(directory, 'invalid.json');
  const report = join(directory, 'report.json');
  await writeFile(path, JSON.stringify(script));
  await writeFile(invalid, '{');
  await writeFile(report, JSON.stringify({ script, result: '未执行' }));
  for (const args of [
    {}, { path, script }, { path: '' }, { path: join(directory, 'missing.json') },
    { path: invalid }, { path: report }, { script: { ...script, steps: 'broken' } }, { script: null },
  ]) {
    const rejected = await client.callTool({ name: tool, arguments: args });
    expect(rejected.isError, replyText(rejected)).toBe(true);
    expect(JSON.stringify(rejected)).not.toContain('?preview=1');
  }
  // Reading the oldest last must not extend its lifetime. Rejections consume no slots.
  for (const link of [...recent].reverse()) await readSnapshot(link);
  const newest = await preview(script);
  expect(new Set([...recent, newest].map(link => link.page.hash)).size).toBe(5);
  const expired = await get(recent[0].data);
  expect([404, 410]).toContain(expired.status);
  expect(expired.headers.get('cache-control')).toMatch(/\bno-store\b/i);
  expect(await expired.text()).not.toContain('私有工单');
  for (const link of [...recent.slice(1), newest]) await readSnapshot(link);
  await unchanged();
}, 30_000);
