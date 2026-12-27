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
  schema: 'electron-auto-test/step/v2', app: { name: '工单' }, metadata: { shots: '保留这个同名字段' },
  steps: [click('prefix', 'B'), click('submit', 'A')],
};
const illustrated = { ...draft, shots: { submit: 'data:image/png;base64,' + image } };
const json = JSON.stringify(illustrated, null, 2);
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

it('路径混用、缺失文件、空路径、损坏 JSON 和后续步骤非法均不发起回放', async () => {
  const path = await file();
  const frames = observeRequests();
  const conflict = /二选一|只能.{0,6}一种|不能同时|不能混用|互斥|冲突|mutually exclusive|cannot combine/i;
  const empty = /(?:path|路径).{0,15}(?:空|empty|blank)/i;
  const missing = /ENOENT|no such file|文件不存在|找不到.{0,6}文件/i;
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ path, script: illustrated }, conflict], [{ path, script: json }, conflict], [{ path, ...illustrated }, conflict],
    [{ path: '', script: illustrated }, conflict], [{ path: '' }, empty], [{ path: '   ' }, empty],
    [{ path: path + '.missing' }, missing], [{ path: await file('{') }, /JSON/i], [{ path: await file(illegal) }, /press/],
  ];
  for (const [args, reason] of cases) {
    const reply = await request(execute, args);
    expect.soft(reply.isError, replyText(reply)).toBe(true);
    expect.soft(replyText(reply).replaceAll(String(args.path), '')).toMatch(reason);
  }
  for (const name of ['script.import', 'script.preview']) {
    const reply = await request(name, { path: path + '.missing' });
    expect.soft(reply.isError, replyText(reply)).toBe(true);
    expect.soft(replyText(reply)).toMatch(missing);
  }
  expect.soft(frames().filter(frame => /^(playback|previewScript)/.test(frame.method))).toHaveLength(0);
  expect(target.counts()).toEqual({ A: 0, B: 0 });
});

it('原有对象、字符串和扁平稿仍传递配图并从原指定位置执行', async () => {
  const frames = observeRequests();
  for (const [index, source] of [{ script: illustrated }, { script: json }, illustrated].entries()) {
    expect(await call(execute, { ...source, fromStepId: 'submit' })).toStrictEqual({ ok: true });
    expect(target.counts()).toEqual({ A: index + 1, B: 0 });
  }
  expect(frames().filter(frame => frame.method === 'playback').map(frame => frame.args[0]))
    .toStrictEqual([illustrated, illustrated, illustrated]);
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
