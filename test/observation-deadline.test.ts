import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import { dispatchTool, type McpAdapter } from '../src/mcp/dispatch';
import { createMcpServer } from '../src/mcp/server';
import type { Script, Step } from '../src/types/step';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';
import { independentDom } from './helpers/independent-dom';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const text = '付款回执 417';
const locator = { css: '#receipt' };
const element = { kind: 'exists', locator } as const;
const region = { kind: 'textContains', locator, value: text } as const;
const deadline = /超时|时限|期限|timed?\s*out|deadline/i;
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

// Observe an unanswered request without waiting for Vitest's or the SDK's own timeout.
function observe<T>(request: Promise<T>) {
  const returned = vi.fn();
  void request.then(value => returned(value), error => returned(error));
  return {
    pending() { expect(returned).not.toHaveBeenCalled(); },
    result() {
      expect(returned, '产品时限已过，读取尚未返回').toHaveBeenCalledOnce();
      return request;
    },
  };
}

async function fixture() {
  const dom = independentDom('<p id="receipt">' + text + '</p><button id="post">登记</button>');
  const posted: number[] = [];
  dom.window.document.querySelector('#post').addEventListener('click', () => posted.push(performance.now()));
  const adapter = new PlaywrightCdpAdapter();
  const deps = { adapter, loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(),
    startWorkbench: vi.fn(), stopWorkbench: vi.fn() };
  const server = createMcpServer(deps);
  const client = new Client({ name: 'observation-deadline', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(async () => {
    release();
    try {
      if (vi.isFakeTimers()) await tick(10_001);
    } finally {
      vi.useRealTimers();
      try { await Promise.all([client.close(), server.close(), adapter.disconnect()]); }
      finally { dom.window.close(); vi.restoreAllMocks(); }
    }
  });
  const evaluate = async (source: string) => dom.window.eval(source);
  const read = vi.fn(evaluate);
  prepareTransportConnection(read);
  await adapter.connect({ port: 9222 });
  await server.connect(remote);
  await client.connect(local);
  read.mockClear();
  vi.useFakeTimers({ now: 0, toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  function holdNext(fail = false) {
    read.mockImplementationOnce(async source => {
      const value = await evaluate(source);
      await gate;
      if (fail) throw new Error('receipt transport interrupted');
      return value;
    });
  }
  const call = (name: string, args: Record<string, unknown>) =>
    observe(client.callTool({ name, arguments: args }));
  const run = (...steps: Step[]) => {
    const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: '账务' }, steps };
    return call('actions.execute_steps', { script, includeProgress: true });
  };
  return { deps, read, holdNext, release, posted, run, call, document: dom.window.document as Document };
}

describe.each([
  { label: '整页文字', name: 'page.wait', args: { text }, field: 'durationMs' },
  { label: '元素', name: 'page.waitUntil', args: element, field: 'timeoutMs' },
  { label: '区域正文', name: 'page.waitUntil', args: { assertion: region }, field: 'timeoutMs' },
])('MCP 等待$label', ({ name, args, field }) => {
  it('首次未匹配，期限内读到回执时立即通过', async () => {
    const f = await fixture();
    const receipt = f.document.querySelector('#receipt')!;
    receipt.remove();
    const reply = f.call(name, { ...args, [field]: 1200 });
    await tick(0);
    reply.pending();
    const misses = f.read.mock.calls.length;
    expect(misses).toBeGreaterThan(0);
    f.document.body.append(receipt);
    f.holdNext();
    await tick(1000);
    reply.pending();
    const issued = f.read.mock.calls.length;
    expect(issued).toBeGreaterThan(misses);
    f.release();
    await tick(0);
    const result = await reply.result();
    expect(result.isError, replyText(result)).not.toBe(true);
    expect(JSON.parse(replyText(result))).toMatchObject({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
    await tick(1200);
    expect(f.read).toHaveBeenCalledTimes(issued);
  });

  it.each(['匹配', '拒绝'])('37.5 ms 已过，38 ms 计时回调前返回的%s仍按等待超时报告', async outcome => {
    const f = await fixture();
    f.holdNext(outcome === '拒绝');
    const reply = f.call(name, { ...args, [field]: 37.5 });
    await tick(37.375);
    reply.pending();
    expect(f.read).toHaveBeenCalledOnce();
    await tick(0.25);
    expect(performance.now()).toBe(37.625);
    f.release();
    await tick(0);
    await tick(0.375);
    const error = expectReadFailure(await reply.result());
    expect(error).toMatch(deadline);
    expect(error).not.toContain('receipt transport interrupted');
    expect(f.read).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([37.5, 10_000])('单次读取无响应也按 %d ms 到期，迟到的成功无效', async limit => {
    const f = await fixture();
    f.holdNext();
    const reply = f.call(name, limit === 10_000 ? args : { ...args, [field]: limit });
    await tick(limit - 0.125);
    reply.pending();
    expect(f.read).toHaveBeenCalledOnce();
    await tick(Math.ceil(limit) - limit + 0.125);
    expect(expectReadFailure(await reply.result())).toMatch(deadline);
    expect(vi.getTimerCount()).toBe(0);
    f.release();
    await tick(10_001);
    expect(f.read).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, 500])('单次匹配在 29 ms 后返回，时限 %d ms 不提前结束也不残留计时器', async limit => {
    const f = await fixture();
    f.holdNext();
    const reply = f.call(name, { ...args, [field]: limit });
    await tick(29);
    reply.pending();
    expect(f.read).toHaveBeenCalledOnce();
    f.release();
    await tick(0);
    const result = await reply.result();
    expect(result.isError, replyText(result)).not.toBe(true);
    expect(JSON.parse(replyText(result))).toMatchObject({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
    expect(f.read).toHaveBeenCalledOnce();
  });

  it('零时限只采纳首次未匹配，随后出现的回执不能补成成功', async () => {
    const f = await fixture();
    const receipt = f.document.querySelector('#receipt')!;
    if ('assertion' in args) {
      receipt.textContent = '处理中';
      f.document.body.append(text); // 同样的文字出现在指定区域以外。
    } else receipt.remove();
    f.holdNext();
    const reply = f.call(name, { ...args, [field]: 0 });
    await tick(1);
    reply.pending();
    expect(f.read).toHaveBeenCalledOnce();
    receipt.textContent = text;
    f.document.body.append(receipt);
    f.release();
    await tick(0);
    expect(expectReadFailure(await reply.result())).toMatch(deadline);
    await tick(10_001);
    expect(f.read).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, 500])('时限 %d ms 时读取失败，立即报告故障且不重试', async limit => {
    const f = await fixture();
    f.holdNext(true);
    const reply = f.call(name, { ...args, [field]: limit });
    await tick(29);
    reply.pending();
    f.release();
    await tick(0);
    const error = expectReadFailure(await reply.result());
    expect(error).toMatch(/transport|interrupted|读取|连接|中断|查询|read|disconnect/i);
    expect(error).not.toMatch(deadline);
    expect(vi.getTimerCount()).toBe(0);
    await tick(10_001);
    expect(f.read).toHaveBeenCalledOnce();
  });

  it('首次未匹配后再次读取失联，整个等待共用一个时限', async () => {
    const f = await fixture();
    const receipt = f.document.querySelector('#receipt')!;
    receipt.remove();
    const reply = f.call(name, { ...args, [field]: 800 });
    await tick(0);
    const before = f.read.mock.calls.length;
    expect(before).toBeGreaterThan(0);
    f.document.body.append(receipt);
    f.holdNext(true);
    await tick(799);
    reply.pending();
    const issued = f.read.mock.calls.length;
    expect(issued).toBeGreaterThan(before);
    await tick(1);
    expect(expectReadFailure(await reply.result())).toMatch(deadline);
    f.release();
    await tick(1000);
    expect(f.read).toHaveBeenCalledTimes(issued);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('刚好到期时不再发出会命中的下一轮读取', async () => {
    const f = await fixture();
    const receipt = f.document.querySelector('#receipt')!;
    receipt.remove();
    // Register first so the page changes exactly at the deadline, before any due poll.
    setTimeout(() => f.document.body.append(receipt), 10);
    const reply = f.call(name, { ...args, [field]: 10 });
    await tick(9.875);
    reply.pending();
    const issued = f.read.mock.calls.length;
    expect(issued).toBeGreaterThan(0);
    await tick(0.125);
    expect(receipt.isConnected).toBe(true);
    expect(expectReadFailure(await reply.result())).toMatch(deadline);
    expect(f.read).toHaveBeenCalledTimes(issued);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('挂起读取跨越定时器上限，保留最后的零点五毫秒', async () => {
    const f = await fixture();
    const limit = 2 ** 31 - 1 + 0.5;
    f.holdNext();
    // The SDK client has a shorter independent timeout. Keep the actual tool dispatcher.
    const reply = observe(dispatchTool(name, { ...args, [field]: limit }, f.deps));
    await tick(limit - 0.125);
    reply.pending();
    expect(f.read).toHaveBeenCalledOnce();
    await tick(0.625);
    expect(await reply.result()).toMatchObject({ ok: false, error: expect.stringMatching(deadline) });
    expect(vi.getTimerCount()).toBe(0);
  });
});

const post: Step = { id: 'post', source: 'agent', type: 'eval', params: { code: 'document.getElementById("post").click()' } };
it.each([100, 1000])('断言 waitMs 为 %d ms，整步 100 ms 到期时取消延迟读取且不登记', async waitMs => {
  const f = await fixture();
  const reply = f.run({
    id: 'receipt', source: 'agent', type: 'waitUntil',
    params: { assertion: { ...region, waitMs }, timeoutMs: 100 },
  }, post);
  await tick(99);
  reply.pending();
  expect(f.read).not.toHaveBeenCalled();
  await tick(1);
  const result = JSON.parse(replyText(await reply.result()));
  expect(result).toMatchObject({ ok: false, failedStepId: 'receipt', error: expect.stringMatching(deadline) });
  expect(result.progress).toEqual({ receipt: 'fail' });
  expect(vi.getTimerCount()).toBe(0);
  await tick(1001);
  expect(f.read).not.toHaveBeenCalled();
  expect(f.posted).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

const image = readFileSync(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url));
describe.each([
  { kind: 'visionPrompt' as const, value: '是否显示付款回执？' },
  { kind: 'visible' as const, locator: { role: 'button', name: text } },
])('多次请求完成的 $kind 检查', assertion => {
  it.each([37, 37.625, 39])('首个请求在 %d ms 返回，仅在 37.5 ms 期限内允许继续取证', async at => {
    vi.useFakeTimers({ now: 0, toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout'] });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    onTestFinished(async () => {
      release();
      try { await tick(1000); } finally { vi.useRealTimers(); }
    });
    const screenshot = vi.fn(async () => { await held; return image; });
    const query = vi.fn(async () => { await held; return null; });
    const snapshot = vi.fn(async () => [{ tag: 'button', role: 'button', name: text, text, visible: true }]);
    const judge = vi.fn(async () => ({ passed: true }));
    const click = vi.fn(async () => {});
    const unexpected = () => { throw new Error('Unexpected adapter operation'); };
    const adapter: McpAdapter = {
      async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget() {},
      screenshot, query, snapshot, click,
      eval: unexpected, fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected,
    };
    const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: '账务' }, steps: [
      { id: 'receipt', type: 'waitUntil', source: 'agent', params: { assertion, timeoutMs: 37.5 } },
      { id: 'post', type: 'click', source: 'agent', locator: { css: '#post' } },
    ] };
    const reply = observe(runCli({ adapter, script, ctx: { judge: { judge } } }));
    await tick(at);
    const visual = assertion.kind === 'visionPrompt';
    expect(visual ? screenshot : query).toHaveBeenCalledOnce();
    expect(judge).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    if (at < 37.5) reply.pending();
    release();
    await tick(1);
    const result = await reply.result();
    if (at < 37.5) {
      expect(result).toMatchObject({ ok: true });
      expect(visual ? judge : snapshot).toHaveBeenCalledOnce();
      expect(click.mock.calls).toEqual([[{ css: '#post' }]]);
    } else {
      expect(result).toMatchObject({ ok: false, failedStepId: 'receipt', error: expect.stringMatching(deadline) });
      await tick(1000);
      expect(judge).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
    }
    expect(visual ? screenshot : query).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

const waits: Step[] = [
  { id: 'receipt', source: 'agent', type: 'wait', params: { key: text, durationMs: 300 } },
  { id: 'receipt', source: 'agent', type: 'waitUntil', params: { assertion: region, timeoutMs: 300 } },
];
describe.each(waits)('MCP 整稿 $type', wait => {
  it.each([true, false])('等待结束前不登记，超时后可独立再跑，迟到回答不能登记（及时返回 %s）', async timely => {
    const f = await fixture();
    f.holdNext();
    const reply = f.run(wait, post);
    await tick(299);
    reply.pending();
    expect(f.read).toHaveBeenCalledOnce();
    expect(f.posted).toEqual([]);
    if (timely) f.release();
    await tick(timely ? 0 : 1);
    const result = JSON.parse(replyText(await reply.result()));
    if (timely) {
      expect(result).toMatchObject({ ok: true, progress: { receipt: 'pass', post: 'pass' } });
      expect(f.posted).toEqual([299]);
    } else {
      expect(result).toMatchObject({ ok: false, runId: expect.stringMatching(/\S/), failedStepId: 'receipt', error: expect.stringMatching(deadline) });
      expect(result.progress).toEqual({ receipt: 'fail' });
      expect(f.posted).toEqual([]);
      const fresh = f.run(wait, post);
      await tick(0);
      const next = JSON.parse(replyText(await fresh.result()));
      expect(next).toMatchObject({ ok: true, runId: expect.stringMatching(/\S/), progress: { receipt: 'pass', post: 'pass' } });
      expect(next.runId).not.toBe(result.runId);
      expect(f.posted).toEqual([300]);
      f.release();
    }
    await tick(10_001);
    expect(f.posted).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
