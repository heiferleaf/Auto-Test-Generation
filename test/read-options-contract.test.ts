import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { ContextFixture, contextSourceRoot } from './helpers/independent-default-operation-context';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

type Args = Record<string, unknown>;
const tool = 'page.read_options';
const locator = { testId: 'route' };
const request = { targetId: 'B', locator };
const row = { label: 'Guest route', value: '', group: null, selected: true, disabled: false };
const page = { disabled: false, options: [row], nextOffset: null };
const empty = { ...page, options: [] };
const invalid: Args[] = [
  {}, { locator }, { targetId: 'B' }, { ...request, target: 'A' }, { ...request, limit: 10 },
  ...[null, 2, '', ' \t'].map(targetId => ({ targetId, locator })),
  ...[null, [], {}, 'route', { css: ' ' }, { testId: 1 }, { textExact: true }, { ...locator, textExact: 'no' },
    { ...locator, css: false }, { ...locator, extra: 'ignored' }].map(locator => ({ ...request, locator })),
  ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '0', null, false, []].map(offset => ({ ...request, offset })),
];

// Both protocol boundaries must reject the same corrupt pages. With offset 7 and one row, only 8 or null can follow.
const scoped = { ...request, offset: 7 };
const more = { ...page, nextOffset: 8 };
const oversized = { ...row, selected: false, group: '📦', value: 'x', label: '🚋'.repeat(1999) };
const malformed: unknown[] = [
  null, {}, { ...page, disabled: 0 }, { ...page, options: {} }, { ...page, extra: true },
  ...[undefined, -1, 7, 9, 8.5, '8'].map(nextOffset => ({ ...page, nextOffset })),
  { ...empty, nextOffset: 8 }, { ...page, options: [null] },
  { ...page, disabled: true },
  { ...page, options: [row, { ...row, label: 'Second route', value: 'road' }] },
  ...[{ selected: 1 }, { disabled: 'false' }, { group: false }, { group: undefined }, { label: null },
    { value: 0 }, { extra: 'ignored' }].map(patch => ({ ...page, options: [{ ...row, ...patch }] })),
  { ...page, options: Array(51).fill({ ...row, selected: false }) },
  { ...page, options: [oversized, { ...oversized, label: '🚋'.repeat(1998) }] },
];

function workbench(getSessionId: () => string) {
  return createServer((req, res) => {
    if (req.url !== '/health') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: getSessionId() }));
  });
}

async function call(client: Client, name: string, args: Args = {}) {
  const reply = await client.callTool({ name, arguments: args });
  const text = replyText(reply);
  expect(reply.isError, text).not.toBe(true);
  const result = JSON.parse(text);
  if (name === tool && reply.structuredContent !== undefined) expect(reply.structuredContent).toEqual(result);
  return result;
}

async function refuse(client: Client, args: Args) {
  const reply = await client.callTool({ name: tool, arguments: args });
  const message = expectReadFailure(reply, ['Guest route', 'Host route']);
  expect(JSON.stringify(reply)).not.toMatch(/"options\\?"\s*:\s*\[/);
  return message;
}

async function start(server: Server, client: Client) {
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: contextSourceRoot, args: ['--import', 'tsx', 'src/mcp/main.ts'],
  }));
  expect(await call(client, 'workbench.start', { port })).toMatchObject({ reused: true });
  expect(await call(client, 'app.connect')).toMatchObject({ connected: true, port: 39441 });
  expect((await call(client, 'app.list_targets')).map((t: { id: string }) => t.id).sort()).toEqual(['A', 'B']);
  return port;
}

async function close(server: Server) {
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
}

describe('page.read_options through stdio and the workbench WS bridge', () => {
  const fixture = new ContextFixture();
  const client = new Client({ name: 'select-discovery', version: '1' });
  const server = workbench(() => bridge.getState().sessionId);
  const events: string[] = [];
  let bridge: ReturnType<typeof attachKernelBridge>;
  let rpc: RpcClient;
  const read = (args: Args) => call(client, tool, args);
  const direct = (args: Args) => rpc.call('readOptions', [args]);
  const rows = Array.from({ length: 51 }, (_, n) => ({
    ...row, label: 'Line ' + n, value: String(n), selected: n === 50, disabled: n === 1,
  }));
  const large = { ...row, group: '🚦', value: 'xy', label: '🚂'.repeat(3997) };

  beforeAll(async () => {
    await fixture.start();
    for (const [name, dom] of [['Host', fixture.a], ['Guest', fixture.b]] as const) {
      const doc = dom.window.document as Document;
      doc.querySelector<HTMLElement>('#manage')!.dataset.testid = name + '-manage';
      doc.body.insertAdjacentHTML('beforeend', `<style>select{position:fixed;left:10px;width:160px;height:32px}</style>
        <select data-testid="route" style="top:90px"><option label="${name} route" value="">internal</option></select>`);
      for (const type of ['focusin', 'focusout', 'click', 'input', 'change']) {
        doc.addEventListener(type, () => events.push(name + ' ' + type), true);
      }
    }
    fixture.a.window.document.body.insertAdjacentHTML('beforeend', `
      <select id="lines" style="top:130px"><optgroup hidden label="Closed"><option>Cancelled</option></optgroup>
        ${rows.map((r, n) => `<option value="${r.value}" ${r.selected ? 'selected' : ''} ${r.disabled ? 'disabled' : ''}>${r.label}</option>
          ${n === 48 ? '<option hidden>Removed</option>' : ''}`).join('')}</select>
      <select id="long" style="top:170px"><optgroup label="${large.group}">
        <option value="xy">${large.label}</option></optgroup><option value="">Z</option></select>
      <select id="over" style="top:210px"><optgroup label="${large.group}">
        <option value="xyz">${large.label}</option></optgroup></select>`);
    bridge = attachKernelBridge(server, 39441, fixture.adapter);
    const port = await start(server, client);
    rpc = new RpcClient(`ws://127.0.0.1:${port}/kernel-ws`, { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
  }, 45_000);

  afterEach(() => {
    expect(fixture.counts()).toEqual({ A: 0, B: 0 });
    expect(events).toEqual([]);
  });
  afterAll(async () => {
    try { rpc?.close(); await client.close(); }
    finally {
      try { await bridge?.close(); await close(server); }
      finally {
        try { await fixture.stop(); }
        finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
      }
    }
  }, 20_000);

  it('publishes exactly one tool requiring the target and locator, with optional integer offset', async () => {
    const tools = (await client.listTools()).tools.filter(t => t.name === tool);
    expect(tools).toHaveLength(1);
    expect(tools[0].description).toMatch(/\S/);
    expect(tools[0].inputSchema.required?.slice().sort()).toEqual(['locator', 'targetId']);
    expect(tools[0].inputSchema.properties).toMatchObject({
      targetId: { type: 'string' }, locator: { type: 'object' }, offset: { type: 'integer' },
    });
  });

  it('reads the named guest without even temporarily selecting it, including failure and recovery', async () => {
    const cursor = async (args: Args = {}) => {
      const nodes = await call(client, 'page.snapshot', args);
      expect(nodes.filter((n: { testId?: string }) => n.testId?.endsWith('-manage')).map((n: { testId: string }) => n.testId))
        .toEqual(['Host-manage']);
    };
    await cursor({ targetId: 'A' });
    const select = vi.spyOn(fixture.adapter, 'selectTarget');
    try {
      expect(await read(request)).toEqual(page);
      expect(await direct(request)).toEqual(page);
      for (const args of [{ ...request, targetId: 'expired' }, { ...request, locator: { ...locator, css: '#manage' } }]) {
        await refuse(client, args);
        await expect(direct(args)).rejects.toThrow();
      }
      const failed = vi.spyOn(fixture.b.window, 'eval').mockImplementation(() => { throw new Error('Guest unavailable'); });
      try { await refuse(client, request); expect(failed).toHaveBeenCalled(); }
      finally { failed.mockRestore(); }
      const option = fixture.b.window.document.querySelector('option');
      option.label = 'Replacement';
      try { expect(await read(request)).toEqual({ ...page, options: [{ ...row, label: 'Replacement' }] }); }
      finally { option.label = row.label; }
      expect(select).not.toHaveBeenCalled();
    } finally { select.mockRestore(); }
    await cursor();
  });

  it('pages by visible index, including exactly 50 remaining and offsets at or beyond the end', async () => {
    const lines = { targetId: 'A', locator: { css: '#lines' } };
    expect(await read(lines)).toEqual({ ...page, options: rows.slice(0, 50), nextOffset: 50 });
    for (const offset of [1, 50, 51, Number.MAX_SAFE_INTEGER]) {
      expect(await read({ ...lines, offset })).toEqual({ ...page, options: rows.slice(offset) });
    }
  });

  it('returns complete rows at 4000 Unicode code points and rejects a single row of 4001', async () => {
    const long = { targetId: 'A', locator: { css: '#long' }, offset: 0 };
    expect(await read(long)).toEqual({ ...page, options: [large], nextOffset: 1 });
    expect(await read({ ...long, offset: 1 })).toEqual({ ...page, options: [{ ...row, label: 'Z', selected: false }] });
    expect(await refuse(client, { ...long, locator: { css: '#over' } })).toMatch(/4000|长|超|限制|limit|long/i);
  });

  it('refuses malformed WS requests before the adapter and malformed adapter replies before the WS client', async () => {
    expect(await direct(request)).toEqual(page);
    const adapter = fixture.adapter as unknown as { readOptions(args: Args): Promise<unknown> };
    const probe = vi.spyOn(adapter, 'readOptions').mockResolvedValue(more);
    try {
      for (const args of invalid) await expect(direct(args), JSON.stringify(args)).rejects.toThrow();
      expect(probe).not.toHaveBeenCalled();
      expect(await direct(scoped)).toEqual(more);
      for (const [index, result] of malformed.entries()) {
        probe.mockResolvedValueOnce(result);
        await expect(direct(scoped), 'corrupt adapter reply ' + index).rejects.toThrow();
      }
      expect(probe).toHaveBeenCalledTimes(malformed.length + 1);
    } finally { probe.mockRestore(); }
  });
});

it('validates MCP separately from the workbench and never substitutes a cursor read or empty page on errors', async () => {
  const server = workbench(() => state.sessionId);
  const client = new Client({ name: 'select-boundary', version: '1' });
  const sockets = new WebSocketServer({ server, path: '/kernel-ws' });
  const targets = ['A', 'B'].map(id => ({ id, title: id, type: 'page' }));
  const state = { sessionId: 'routes', revision: 1, connected: true, connectedPort: 39441, mode: 'idle', targets };
  const reads: unknown[] = [], unexpected: string[] = [];
  let response: Args = { ok: true, result: more };
  sockets.on('connection', socket => socket.on('message', data => {
    const { id, method, args } = JSON.parse(data.toString());
    let result: unknown;
    switch (method) {
      case 'connect': break;
      case 'session.state': result = state; break;
      case 'listTargets':
      case 'refreshTargets': result = targets; break;
      case 'readOptions':
        reads.push(args);
        socket.send(JSON.stringify({ id, ...response }));
        return;
      default:
        unexpected.push(method);
        socket.send(JSON.stringify({ id, ok: false, error: 'Unexpected operation ' + method }));
        return;
    }
    socket.send(JSON.stringify({ id, ok: true, result }));
  }));
  try {
    await start(server, client);
    expect(await call(client, tool, scoped)).toEqual(more);
    for (const args of invalid) await refuse(client, args);
    expect(reads).toEqual([[scoped]]);
    for (const result of malformed) {
      response = { ok: true, result };
      await refuse(client, scoped);
    }
    response = { ok: false, error: 'Unknown method readOptions' };
    expect(await refuse(client, scoped)).toMatch(/readOptions|工作台|升级|支持|unknown method|unsupported/i);
    response = { ok: true, result: empty };
    expect(await call(client, tool, scoped)).toEqual(empty);
    expect(reads).toEqual(Array(malformed.length + 3).fill([scoped]));
    expect(unexpected).toEqual([]);
  } finally {
    try { await client.close(); }
    finally {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>(resolve => sockets.close(() => resolve()));
      await close(server);
    }
  }
}, 30_000);
