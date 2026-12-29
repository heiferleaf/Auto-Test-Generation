import { once, type EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { ContextFixture } from './helpers/independent-default-operation-context';
import { replyText } from './helpers/read-text-failure';

const client = new Client({ name: 'offline-delivery', version: '1' });
const entry = ['--import', 'tsx', 'src/mcp/main.ts'];
const click = (id: string, target = 'A') => ({ id, type: 'click', source: 'agent', target, locator: { css: '#manage' } });
const draft = (...steps: object[]) => ({
  schema: 'electron-auto-test/step/v2', app: { name: '工单 private-draft-285' }, steps,
});
const params = { value: 'private-memo-127' };
const locator = { css: '#private-field-859' };
const fill = { id: 'memo', type: 'fill', source: 'agent', params, locator };
const misplaced = { id: 'memo', type: 'fill', source: 'agent', params: { ...params, locator } };
// Neither the else arm nor the body of a zero-count loop would dispatch during playback.
function nested(last: object) {
  return draft(click('first'), {
    id: 'route', type: 'assert', source: 'agent', control: { kind: 'if', condition: { kind: 'expr', value: 'true' } },
    children: [click('approve'), {
      id: 'queue', type: 'repeat', source: 'agent', control: { kind: 'while', loopCount: 0 },
      children: [click('begin'), last],
    }],
  });
}
const bad = nested(misplaced);
const fixed = nested(fill);
const lastPath = 'steps[1].children[1].children[1]';
const save = (args: Record<string, unknown>, session = client) =>
  session.callTool({ name: 'script.export', arguments: args });
type Reply = Awaited<ReturnType<typeof save>>;
function success(reply: Reply) {
  expect(reply.isError, replyText(reply)).not.toBe(true);
  return JSON.parse(replyText(reply));
}
function rejected(reply: Reply) {
  expect(reply.isError, replyText(reply)).toBe(true);
  expect(JSON.stringify(reply)).not.toMatch(/private-(draft-285|memo-127|field-859|other-436)/);
  return replyText(reply);
}
function expectJson(reply: Reply, expected: object) {
  const body = success(reply);
  expect(body).toStrictEqual({ json: expect.any(String) });
  expect(JSON.parse(body.json)).toStrictEqual(expected);
}
async function destination() {
  const dir = await mkdtemp(join(tmpdir(), 'delivery-readiness-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, '交付 01.json') };
}

beforeAll(async () => {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: entry }));
}, 30_000);
afterAll(() => client.close());

it('工具清单公开可选的布尔开关', async () => {
  const definition = (await client.listTools()).tools.find(tool => tool.name === 'script.export');
  expect(definition?.inputSchema.properties?.requireRunnable).toMatchObject({ type: 'boolean' });
  expect(definition?.inputSchema.required ?? []).not.toContain('requireRunnable');
});

it.each(['object', 'string'])('离线 %s 稿在返回 JSON 和保存前检查未走分支与循环体，修复后沿用原路径', async form => {
  const { dir, path } = await destination();
  const request = (script: object) => ({ script: form === 'string' ? JSON.stringify(script) : script, requireRunnable: true });
  for (const args of [{ ...request(bad), path }, request(bad)]) {
    const reply = await save(args);
    expect.soft(await readdir(dir)).toEqual([]);
    const message = rejected(reply);
    expect(message).toContain(lastPath);
    expect(message).toContain('params.locator');
    expect(message).toMatch(/同级|同层|并列|步骤(?:的)?(?:顶层|根)|same level|sibling|alongside|step[- ]level/i);
  }
  expectJson(await save(request(fixed)), fixed);
  expect(success(await save({ ...request(fixed), path }))).toStrictEqual({ path });
  const bytes = await readFile(path, 'utf8');
  expect(JSON.parse(bytes)).toStrictEqual(fixed);
  expect(success(await client.callTool({ name: 'script.import', arguments: { path } }))).toStrictEqual(fixed);
  rejected(await save({ ...request(draft(click('replace'))), path }));
  expect(await readFile(path, 'utf8')).toBe(bytes);
  expect(await readdir(dir)).toEqual(['交付 01.json']);
});

it.each([
  { name: '缺填写值', step: { id: 'memo', type: 'fill', source: 'manual', locator }, field: /value|输入值/i },
  { name: '等待缺定位', step: { id: 'receipt', type: 'waitUntil', source: 'manual',
    params: { assertion: { kind: 'visible' } } }, field: /locator|定位/i },
  { name: '循环条件缺定位', step: { id: 'again', type: 'repeat', source: 'agent',
    control: { kind: 'while', loopCount: 2, condition: { kind: 'exists' } }, children: [click('next')] },
    field: /condition|locator|条件|定位/i },
  { name: '点击定位为空', step: { ...click('finish'), locator: {} }, field: /locator|定位/i },
])('$name 时保留普通草稿，交付前指出错误步骤及缺失字段', async ({ step, field }) => {
  const { dir, path } = await destination();
  const script = nested(step);
  expectJson(await save({ script }), script);
  expectJson(await save({ script: JSON.stringify(script), requireRunnable: false }), script);
  const refusal = await save({ script, requireRunnable: true, path });
  expect.soft(await readdir(dir)).toEqual([]);
  const message = rejected(refusal);
  expect(message).toContain(lastPath);
  expect(message).toMatch(field);
  expect(success(await save({ script, path, requireRunnable: false }))).toStrictEqual({ path });
  expect(JSON.parse(await readFile(path, 'utf8'))).toStrictEqual(script);
});

it('未启用检查时可交接未完成稿，旧顶层稿的同名元数据按原样保存', async () => {
  const { path } = await destination();
  for (const requireRunnable of [true, '保留这段文字']) {
    const legacy = { ...bad, requireRunnable };
    expectJson(await save(legacy), legacy);
    expectJson(await save({ script: legacy }), legacy);
  }
  expect(success(await save({ script: JSON.stringify(bad), path }))).toStrictEqual({ path });
  expect(success(await client.callTool({ name: 'script.import', arguments: { path } }))).toStrictEqual(bad);
});

it('显式清空合法，只按显式稿外部的开关决定是否检查', async () => {
  const clear = draft({ ...fill, params: { value: '' } });
  expectJson(await save({ script: clear, requireRunnable: true }), clear);
  for (const requireRunnable of [true, false, '保留这段文字']) {
    const legacy = { ...bad, requireRunnable };
    expectJson(await save({ script: legacy, requireRunnable: false }), legacy);
    expect(rejected(await save({ script: legacy, requireRunnable: true }))).toContain(lastPath);
  }
});

it('步骤定位为空时也能指出误放在参数内的定位，不能把它当作有效定位运行', async () => {
  const script = draft(click('first'), { ...misplaced, locator: {} });
  const message = rejected(await save({ script, requireRunnable: true }));
  expect(message).toContain('steps[1]');
  expect(message).toContain('params.locator');
  expect(message).toMatch(/同级|同层|并列|步骤(?:的)?(?:顶层|根)|same level|sibling|alongside|step[- ]level/i);
});

it.each([null, 0, 1, 'false', 'true'])('显式稿拒绝非布尔开关 %j，即使正文完整也不能写文件', async requireRunnable => {
  const { dir, path } = await destination();
  const reply = await save({ script: fixed, path, requireRunnable });
  expect.soft(await readdir(dir)).toEqual([]);
  expect(rejected(reply)).toMatch(/requireRunnable/i);
});

it('开关不能允许显式稿混入其它正文，不能退回顶层稿', async () => {
  const { dir, path } = await destination();
  const other = draft(click('private-other-436'));
  for (const args of [
    { script: fixed, ...other }, { script: '', ...other }, { script: fixed, steps: [] },
    { script: JSON.stringify(fixed), schema: other.schema }, { script: fixed, json: JSON.stringify(other) },
  ]) {
    const reply = await save({ ...args, requireRunnable: true, path });
    expect.soft(await readdir(dir)).toEqual([]);
    expect(rejected(reply)).toMatch(/唯一来源|选一项|二选一|只能.{0,6}一种|不能同时|不能混用|互斥|冲突|mutually exclusive|cannot combine/i);
  }
});

it('检查只看字段，不连接工作台、启动程序或读取附件，即使读取失败可被忽略也要发现', async () => {
  const { dir, path } = await destination();
  const audit = join(dir, 'attempts');
  const attachment = 'missing-proof-745.txt';
  // Watch the real stdio child after initialization. A swallowed connection or file error
  // must still be observable, and a regression must never launch a real window.
  const preload = `
    import fs from 'node:fs';
    import cp from 'node:child_process';
    import { Socket } from 'node:net';
    import { syncBuiltinESMExports } from 'node:module';
    const audit = ${JSON.stringify(audit)};
    const armed = fs.existsSync.bind(fs, audit);
    function watch(api, method, matches = () => true) {
      const original = api[method];
      if (!original) return;
      api[method] = function (...args) {
        if (armed() && matches(args[0])) {
          fs.appendFileSync(audit, method + '\\n');
          throw new Error('offline export attempted ' + method);
        }
        return original.apply(this, args);
      };
    }
    watch(Socket.prototype, 'connect');
    watch(cp.ChildProcess.prototype, 'spawn');
    for (const method of ['spawnSync', 'execSync', 'execFileSync']) watch(cp, method);
    for (const method of ['open', 'access', 'stat', 'lstat', 'readFile', 'realpath', 'createReadStream', 'exists']) {
      const attachment = path => String(path).endsWith(${JSON.stringify(attachment)});
      watch(fs.promises, method, attachment);
      watch(fs, method, attachment);
      watch(fs, method + 'Sync', attachment);
    }
    syncBuiltinESMExports();
  `;
  const guarded = new Client({ name: 'delivery-effects', version: '1' });
  const module = 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64');
  try {
    await guarded.connect(new StdioClientTransport({
      command: process.execPath, args: ['--import', module, ...entry], env: { ATG_TEST_FILE_ROOT: dir },
    }));
    await writeFile(audit, '');
    const attach = { id: 'proof', type: 'selectFile', source: 'agent', locator: { css: '#unavailable' },
      params: { files: [attachment] } };
    const script = draft(click('submit'), attach);
    const invalid = await save({ script: draft(...script.steps, misplaced), path, requireRunnable: true }, guarded);
    expect.soft(await readdir(dir)).toEqual(['attempts']);
    expect(rejected(invalid)).toContain('steps[2]');
    expectJson(await save({ script, requireRunnable: true }, guarded), script);
    expect(success(await save({ script, path, requireRunnable: true }, guarded))).toStrictEqual({ path });
    expect(JSON.parse(await readFile(path, 'utf8'))).toStrictEqual(script);
  } finally {
    await guarded.close();
    expect(await readFile(audit, 'utf8')).toBe('');
  }
}, 30_000);

type DeliveryState = { script?: { steps: object; shots?: object }; run?: { steps: object } };

function watchDeliveryState(initial: DeliveryState) {
  // structuredClone normalizes null-prototype dictionaries. Compare two detached copies
  // for values, and independently retain the original owners and prototypes.
  const snapshot = ({ script, run }: DeliveryState) => structuredClone({ script, run });
  const parts = ({ script, run }: DeliveryState) => [script, script?.steps, script?.shots, run, run?.steps];
  const before = snapshot(initial);
  const owners = parts(initial);
  const prototypes = owners.map(item => item && Object.getPrototypeOf(item));
  return (current: DeliveryState) => {
    expect(snapshot(current)).toStrictEqual(before);
    parts(current).forEach((item, index) => {
      expect(item).toBe(owners[index]);
      if (item) expect(Object.getPrototypeOf(item)).toBe(prototypes[index]);
    });
  };
}

it('状态比较能识别原地修改、原型改变和同值替换', () => {
  const shots = Object.assign(Object.create(null), { live: 'before' });
  const progress = Object.assign(Object.create(null), { live: 'pass' });
  const state = { script: { steps: [click('live')], shots }, run: { steps: progress } };
  const unchanged = watchDeliveryState(state);
  unchanged(state);
  shots.live = 'changed';
  expect(() => unchanged(state)).toThrow();
  shots.live = 'before';
  progress.live = 'fail';
  expect(() => unchanged(state)).toThrow();
  progress.live = 'pass';
  Object.setPrototypeOf(shots, Object.prototype);
  expect(() => unchanged(state)).toThrow();
  Object.setPrototypeOf(shots, null);
  unchanged(state);
  state.run.steps = Object.assign(Object.create(null), progress);
  expect(() => unchanged(state)).toThrow();
});

it('已连接时检查不派发动作、不改变草稿和回执，开关不能用于真实有效的 runId', async () => {
  const { dir, path } = await destination();
  const online = new Client({ name: 'delivery-current-run', version: '1' });
  const target = new ContextFixture();
  const server = createServer((request, response) => {
    if (request.url !== '/health') return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' })
      .end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: bridge!.getState().sessionId }));
  });
  let bridge: ReturnType<typeof attachKernelBridge> | undefined;
  const call = async (name: string, args: Record<string, unknown>) =>
    success(await online.callTool({ name, arguments: args }));
  try {
    await target.start();
    bridge = attachKernelBridge(server, 39441, target.adapter);
    await once(server.listen(0, '127.0.0.1'), 'listening');
    await online.connect(new StdioClientTransport({ command: process.execPath, args: entry }));
    expect(await call('workbench.start', { port: (server.address() as AddressInfo).port })).toMatchObject({ reused: true });
    expect(await call('app.connect', {})).toMatchObject({ connected: true, port: 39441 });
    const original = draft(click('live', 'B'));
    const { runId, ok } = await call('actions.execute_steps', { script: original, includeProgress: true });
    expect(ok).toBe(true);
    expect(runId).toMatch(/\S/);
    expect(target.counts()).toEqual({ A: 0, B: 1 });
    const baseline = await destination();
    expect(success(await save({ runId, path: baseline.path }, online))).toMatchObject({ path: baseline.path, runId });
    expect(JSON.parse(await readFile(baseline.path, 'utf8')).steps).toStrictEqual(original.steps);
    const before = bridge.getState();
    expect(before.run?.id).toBe(runId);
    const unchanged = watchDeliveryState(before);
    const events = vi.spyOn(WebSocket.prototype as EventEmitter, 'emit');
    const candidate = draft(click('other'));
    expectJson(await save({ script: candidate, requireRunnable: true }, online), candidate);
    expect(rejected(await save({ script: bad, path, requireRunnable: true }, online))).toContain(lastPath);
    for (const requireRunnable of [true, false]) {
      for (const source of [{ runId }, { script: candidate, runId }]) {
        const reply = await save({ ...source, path, requireRunnable }, online);
        expect.soft(await readdir(dir)).toEqual([]);
        expect(rejected(reply)).toMatch(/requireRunnable|runId|运行标识/i);
      }
    }
    expect(events.mock.calls.filter(([event]) => event === 'message')).toHaveLength(0);
    events.mockRestore();
    unchanged(bridge.getState());
    expect(target.counts()).toEqual({ A: 0, B: 1 });
    expect(success(await save({ runId, path }, online))).toMatchObject({ path, runId });
    expect(JSON.parse(await readFile(path, 'utf8')).steps).toStrictEqual(original.steps);
    expect(target.counts()).toEqual({ A: 0, B: 1 });
  } finally {
    try { await online.close(); }
    finally {
      try { await bridge?.close(); }
      finally {
        server.closeAllConnections();
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
        try { await target.stop(); }
        finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
      }
    }
  }
}, 30_000);
