import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { Locator, SerializedNode, TargetInfo } from '../src/cdp/contracts';
import { createMcpServer } from '../src/mcp/server';
import { createLiveSession } from '../src/mcp/session';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const name = 'page.snapshot';
const targets: TargetInfo[] = [
  { id: 'host', type: 'page', title: 'Overview', isMain: true },
  { id: 'guest', type: 'webview', title: 'Dispatch' },
];
const locator = { testId: 'dispatch' };
const request = { targetId: 'guest', locator };
const outside = 'Private sidebar 891';
const host = [{ testId: 'host-only', name: 'Host control 715' }];
const inside: SerializedNode[] = [
  { tag: 'button', role: 'button', name: 'Send', text: 'Send 529', testId: 'send', enabled: false,
    visible: true, rect: { x: 61, y: 21, width: 70, height: 19 } },
  { tag: 'input', role: 'textbox', name: 'Address', testId: 'address', enabled: true, visible: false },
];
const full = [{ testId: 'other', name: outside }, ...inside];
const unsupported = /不支持|未支持|未实现|缺少.{0,12}能力|请.{0,8}(?:升级|更新)|未知方法|unsupported|not supported|not implemented|unknown method|does not support|upgrade required/i;
type Args = Record<string, unknown>;

// A failed read can leak a partial row without any of the fixture's labels.
// Keep the MCP text envelope separate from a node's own "text" property.
function expectRegionFailure(reply: Awaited<ReturnType<Client['callTool']>>) {
  const message = expectReadFailure(reply, [outside, host[0].name, 'Send 529', 'Address']);
  const { content, ...rest } = reply;
  const blocks = (content as Args[]).map(({ type, text, ...extra }) => {
    expect(type).toBe('text');
    return [text, extra];
  });
  // Include structuredContent, metadata and JSON embedded in diagnostic strings.
  const payload = JSON.stringify([blocks, rest]).replace(/\\+"/g, '"').replace(/\\[nrt]/g, ' ');
  expect(payload).not.toMatch(/[{,]\s*"(?:tag|role|name|testId|text|visible|enabled|rect|x|y|width|height)"\s*:/);
  return message;
}

it('distinguishes a plain refusal from a runtime error or a partial snapshot in the error envelope', () => {
  const message = { type: 'text' as const, text: 'Unknown method snapshotRegion' };
  const failure = { isError: true, content: [message] };
  expect(expectRegionFailure(failure)).toMatch(unsupported);
  expect('TypeError: adapter.snapshotRegion is not a function').not.toMatch(unsupported);
  for (const node of [{ testId: 'send' }, { enabled: false }, { text: 'Send' }, { x: 61, y: 21 }]) {
    const result = { nodes: [node] };
    expect(() => expectRegionFailure({ ...failure, structuredContent: result })).toThrow();
    const extra = { type: 'text' as const, text: JSON.stringify(result) };
    expect(() => expectRegionFailure({ ...failure, content: [message, extra] })).toThrow();
  }
});

async function open(deps: Parameters<typeof createMcpServer>[0]) {
  const server = createMcpServer(deps);
  const client = new Client({ name: 'region-contract', version: '1' });
  onTestFinished(async () => {
    try { await client.close(); } finally { await server.close(); }
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  const snapshot = (args: Args) => client.callTool({ name, arguments: args });
  async function read(args: Args, expected: SerializedNode[]) {
    const reply = await snapshot(args);
    const text = replyText(reply);
    expect(reply.isError, text).not.toBe(true);
    expect(JSON.parse(text)).toEqual(expected);
    if (reply.structuredContent !== undefined) expect(reply.structuredContent).toEqual(expected);
    if ('locator' in args) {
      expect(reply.content).toHaveLength(1);
      expect(JSON.stringify(reply)).not.toContain(outside);
    }
  }
  async function refuse(args: Args) {
    const reply = await snapshot(args);
    return expectRegionFailure(reply);
  }
  return { client, read, refuse };
}

function workbench(sessionId: () => string) {
  return createServer((req, res) => {
    if (req.url !== '/health') return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: sessionId() }));
  });
}

async function shared(http: Server) {
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const workbenchUrl = 'http://127.0.0.1:' + (http.address() as AddressInfo).port;
  const session = createLiveSession(undefined, { workbenchUrl });
  onTestFinished(() => session.dispose());
  const api = await open(session);
  const connected = await api.client.callTool({ name: 'app.connect', arguments: {} });
  expect(connected.isError, replyText(connected)).not.toBe(true);
  return api;
}

async function close(http: Server) {
  http.closeAllConnections();
  if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
}

// An unrestricted read actually succeeds. Checking the response alone would
// miss both a discarded full snapshot and a temporary change of selection.
async function fixture(mode: 'direct' | 'shared' = 'direct', supported = true) {
  const other: string[] = [];
  let current = 'host';
  const selectTarget = (id: string) => { other.push('select ' + id); current = id; };
  const snapshot = async () => { other.push('snapshot ' + current); return current === 'host' ? host : full; };
  const unexpected = (): never => { other.push('unexpected operation'); throw new Error('Unexpected operation'); };
  const region = vi.fn(async (id: string, clue: Locator): Promise<SerializedNode[]> => {
    if (!targets.some(target => target.id === id)) throw new Error('Unknown target ' + id);
    if (id === 'host') return structuredClone(host);
    if (clue.css === '[') throw new Error('Invalid CSS selector');
    if (clue.testId === 'host-only') throw new Error('No matching region in guest');
    return structuredClone(inside);
  });
  const adapter = {
    async connect() {}, async disconnect() {}, listTargets: () => targets, refreshTargets: async () => targets,
    selectTarget, snapshot, async snapshotTarget(id: string) { selectTarget(id); return snapshot(); },
    ...(supported ? { snapshotRegion: region } : {}),
    click: unexpected, fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected,
    eval: unexpected, query: unexpected, pageText: unexpected, readText: unexpected, screenshot: unexpected,
    startRecording: unexpected, stopRecording: unexpected, startPick: unexpected, cancelPick: unexpected,
    playback: unexpected, locateVisual: unexpected, captureRunScene: unexpected, captureClickScene: unexpected,
  };
  if (mode === 'direct') {
    return { region, other, ...await open({ adapter, loadScript: unexpected, launchTarget: unexpected,
      stopTarget: unexpected, startWorkbench: unexpected, stopWorkbench: unexpected }) };
  }
  const http = workbench(() => bridge.getState().sessionId);
  const bridge = attachKernelBridge(http, 39441, adapter);
  onTestFinished(async () => {
    try { await bridge.close(); } finally { await close(http); }
  });
  return { region, other, ...await shared(http) };
}

it('advertises the optional region and its target in tools/list', async () => {
  const { client } = await fixture();
  const tools = (await client.listTools()).tools.filter(tool => tool.name === name);
  expect(tools).toHaveLength(1);
  const { inputSchema, description } = tools[0];
  expect(inputSchema.required ?? []).toEqual([]);
  expect(inputSchema.properties).toMatchObject({ targetId: expect.any(Object), locator: { type: 'object' } });
  expect(description).toMatch(/locator/i);
  expect(description).toMatch(/targetId/i);
});

it.each([
  { locator }, { target: 'guest', locator }, { ...request, target: 'host' }, { ...request, extra: 1 },
  { targetId: 'guest', locater: locator },
  ...[null, '', ' \t\n', 42, false, ['guest'], {}].map(targetId => ({ targetId, locator })),
  ...[null, [], {}, 'dispatch', false, 0, { textExact: true }, { css: '  ' }, { testId: '' }, { text: 7 },
    { role: ['button'] }, { name: null }, { xpath: false }, { selector: '#dispatch' },
    { ...locator, textExact: 'true' }, { ...locator, css: ' ' }, { ...locator, extra: 1 },
  ].map(locator => ({ targetId: 'guest', locator })),
])('rejects malformed scope %j before any observation', async args => {
  const { refuse, region, other } = await fixture();
  await refuse(args);
  expect(region).not.toHaveBeenCalled();
  expect(other).toEqual([]);
});

describe.each(['direct', 'shared'] as const)('%s adapter through MCP', mode => {
  it('keeps current-page reads and legacy target aliases when no locator is supplied', async () => {
    const { read, region } = await fixture(mode);
    await read({}, host);
    await read({ targetId: 'guest' }, full);
    await read({ targetId: null }, full);
    await read({ targetId: null, target: 'host' }, host);
    await read({ targetId: 'guest', target: 'host' }, full);
    await read({}, full);
    expect(region).not.toHaveBeenCalled();
  });

  it('passes every clue to the requested target, preserves rows, and distinguishes empty from failure', async () => {
    const { read, refuse, region, other } = await fixture(mode);
    const clues = { ...locator, role: 'region', name: 'Dispatch', css: '#dispatch', xpath: '//*[@id="dispatch"]',
      text: 'Dispatch', textExact: false };
    await read({ ...request, locator: clues }, inside);
    region.mockResolvedValueOnce([]);
    await read(request, []);
    const wrong = { testId: 'host-only' };
    await refuse({ ...request, locator: wrong });
    await read({ targetId: 'host', locator: wrong }, host);
    await read(request, inside);
    expect(region.mock.calls).toEqual([
      ['guest', clues], ['guest', locator], ['guest', wrong], ['host', wrong], ['guest', locator],
    ]);
    expect(other).toEqual([]);
    await read({}, host);
  });

  it.each([
    { ...request, targetId: 'expired' },
    { ...request, locator: { css: '[' } },
  ])('never substitutes a full page or another renderer for %j', async args => {
    const { refuse, region, other } = await fixture(mode);
    await refuse(args);
    for (const call of region.mock.calls) expect(call).toEqual([args.targetId, args.locator]);
    expect(other).toEqual([]);
  });

  it('keeps unrestricted calls working when the adapter lacks regional reads', async () => {
    const { read, refuse, other } = await fixture(mode, false);
    await read({}, host);
    other.length = 0;
    expect(await refuse(request)).toMatch(unsupported);
    expect(other).toEqual([]);
    await read({ targetId: null }, host);
    await read({ targetId: 'guest' }, full);
    await read({}, full);
  });
});

it('refuses a region without reading through an old workbench that ignores extra snapshot arguments', async () => {
  const state = { sessionId: 'legacy', connected: true, connectedPort: 39441, mode: 'idle', revision: 1, targets };
  const http = workbench(() => state.sessionId);
  const sockets = new WebSocketServer({ server: http, path: '/kernel-ws' });
  onTestFinished(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>(resolve => sockets.close(() => resolve()));
    await close(http);
  });
  const operations: string[] = [];
  sockets.on('connection', socket => socket.on('message', raw => {
    const { id, method } = JSON.parse(raw.toString());
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
    if (method === 'session.state') return reply(state);
    if (method === 'refreshTargets' || method === 'listTargets') return reply(targets);
    // A client may discover the missing capability before requesting the region.
    if (method !== 'snapshotRegion' && !/capabilit(?:y|ies)$/i.test(method)) operations.push(method);
    if (method === 'connect' || method === 'selectTarget') return reply(undefined);
    if (method === 'snapshot' || method === 'snapshotTarget') return reply(full);
    socket.send(JSON.stringify({ id, ok: false, error: 'Unknown method ' + method }));
  }));
  const { read, refuse } = await shared(http);
  await read({ targetId: 'guest' }, full);
  operations.length = 0;
  expect(await refuse(request)).toMatch(unsupported);
  expect(operations).toEqual([]);
  await read({ targetId: 'guest' }, full);
});
