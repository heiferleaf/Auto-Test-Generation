import { once, type EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { ContextFixture } from './helpers/independent-default-operation-context';
import { replyText } from './helpers/read-text-failure';

const client = new Client({ name: 'script-file-replay', version: '1' });
const target = new ContextFixture();
const execute = 'actions.execute_steps';
const image = readFileSync(new URL('./fixtures/independent-png/blue-2x1-stored.png', import.meta.url)).toString('base64');
const click = (id: string, target: string) => ({ id, type: 'click', source: 'agent', target, locator: { css: '#manage' } });
const draft = {
  schema: 'electron-auto-test/step/v2', app: { name: '工单' },
  metadata: { shots: '保留这个同名字段', path: '归档位置', json: '格式', script: '说明', steps: ['业务记录'] },
  steps: [click('prefix', 'B'), click('submit', 'A')],
};
const illustrated = { ...draft, shots: { submit: 'data:image/png;base64,' + image } };
const json = JSON.stringify(illustrated, null, 2);
const sourceA = { ...draft, steps: [click('only-A', 'A')] };
const sourceB = { ...draft, steps: [click('only-B', 'B')] };
const conflict = /二选一|只能.{0,6}一种|不能同时|不能混用|互斥|冲突|mutually exclusive|cannot combine/i;
const illegal = JSON.stringify({ ...illustrated, steps: [...draft.steps, { ...click('bad', 'B'), type: 'press' }] });
const request = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
async function call(name: string, args: Record<string, unknown>) {
  const reply = await request(name, args);
  expect(reply.isError, replyText(reply)).not.toBe(true);
  return JSON.parse(replyText(reply));
}
async function file(contents = json) {
  const dir = await mkdtemp(join(tmpdir(), 'script-replay-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, '工单 回放.json');
  await writeFile(path, contents);
  return path;
}

let bridge: ReturnType<typeof attachKernelBridge>;
const server = createServer((req, res) => {
  if (req.url !== '/health') return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: bridge.getState().sessionId }));
});
beforeAll(async () => {
  await target.start();
  bridge = attachKernelBridge(server, 39441, target.adapter);
  await once(server.listen(0, '127.0.0.1'), 'listening');
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'] }));
  expect(await call('workbench.start', { port: (server.address() as AddressInfo).port })).toMatchObject({ reused: true });
  expect(await call('app.connect', {})).toMatchObject({ connected: true, port: 39441 });
}, 30_000);
beforeEach(() => {
  for (const page of [target.a, target.b]) {
    page.window.actionCount = 0;
    page.window.document.getElementById('status').textContent = 'idle';
  }
});
afterAll(async () => {
  try { await client.close(); }
  finally {
    try { await bridge?.close(); }
    finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      try { await target.stop(); }
      finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
    }
  }
});

// Inspect the incoming wire payload, before the kernel can replace historical pictures with new ones.
function observeRequests() {
  const events = vi.spyOn(WebSocket.prototype as EventEmitter, 'emit');
  onTestFinished(() => { events.mockRestore(); });
  return () => events.mock.calls.flatMap(([event, data]) => event === 'message' ? [JSON.parse(String(data))] : []);
}

function observeWrites() {
  const writes: string[] = [];
  for (const [id, page] of [['A', target.a], ['B', target.b]] as const) {
    const document = page.window.document;
    for (const event of ['mousedown', 'click', 'input']) {
      const record = () => { writes.push(id + ':' + event); };
      document.addEventListener(event, record, true);
      onTestFinished(() => document.removeEventListener(event, record, true));
    }
  }
  return writes;
}

async function observeDraftAndActions() {
  // The stdio round trip gives us an independent, illustrated reference even when this test runs alone.
  expect(await call('script.open', { script: illustrated })).toMatchObject({ opened: true });
  expect(bridge.getState().script).toStrictEqual(illustrated);
  const frames = observeRequests();
  const writes = observeWrites();
  return () => {
    expect.soft(frames().filter(frame => /^(playback|loadScript|previewScript)/.test(frame.method))).toHaveLength(0);
    expect.soft(bridge.getState().script).toStrictEqual(illustrated);
    expect.soft(writes).toEqual([]);
    expect.soft(target.counts()).toEqual({ A: 0, B: 0 });
  };
}

it('公开可选的读图开关和路径执行入口', async () => {
  const { tools } = await client.listTools();
  const schema = (name: string) => tools.find(tool => tool.name === name)!.inputSchema;
  expect.soft(schema('script.import').properties?.includeShots).toMatchObject({ type: 'boolean' });
  expect(schema('script.import').required ?? []).not.toContain('includeShots');
  expect.soft(schema(execute).properties?.path).toMatchObject({ type: 'string' });
  expect(schema(execute).required ?? []).not.toContain('script');
  expect(schema(execute).required ?? []).not.toContain('path');
});

it.each(['path', 'json'])('从 %s 读稿默认含图，精简响应只省略根 shots，仍校验整稿', async source => {
  const path = await file();
  const args = source === 'path' ? { path } : { json };
  expect(await call('script.import', args)).toStrictEqual(illustrated);
  expect(await call('script.import', { ...args, includeShots: true })).toStrictEqual(illustrated);
  const reply = await request('script.import', { ...args, includeShots: false });
  expect(reply.isError, replyText(reply)).not.toBe(true);
  expect.soft(JSON.parse(replyText(reply))).toStrictEqual(draft);
  expect.soft(JSON.stringify(reply)).not.toContain(image);
  expect(await readFile(path, 'utf8')).toBe(json);
  const invalid = source === 'path' ? { path: await file(illegal) } : { json: illegal };
  for (const options of [{}, { includeShots: false }]) {
    const refusal = await request('script.import', { ...invalid, ...options });
    expect(refusal.isError).toBe(true);
    expect(replyText(refusal)).toContain('press');
  }
});

it('按路径从指定步骤只执行一次，回执和工作台请求均无历史图片，再执行读取文件的新版本', async () => {
  const path = await file();
  const frames = observeRequests();
  const result = await call(execute, { path, fromStepId: 'submit', includeTrace: true });
  expect(result).toStrictEqual({
    ok: true, runId: expect.stringMatching(/\S/), progress: { submit: 'pass' },
    trace: { counts: { submit: 1 }, omitted: 0, events: [{ stepId: 'submit', status: 'pass' }] },
  });
  expect(target.counts()).toEqual({ A: 1, B: 0 });
  expect(target.a.window.document.getElementById('status').textContent).toBe('completed:A:1');
  expect(frames().filter(frame => frame.method === 'playbackTrace').map(frame => frame.args[0])).toStrictEqual([draft]);
  expect(JSON.stringify(frames())).not.toContain(image);
  expect(await readFile(path, 'utf8')).toBe(json);

  const revised = JSON.stringify({ ...illustrated, steps: [click('submit', 'B')] });
  await writeFile(path, revised);
  expect(await call(execute, { path, includeProgress: true })).toStrictEqual({
    ok: true, runId: expect.stringMatching(/\S/), progress: { submit: 'pass' },
  });
  expect(target.counts()).toEqual({ A: 1, B: 1 });
  expect(target.b.window.document.getElementById('status').textContent).toBe('completed:B:1');
  expect(JSON.stringify(frames())).not.toContain(image);
  expect(await readFile(path, 'utf8')).toBe(revised);
});

it('从文件内嵌套步骤开始，保留组内后续步骤和组外动作的顺序与次数', async () => {
  const nested = { ...draft, steps: [{
    id: 'process', type: 'wait', source: 'agent', control: { kind: 'sequence' },
    children: [...draft.steps, {
      id: 'review', type: 'wait', source: 'agent', control: { kind: 'sequence' },
      children: [click('check', 'B')],
    }],
  }, click('archive', 'A')] };
  const complete = { ...nested, shots: { ...illustrated.shots, check: illustrated.shots.submit } };
  const contents = JSON.stringify(complete);
  const path = await file(contents);
  const frames = observeRequests();
  const writes = observeWrites();
  expect(await call('script.import', { path })).toStrictEqual(complete);
  expect(await call('script.import', { path, includeShots: false })).toStrictEqual(nested);
  expect(writes).toEqual([]);
  expect(await call(execute, { path, fromStepId: 'submit', includeTrace: true })).toStrictEqual({
    ok: true, runId: expect.stringMatching(/\S/),
    // Sequence groups without postconditions have no completion event of their own.
    progress: { submit: 'pass', check: 'pass', archive: 'pass' },
    trace: { counts: { submit: 1, check: 1, archive: 1 }, omitted: 0,
      events: ['submit', 'check', 'archive'].map(stepId => ({ stepId, status: 'pass' })) },
  });
  expect(writes).toEqual(['A:mousedown', 'A:click', 'B:mousedown', 'B:click', 'A:mousedown', 'A:click']);
  expect(target.counts()).toEqual({ A: 2, B: 1 });
  expect(target.a.window.document.getElementById('status').textContent).toBe('completed:A:2');
  expect(target.b.window.document.getElementById('status').textContent).toBe('completed:B:1');
  expect(frames().filter(frame => /^playback/.test(frame.method)).map(frame => frame.args[0])).toStrictEqual([nested]);
  expect(JSON.stringify(frames())).not.toContain(image);
  expect(await readFile(path, 'utf8')).toBe(contents);
});

it('导入混传来源时先拒绝冲突，不因空值、损坏或缺文件而选用另一稿', async () => {
  const json = JSON.stringify(sourceA);
  const path = await file(JSON.stringify(sourceB));
  expect(await call('script.import', { json })).toStrictEqual(sourceA);
  expect(await call('script.import', { path })).toStrictEqual(sourceB);
  const unchanged = await observeDraftAndActions();
  for (const args of [
    { json, path }, { json, path, includeShots: false },
    { json: '', path }, { json: '{', path }, { json, path: '' }, { json: '', path: '' },
    { json, path: await file('{') }, { json, path: path + '.missing' },
    { json, script: sourceB }, { path, script: sourceA }, { json, ...sourceB },
  ]) {
    const reply = await request('script.import', args);
    expect.soft(reply.isError, replyText(reply)).toBe(true);
    expect.soft(replyText(reply)).toMatch(conflict);
    expect.soft(JSON.stringify(reply)).not.toMatch(/only-A|only-B/);
    unchanged();
  }
});

it.each([execute, 'script.open'])('%s 不得从显式稿、扁平步骤、原文和路径中择一载入或运行', async name => {
  const path = await file(JSON.stringify(sourceB));
  const unchanged = await observeDraftAndActions();
  for (const args of [
    { script: sourceA, ...sourceB }, { script: JSON.stringify(sourceA), ...sourceB },
    { script: sourceA, steps: sourceB.steps }, { script: '', ...sourceB }, { script: sourceA, steps: [] },
    { script: null, ...sourceB }, { script: sourceA, json: JSON.stringify(sourceB) }, { script: sourceA, path },
  ]) {
    const reply = await request(name, args);
    expect.soft(reply.isError, replyText(reply)).toBe(true);
    expect.soft(replyText(reply)).toMatch(conflict);
    expect.soft(JSON.stringify(reply)).not.toMatch(/only-A|only-B/);
    unchanged();
  }
});

it('混合显式稿与扁平稿不能生成预览、导出正文或另存文件', async () => {
  const path = await file(JSON.stringify(sourceB));
  const output = path + '.new';
  const mixed = { script: sourceA, ...sourceB };
  expect(await call('script.preview', { script: sourceA })).toMatchObject({ url: expect.any(String), steps: 1 });
  expect(JSON.parse((await call('script.export', { script: sourceA })).json)).toStrictEqual(sourceA);
  expect(await call('script.export', { script: sourceA, path: path + '.valid' })).toEqual({ path: path + '.valid' });
  expect(JSON.parse(await readFile(path + '.valid', 'utf8'))).toStrictEqual(sourceA);
  const unchanged = await observeDraftAndActions();
  for (const [name, args] of [
    ['script.preview', mixed], ['script.preview', { script: sourceA, path }],
    ['script.export', mixed], ['script.export', { ...mixed, path: output }],
  ] as const) {
    const reply = await request(name, args);
    expect.soft(reply.isError, name + ' ' + replyText(reply)).toBe(true);
    expect.soft(JSON.stringify(reply)).not.toMatch(/only-A|only-B|\?preview=1/);
    unchanged();
  }
  await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('路径混用、缺失文件、空路径、损坏 JSON 和后续步骤非法均不发起回放', async () => {
  const path = await file();
  const broken = await file('{');
  const unchanged = await observeDraftAndActions();
  const empty = /(?:path|路径).{0,15}(?:空|empty|blank)/i;
  const missing = /ENOENT|no such file|文件不存在|找不到.{0,6}文件/i;
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ path, script: illustrated }, conflict], [{ path, script: json }, conflict], [{ path, ...illustrated }, conflict],
    [{ path, json: JSON.stringify(sourceA) }, conflict], [{ path, steps: sourceB.steps }, conflict],
    [{ path: broken, script: sourceA }, conflict],
    [{ path: '', script: illustrated }, conflict], [{ path: '' }, empty], [{ path: '   ' }, empty],
    [{ path: path + '.missing' }, missing], [{ path: broken }, /JSON/i], [{ path: await file(illegal) }, /press/],
  ];
  for (const [args, reason] of cases) {
    const reply = await request(execute, args);
    expect.soft(reply.isError, replyText(reply)).toBe(true);
    expect.soft(replyText(reply).replaceAll(String(args.path), '')).toMatch(reason);
    if (reason === conflict) expect.soft(JSON.stringify(reply)).not.toMatch(/only-A|only-B|data:image\/png/);
    unchanged();
  }
  for (const name of ['script.import', 'script.preview']) {
    const reply = await request(name, { path: path + '.missing' });
    expect.soft(reply.isError, replyText(reply)).toBe(true);
    expect.soft(replyText(reply)).toMatch(missing);
    unchanged();
  }
  expect(await readFile(path, 'utf8')).toBe(json);
  expect(await readFile(broken, 'utf8')).toBe('{');
});

it('原有对象、字符串和扁平稿仍传递配图并从原指定位置执行', async () => {
  const frames = observeRequests();
  for (const [index, source] of [{ script: illustrated }, { script: json }, illustrated].entries()) {
    expect(await call('script.open', source)).toMatchObject({ opened: true });
    expect(bridge.getState().script).toStrictEqual(illustrated);
    expect(await call(execute, { ...source, fromStepId: 'submit' })).toStrictEqual({ ok: true });
    expect(target.counts()).toEqual({ A: index + 1, B: 0 });
  }
  expect(frames().filter(frame => frame.method === 'playback').map(frame => frame.args[0]))
    .toStrictEqual([illustrated, illustrated, illustrated]);
  expect(frames().filter(frame => frame.method === 'loadScript').map(frame => frame.args[0]))
    .toStrictEqual([illustrated, illustrated, illustrated]);
});

it('两份稿单独执行时进度和轨迹选项不算额外来源', async () => {
  const writes = observeWrites();
  expect(await call(execute, { script: sourceA, includeProgress: true })).toStrictEqual({
    ok: true, runId: expect.stringMatching(/\S/), progress: { 'only-A': 'pass' },
  });
  expect(target.counts()).toEqual({ A: 1, B: 0 });
  for (const [index, source] of [{ script: JSON.stringify(sourceB) }, sourceB].entries()) {
    expect(await call(execute, { ...source, includeTrace: true, fromStepId: null })).toStrictEqual({
      ok: true, runId: expect.stringMatching(/\S/), progress: { 'only-B': 'pass' },
      trace: { counts: { 'only-B': 1 }, omitted: 0, events: [{ stepId: 'only-B', status: 'pass' }] },
    });
    expect(target.counts()).toEqual({ A: 1, B: index + 1 });
  }
  expect(writes).toEqual(['A:mousedown', 'A:click', 'B:mousedown', 'B:click', 'B:mousedown', 'B:click']);
});

it('填写内容中的非法 UTF-8 在导入、预览和执行前被拒绝，合法 U+FFFD 能原样读回并填写', async () => {
  const value = '前\uFFFD后';
  const script = { ...draft, steps: [click('first', 'A'), {
    id: 'memo', type: 'fill', source: 'agent', target: 'A', locator: { css: '#memo' }, params: { value },
  }] };
  const valid = JSON.stringify(script);
  const [before, after] = valid.split('\uFFFD');
  const broken = Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)]);
  expect(broken.toString('utf8')).toBe(valid);
  const path = await file(valid);
  await writeFile(path, broken);
  const frames = observeRequests();
  const field = target.a.window.document.createElement('textarea') as HTMLTextAreaElement;
  field.id = 'memo';
  field.style.cssText = 'position:fixed;top:96px;left:10px;width:160px;height:32px';
  field.value = '原文';
  target.a.window.document.body.append(field);
  const fill = vi.spyOn(target.adapter, 'fill').mockImplementation(async (locator, text) => {
    expect(locator.css).toBe('#memo');
    field.value = text;
  });
  onTestFinished(() => { fill.mockRestore(); field.remove(); });
  for (const [name, args] of [
    ['script.import', { path }], ['script.import', { path, includeShots: false }],
    ['script.preview', { path }], [execute, { path }],
  ] as const) {
    const reply = await request(name, args);
    const message = replyText(reply);
    expect.soft(reply.isError, name + ' ' + message).toBe(true);
    expect.soft(message).toMatch(/UTF-?8/i);
    expect.soft(message).toMatch(/无效|非法|不是|不合法|解码失败|invalid|not valid|decode/i);
  }
  expect.soft(frames().filter(frame => /^(playback|previewScript)/.test(frame.method))).toHaveLength(0);
  expect.soft(target.counts()).toEqual({ A: 0, B: 0 });
  expect.soft(fill).not.toHaveBeenCalled();
  expect.soft(field.value).toBe('原文');
  expect(await readFile(path)).toEqual(broken);

  const start = frames().length;
  const baseline = target.counts().A;
  const priorFills = fill.mock.calls.length;
  await writeFile(path, valid);
  expect(await call('script.import', { path })).toStrictEqual(script);
  expect(await call('script.import', { path, includeShots: false })).toStrictEqual(script);
  expect(await call('script.preview', { path })).toMatchObject({ url: expect.any(String), steps: 2 });
  expect(frames().slice(start).filter(frame => frame.method === 'previewScript').map(frame => frame.args[0]))
    .toStrictEqual([script]);
  expect(await call(execute, { path })).toStrictEqual({ ok: true });
  expect(target.counts()).toEqual({ A: baseline + 1, B: 0 });
  expect(fill.mock.calls.slice(priorFills).map(([, actual]) => actual)).toEqual([value]);
  expect(field.value).toBe(value);
});
