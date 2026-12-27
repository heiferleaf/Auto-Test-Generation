import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { CdpConnectionState } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { Script } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { temporaryReports } from './helpers/temporary-reports';

const limit = vi.hoisted(() => 4096);
vi.mock('../src/session/transfer-limit', () => ({ WORKBENCH_MESSAGE_BYTES: limit }));

const directory = temporaryReports();
const small = readFileSync(new URL('./fixtures/independent-png/blue-2x1-stored.png', import.meta.url));
const large = PNG.sync.write(new PNG({ width: 32, height: 32, fill: true }), { deflateLevel: 0 });
const uri = (image: Buffer) => 'data:image/png;base64,' + image.toString('base64');
const targets = (port: number) => [
  { id: 'page-' + port, title: '订单', type: 'page' },
  { id: 'guest-' + port, title: '详情', type: 'webview' },
];
const draft = (name: string, image?: Buffer): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name },
  steps: [{ id: 'submit', source: 'agent', type: 'click', locator: { css: '#submit' } }],
  ...(image && { shots: { submit: uri(image) } }),
});

async function workbench() {
  let connection: CdpConnectionState = { connected: false };
  const listeners = new Set<(state: CdpConnectionState) => void>();
  const change = (state: CdpConnectionState) => {
    connection = state;
    for (const listener of listeners) listener(connection);
  };
  const writes: unknown[] = [];
  const capture = vi.fn(async (): Promise<Buffer> => small);
  const stop = vi.fn(async () => [{ type: 'click' as const, locator: { css: '#recorded' } }]);
  const unexpected = () => { throw new Error('Unexpected target operation'); };
  const adapter: BridgeAdapter = {
    async connect(options) { change({ connected: true, connectedPort: options?.port ?? 9244 }); },
    async disconnect() { change({ connected: false }); },
    getConnectionState: () => connection,
    onConnectionChanged(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    listTargets: () => connection.connected ? targets(connection.connectedPort!) : [],
    selectTarget() {},
    async click(locator) { writes.push(locator.css); },
    playback: (script, onStep, fromStepId) => runCli({ adapter, script, onStep, fromStepId }),
    captureClickScene: capture, captureRunScene: capture, screenshot: capture,
    locateVisual: async () => ({ x: 1, y: 1, width: 1, height: 1, visible: true, inViewport: true }),
    startRecording() {}, stopRecording: stop,
    fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected, eval: unexpected,
    snapshot: unexpected, query: unexpected, startPick: unexpected, cancelPick: unexpected,
  };
  const headers: unknown[] = [];
  const http = createServer((request, response) => {
    if (request.url !== '/health') return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    response.end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: bridge.getState().sessionId }));
  });
  http.on('upgrade', request => headers.push(request.headers['x-atg-session-view']));
  const bridge = attachKernelBridge(http, 9244, adapter);
  const clients: RpcClient[] = [];
  let session: ReturnType<typeof createLiveSession> | undefined;
  onTestFinished(async () => {
    for (const client of clients) client.close();
    try { await session?.dispose(); }
    finally {
      try { await bridge.close(); }
      finally {
        http.closeAllConnections();
        if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
      }
    }
  });
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const host = '127.0.0.1:' + (http.address() as AddressInfo).port;
  function observer(connectionOnly = false) {
    const frames: string[] = [];
    const pushes: unknown[] = [];
    const rpc = new RpcClient('ws://' + host + '/kernel-ws', {
      createSocket(url) {
        const ws = new WebSocket(url, connectionOnly ? { headers: { 'x-atg-session-view': 'connection' } } : {});
        ws.on('message', raw => frames.push(raw.toString()));
        return ws as unknown as RpcSocket;
      },
      requestTimeoutMs: 3000,
    });
    clients.push(rpc);
    rpc.on('session-state', data => { pushes.push(data); });
    return { rpc, frames, pushes, read: () => rpc.call('session.state') };
  }
  function call(name: string, args: Record<string, unknown> = {}) {
    session ??= createLiveSession(undefined, { workbenchUrl: 'http://' + host + '/' });
    return dispatchTool(name, args, session);
  }
  return { observer, bridge, call, headers, capture, stop, writes };
}

function checkConnectionFields(value: unknown) {
  const fields = Object.keys(value as object);
  const allowed = ['sessionId', 'connected', 'connectedPort', 'targets', 'connectionGeneration', 'revision'];
  expect(fields.filter(field => !allowed.includes(field))).toEqual([]);
  expect(fields).toEqual(expect.arrayContaining(['sessionId', 'connected', 'targets']));
}

it('连接视图的首推、读取及广播只同步连接信息，普通工作台仍能收取每次完整配图', async () => {
  const { observer, bridge } = await workbench();
  const owner = observer();
  await owner.rpc.call('connect', [{ port: 9244 }]);
  const sessionId = bridge.getState().sessionId;
  expect(sessionId).toMatch(/\S/);
  const state = (port: number) => ({ sessionId, connected: true, connectedPort: port, targets: targets(port) });
  const initial = draft('private-first', small);
  bridge.loadScript(initial);
  const ui = observer(), mcp = observer(true);
  // 首次推送必须在这两个新客户端主动查询前发生。
  await vi.waitFor(() => {
    expect(ui.pushes[0]).toMatchObject({ ...state(9244), script: initial });
    expect(mcp.pushes[0]).toMatchObject(state(9244));
  });
  expect(await ui.read()).toMatchObject({ ...state(9244), script: initial });
  const firstRead = await mcp.read();
  expect(firstRead).toMatchObject(state(9244));
  await owner.rpc.call('disconnect');
  await owner.rpc.call('connect', [{ port: 9255 }]);
  const next = draft('private-second', large);
  bridge.loadScript(next);
  expect(await ui.read()).toMatchObject({ ...state(9255), script: next });
  const lastRead = await mcp.read();
  expect(lastRead).toMatchObject(state(9255));
  expect(ui.pushes.at(-1)).toMatchObject({ ...state(9255), script: next });
  expect(ui.frames.map(line => JSON.parse(line)).filter(msg => msg.event === 'load-script').map(msg => msg.data))
    .toStrictEqual([next]);
  expect(mcp.pushes).toContainEqual(expect.objectContaining({ sessionId, connected: false, targets: [] }));
  expect(mcp.pushes.at(-1)).toMatchObject(state(9255));
  for (const value of [firstRead, lastRead, ...mcp.pushes]) checkConnectionFields(value);
  // 同时检查兼容事件，防止只裁剪 session-state 却从 load-script 再传一次。
  expect(mcp.frames.filter(line => /"script"|"shots"|private-first|private-second|iVBORw0KGgo/.test(line)).length).toBe(0);
});

it('MCP 实际握手声明连接视图，带大图的运行仍有单次写入和独立步骤回执', async () => {
  const { bridge, call, headers, capture, writes } = await workbench();
  bridge.loadScript(draft('existing', large));
  const wire = observeWire();
  expect(await call('app.connect', { port: 9244 })).toMatchObject({ ok: true, data: { connected: true, port: 9244 } });
  expect(await call('app.list_targets')).toMatchObject({ ok: true, data: targets(9244) });
  capture.mockResolvedValue(large);
  const result = await call('actions.execute_steps', { script: draft('active'), includeProgress: true });
  const run = bridge.getState().run;
  expect(run?.id).toMatch(/\S/);
  expect(result).toStrictEqual({ ok: true, data: { ok: true, runId: run!.id, progress: { submit: 'pass' } } });
  expect(bridge.getState().script?.shots?.submit).toBe(uri(large));
  expect(writes).toEqual(['#submit']);
  expect.soft(headers).toEqual(['connection']);
  const frames = wire().map(line => JSON.parse(line));
  const reads = new Set(frames.filter(frame => frame.method === 'session.state').map(frame => frame.id));
  for (const frame of frames) {
    if (frame.event === 'session-state') checkConnectionFields(frame.data);
    if (frame.ok && reads.has(frame.id)) checkConnectionFields(frame.result);
  }
  // 运行中也不能由 step-progress 或其它事件绕过连接视图带回图片。
  expect(wire().filter(line => line.includes('iVBORw0KGgo')).length).toBe(0);
});

// 这些场景只连接一个 MCP 客户端，观察两个方向实际调用 send 的内容。
// 收件方报错、断线后自动重连都无法冒充发送前的拒绝。
function observeWire() {
  const send = vi.spyOn(WebSocket.prototype, 'send');
  onTestFinished(() => { send.mockRestore(); });
  return () => send.mock.calls.map(([body]) => String(body));
}

function expectSizeError(reply: Awaited<ReturnType<typeof dispatchTool>>) {
  expect.soft(reply).toMatchObject({ ok: false, error: expect.stringMatching(/过大|超出|超过|超限|上限/) });
  if (!reply.ok) {
    expect.soft(reply.error).toMatch(/本地|工作台|导入|另存|下载/);
    expect.soft(reply.error).toMatch(/打开|查看|导入|另存|下载|保存|导出/);
    expect.soft(reply.error).not.toMatch(/TRANSPORT_CLOSED|iVBORw0KGgo/);
  }
}

it('完整预览请求比消息上限小一个字节时正常发送并返回预览地址', async () => {
  const { call, headers } = await workbench();
  const wire = observeWire();
  const requests = () => wire().filter(line => JSON.parse(line).method === 'previewScript');
  async function preview(script: Script) {
    expect(await call('script.preview', { script })).toMatchObject({
      ok: true, data: { steps: 1, url: expect.stringContaining('?preview=1#') },
    });
  }
  // 以第一条实际报文计入 RPC 字段、配图及中文，随后只补等字节数的 ASCII。
  const sample = draft('订单', small);
  await preview(sample);
  expect(requests()).toHaveLength(1);
  const padding = limit - 1 - Buffer.byteLength(requests()[0]);
  const near = draft(sample.app.name + 'a'.repeat(padding), small);
  await preview(near);
  const sent = requests();
  expect(sent).toHaveLength(2);
  expect(Buffer.byteLength(sent[1])).toBe(limit - 1);
  expect(JSON.parse(sent[1]).args[0]).toStrictEqual(near);
  expect(headers).toHaveLength(1);
});

it('预览按含信封的 UTF-8 字节数拒绝超限消息，原连接仍拥有录制并可预览小稿', async () => {
  const { bridge, call, headers, stop } = await workbench();
  const original = draft('on-screen', small);
  bridge.loadScript(original);
  expect(await call('app.connect', { port: 9244 })).toMatchObject({ ok: true });
  expect(await call('record.start')).toMatchObject({ ok: true });
  const before = structuredClone(bridge.getState());
  expect(before).toMatchObject({ script: original, mode: 'recording' });
  const wire = observeWire();
  const previewed = () => wire().map(line => JSON.parse(line)).filter(frame => frame.method === 'previewScript');
  const wide = draft('订'.repeat(1500), small);
  expect(JSON.stringify(wide).length + 100).toBeLessThan(limit);
  expect(Buffer.byteLength(JSON.stringify(wide))).toBeGreaterThan(limit);
  const near = draft('', small);
  near.app.name = 'a'.repeat(limit - Buffer.byteLength(JSON.stringify(near)) - 8);
  expect(Buffer.byteLength(JSON.stringify(near))).toBe(limit - 8);
  expect(large.length).toBeGreaterThan(limit);
  const path = join(directory, '包含配图的稿件.json');
  for (const script of [draft('large-photo', large), wide, near]) {
    const bytes = JSON.stringify(script);
    await writeFile(path, bytes);
    expectSizeError(await call('script.preview', { path }));
    expect(await readFile(path, 'utf8')).toBe(bytes);
    expect(bridge.getState()).toStrictEqual(before);
    expect(stop).not.toHaveBeenCalled();
  }
  expect.soft(previewed().length).toBe(0);
  expect.soft(wire().filter(line => Buffer.byteLength(line) > limit).map(line => Buffer.byteLength(line))).toEqual([]);
  const fresh = draft('fresh', small);
  await writeFile(path, JSON.stringify(fresh));
  expect(await call('script.preview', { path })).toMatchObject({ ok: true, data: { steps: 1, url: expect.stringContaining('?preview=1#') } });
  expect(previewed().at(-1)?.args[0]).toStrictEqual(fresh);
  expect(bridge.getState()).toStrictEqual(before);
  expect(await call('record.stop')).toEqual({ ok: true, data: { events: [{ type: 'click', locator: { css: '#recorded' } }] } });
  expect(stop).toHaveBeenCalledOnce();
  expect(headers).toHaveLength(1);
});

it('按运行导出大图在发送前明确失败，不丢回执，不创建半份文件，原连接能导出后一次小图', async () => {
  const { bridge, call, headers, writes, capture } = await workbench();
  expect(await call('app.connect', { port: 9244 })).toMatchObject({ ok: true });
  async function run(name: string, image: Buffer) {
    capture.mockResolvedValue(image);
    const reply = await call('actions.execute_steps', { script: draft(name), includeProgress: true });
    const { script, run } = bridge.getState();
    expect(script?.shots?.submit).toBe(uri(image));
    expect(run?.id).toMatch(/\S/);
    expect(reply).toEqual({ ok: true, data: { ok: true, runId: run!.id, progress: { submit: 'pass' } } });
    return run!.id;
  }
  const runId = await run('first', large);
  // 保留原始可序列化回执，避免 structuredClone 改变无原型步骤字典的原型。
  const state = JSON.stringify(bridge.getState());
  expect(JSON.parse(state).run).toMatchObject({ status: 'passed', result: { ok: true }, steps: { submit: 'pass' } });
  const files = await readdir(directory);
  const path = join(directory, '导出.json');
  const wire = observeWire();
  expectSizeError(await call('script.export', { runId, path }));
  expect.soft(wire().filter(line => Buffer.byteLength(line) > limit).map(line => Buffer.byteLength(line))).toEqual([]);
  expect.soft(await readdir(directory)).toEqual(files);
  expect(JSON.stringify(bridge.getState())).toBe(state);
  expect(writes).toEqual(['#submit']);
  expect(await call('app.list_targets')).toMatchObject({ ok: true, data: targets(9244) });
  const next = await run('second', small);
  expect(next).not.toBe(runId);
  expect(await call('script.export', { runId: next, path })).toMatchObject({
    ok: true, data: { path, runId: next, capturedStepIds: ['submit'], missingStepIds: [] },
  });
  expect(JSON.parse(await readFile(path, 'utf8'))).toStrictEqual(draft('second', small));
  expect(writes).toEqual(['#submit', '#submit']);
  expect(headers).toHaveLength(1);
});
