import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { Script, Step } from '../src/types/step';
import { bounded, ContextFixture, contextSourceRoot, sourceModule } from './helpers/independent-default-operation-context';

const { attachKernelBridge } = await import(/* @vite-ignore */ sourceModule('src/ui/bridge-server.ts')) as typeof import('../src/ui/bridge-server');
const { createMcpServer } = await import(/* @vite-ignore */ sourceModule('src/mcp/server.ts')) as typeof import('../src/mcp/server');
const toolName = 'actions.execute_steps';
const script = (...steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: 'Receipt desk' }, steps });
const click = (id: string, target = 'A'): Step => ({ id, type: 'click', source: 'agent', target, locator: { css: '#manage' } });
const loop = (id: string, count: number, child: Step): Step => ({
  id, type: 'repeat', source: 'agent', control: { kind: 'while', loopCount: count }, children: [child],
});

type ToolReply = Awaited<ReturnType<Client['callTool']>>;
type Receipt = { ok: boolean; runId: string; progress: Record<string, string>; failedStepId?: string; error?: string };

function replyText(reply: ToolReply): string {
  const [content] = reply.content as Array<{ type: string; text?: string }>;
  if (content?.type !== 'text' || typeof content.text !== 'string') throw new Error('Missing MCP text result');
  return content.text;
}

async function call<T = unknown>(client: Client, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const reply = await client.callTool({ name, arguments: args });
  const text = replyText(reply);
  if (reply.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text) as T;
}

const replay = (client: Client, draft: Script, options: Record<string, unknown> = {}) =>
  call<Receipt>(client, toolName, { script: draft, ...options });

// Pause a completed playback's acknowledgement at the real WS send boundary. Other requests
// and all published events continue normally, so a second caller can genuinely replace the latest run.
function holdNextPlaybackReply() {
  type HeldReply = { release(): void; drop(): void; replyAsOldWorkbench(): void };
  let resolve!: (reply: HeldReply) => void;
  const held = new Promise<HeldReply>(r => { resolve = r; });
  const send = WebSocket.prototype.send;
  const intercept = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, ...args: Parameters<typeof send>) {
    const data = args[0];
    if (typeof data === 'string') {
      const frame = JSON.parse(data);
      if (frame.ok === true && typeof frame.result?.ok === 'boolean') {
        intercept.mockRestore();
        resolve({
          release: () => send.apply(this, args),
          drop: () => this.terminate(),
          replyAsOldWorkbench: () => {
            const { ok, failedStepId, error } = frame.result;
            this.send(JSON.stringify({ ...frame, result: { ok, failedStepId, error } }));
          },
        });
        return;
      }
    }
    return send.apply(this, args);
  });
  return { held: bounded(held, 'completed playback acknowledgement'), restore: () => intercept.mockRestore() };
}

describe('actions.execute_steps progress receipts over the public stdio session', () => {
  const target = new ContextFixture();
  const first = new Client({ name: 'receipt-one', version: '1' });
  const second = new Client({ name: 'receipt-two', version: '1' });
  let server: Server;
  let bridge: ReturnType<typeof attachKernelBridge>;

  beforeAll(async () => {
    await target.start();
    server = createServer((req, res) => {
      if (req.url !== '/health') { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: bridge.getState().sessionId }));
    });
    bridge = attachKernelBridge(server, 39441, target.adapter);
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    for (const client of [first, second]) {
      await client.connect(new StdioClientTransport({ command: process.execPath, cwd: contextSourceRoot, args: ['--import', 'tsx', 'src/mcp/main.ts'], stderr: 'pipe' }));
      expect(await call(client, 'workbench.start', { port })).toMatchObject({ reused: true });
      expect(await call(client, 'app.connect')).toMatchObject({ connected: true, port: 39441 });
    }
  }, 45_000);

  beforeEach(() => {
    for (const surface of [target.a, target.b]) {
      surface.window.actionCount = 0;
      surface.window.document.getElementById('status').textContent = 'idle';
    }
  });

  afterAll(async () => {
    try {
      await Promise.all([first.close(), second.close()]);
    } finally {
      try {
        await bridge?.close();
        if (server?.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      } finally {
        await target.stop();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    }
  }, 20_000);

  it('advertises an optional boolean in tools/list', async () => {
    const { tools } = await first.listTools();
    const definition = tools.find(tool => tool.name === toolName);
    expect(definition?.inputSchema.properties?.includeProgress).toMatchObject({ type: 'boolean' });
    expect(definition?.inputSchema.required ?? []).not.toContain('includeProgress');
  });

  it('tools/list explains how to recheck one group without running later groups', async () => {
    const definition = (await first.listTools()).tools.find(tool => tool.name === toolName)!;
    const options = definition.inputSchema.properties as Record<string, { description?: string }>;
    // 否定“继续执行”或“只传一组”也会命中关键词，须核对给调用方的完整指引。
    expect(options.fromStepId?.description).toBe(
      '按精确步骤 ID 指定起点，后续组仍会执行。只复验一组时，传入仅含该组的独立 Script。'
      + '省略或 null 表示从头执行。循环内起点只在首轮跳过前序步骤，后续轮仍可能写入。',
    );
  });

  it('a standalone group reads the current receipt while a start ID in the complete script reaches the next write', async () => {
    const group = (id: string, child: Step): Step => ({
      id, type: 'wait', source: 'agent', control: { kind: 'sequence' }, children: [child],
    });
    const check: Step = {
      id: 'check', type: 'assert', target: 'A', source: 'agent',
      expect: { kind: 'expr', value: 'document.getElementById("status").textContent === "idle"' },
    };
    const review = group('review', check);
    const complete = script(group('prior', click('before', 'B')), review, group('submit', click('register')));
    const isolated = script(review);
    const statuses = () => [target.a, target.b].map(surface => surface.window.document.getElementById('status').textContent);
    const start = target.trace.length;
    const actions = () => target.trace.slice(start)
      .filter(event => event.operation === 'read-expression' || event.operation === 'business-click')
      .map(event => [event.object, event.operation, event.count]);
    await call(first, 'script.open', { script: complete });
    expect(await replay(first, isolated, { includeProgress: true }))
      .toEqual({ ok: true, runId: expect.stringMatching(/\S/), progress: { check: 'pass' } });
    expect(actions()).toEqual([['A', 'read-expression', 0]]);
    expect(statuses()).toEqual(['idle', 'idle']);
    expect(target.counts()).toEqual({ A: 0, B: 0 });

    expect(await replay(first, complete, { fromStepId: check.id, includeProgress: true }))
      .toEqual({ ok: true, runId: expect.stringMatching(/\S/), progress: { check: 'pass', register: 'pass' } });
    expect(actions()).toEqual([['A', 'read-expression', 0], ['A', 'read-expression', 0], ['A', 'business-click', 1]]);
    expect(statuses()).toEqual(['completed:A:1', 'idle']);
    expect(target.counts()).toEqual({ A: 1, B: 0 });

    // The same isolated check must now fail on the changed receipt, without submitting again.
    expect(await replay(first, isolated, { includeProgress: true })).toEqual({
      ok: false, failedStepId: 'check', error: '断言失败 @ step check: expr',
      runId: expect.stringMatching(/\S/), progress: { check: 'fail' },
    });
    expect(actions().slice(3)).toEqual([['A', 'read-expression', 1]]);
    expect(statuses()).toEqual(['completed:A:1', 'idle']);
    expect(target.counts()).toEqual({ A: 1, B: 0 });
  });

  it('preserves ordinary success and failure replies when omitted or false', async () => {
    const good = script(click('register'));
    const bad = script({ id: 'check', type: 'assert', source: 'agent', expect: { kind: 'titleIs', value: 'Other title' } });
    for (const [index, options] of [{}, { includeProgress: false }].entries()) {
      const count = index + 1;
      expect(await replay(first, good, options)).toEqual({ ok: true });
      expect(target.counts()).toEqual({ A: count, B: 0 });
      expect(target.a.window.document.getElementById('status').textContent).toBe(`completed:A:${count}`);
      expect(await replay(first, bad, options)).toEqual({ ok: false, failedStepId: 'check', error: expect.stringMatching(/\S/) });
      expect(target.counts()).toEqual({ A: count, B: 0 });
    }
  });

  it('keeps flat tool options out of the opened script while retaining authored script extensions', async () => {
    const port = (server.address() as AddressInfo).port;
    const viewer = new RpcClient(`ws://127.0.0.1:${port}/kernel-ws`, {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket,
    });
    const draft = { ...script(click('prefix', 'B'), click('register')), issueReference: { ticket: 'desk-27' } };
    const options = { fromStepId: 'register', includeProgress: true };
    const opened = async () => (await viewer.call<{ script: Record<string, unknown> }>('session.state')).script;
    try {
      const flat = await call<Receipt>(first, toolName, { ...draft, ...options });
      expect(target.counts()).toEqual({ A: 1, B: 0 });
      const firstDraft = await opened();
      expect.soft(firstDraft.issueReference).toEqual(draft.issueReference);
      expect.soft(Object.hasOwn(firstDraft, 'includeProgress')).toBe(false);
      expect.soft(Object.hasOwn(firstDraft, 'fromStepId')).toBe(false);

      // Inside an explicit script object, those names can already be user-authored extension fields.
      const authored = { ...draft, includeProgress: 'archived value', fromStepId: 'archived reference' };
      const wrapped = await replay(first, authored, options);
      expect(target.counts()).toEqual({ A: 2, B: 0 });
      expect(await opened()).toMatchObject(authored);
      expect.soft(flat.progress).toEqual({ register: 'pass' });
      expect(wrapped.progress).toEqual({ register: 'pass' });
    } finally {
      viewer.close();
    }
  });

  it('keeps the first branch receipt while another client runs the opposite branch and a probe', async () => {
    const condition = 'window.actionCount % 3 === 1';
    const decisions = () => [target.a, target.b].map(surface => surface.window.eval(condition));
    const draft = script({
      id: 'route', type: 'wait', source: 'agent', control: { kind: 'if', condition: { kind: 'expr', value: condition } },
      children: [click('intake'), click('handover', 'B')],
    });
    expect(await call(first, 'script.open', { script: draft })).toMatchObject({ opened: true });
    expect(decisions()).toEqual([false, false]);
    const start = target.trace.length;
    await call(first, 'page.click', { targetId: 'A', locator: { css: '#manage' } });
    expect(target.counts()).toEqual({ A: 1, B: 0 });
    expect(decisions()).toEqual([true, false]);
    const pause = holdNextPlaybackReply();
    const pending = replay(first, draft, { includeProgress: true });
    try {
      const held = await pause.held;
      const firstRunId = bridge.getState().run?.id;
      let other: Receipt;
      let otherRunId: string | undefined;
      try {
        expect(target.counts()).toEqual({ A: 2, B: 0 });
        expect(decisions()).toEqual([false, false]);
        other = await replay(second, draft, { includeProgress: true });
        otherRunId = bridge.getState().run?.id;
        expect(target.counts()).toEqual({ A: 2, B: 1 });
        await call(second, 'page.click', { targetId: 'A', locator: { css: '#manage' } });
        expect(target.counts()).toEqual({ A: 3, B: 1 });
      } finally {
        held.release();
      }
      const original = await pending;
      expect.soft(firstRunId).toMatch(/\S/);
      expect.soft(otherRunId).toMatch(/\S/);
      expect.soft(firstRunId).not.toBe(otherRunId);
      expect.soft(original).toEqual({ ok: true, runId: firstRunId, progress: { route: 'pass', intake: 'pass' } });
      expect(other).toEqual({ ok: true, runId: otherRunId, progress: { route: 'pass', handover: 'pass' } });
      // Only the guest now satisfies the same condition. Neither its answer nor a cached first decision can win.
      expect(decisions()).toEqual([false, true]);
      const reversed = await replay(first, draft, { includeProgress: true });
      expect(target.counts()).toEqual({ A: 3, B: 2 });
      expect(reversed).toEqual({
        ok: true, runId: expect.stringMatching(/\S/), progress: { route: 'pass', handover: 'pass' },
      });
      expect([firstRunId, otherRunId]).not.toContain(reversed.runId);
      await call(first, 'page.click', { targetId: 'A', locator: { css: '#manage' } });
      expect(decisions()).toEqual([true, false]);
      const restored = await replay(first, draft, { includeProgress: true });
      expect(restored).toEqual({
        ok: true, runId: expect.stringMatching(/\S/), progress: { route: 'pass', intake: 'pass' },
      });
      expect([firstRunId, otherRunId, reversed.runId]).not.toContain(restored.runId);
      expect(target.counts()).toEqual({ A: 5, B: 2 });
      const events = target.trace.slice(start).filter(event =>
        event.operation === 'business-click' || event.operation === 'read-expression' ||
        (event.operation === 'guest-expression' && event.detail?.includes(condition)));
      expect(events.map(event => [event.object, event.operation, event.count])).toEqual([
        ['A', 'business-click', 1],
        ['A', 'read-expression', 1], ['A', 'business-click', 2],
        ['A', 'read-expression', 2], ['B', 'business-click', 1],
        ['A', 'business-click', 3],
        ['A', 'read-expression', 3], ['B', 'business-click', 2],
        ['A', 'business-click', 4],
        ['A', 'read-expression', 4], ['A', 'business-click', 5],
      ]);
      for (const event of events) {
        if (event.operation === 'read-expression') expect(event.detail).toContain(condition);
      }
    } finally {
      pause.restore();
    }
  });

  it('preserves exact JSON step keys and omits the prefix, zero-iteration body and structural groups', async () => {
    const resume = ' 班次/2 ';
    const draft = script(click('prefix', 'B'), click(resume), loop('zero', 0, click('never', 'B')),
      loop('three', 3, click('__proto__')), {
        id: 'constructor', type: 'assert', source: 'agent', expect: { kind: 'expr', value: 'window.actionCount === 4' },
      });
    const result = await replay(first, draft, { fromStepId: resume, includeProgress: true });
    expect(target.counts()).toEqual({ A: 4, B: 0 });
    expect(result).toMatchObject({ ok: true, runId: expect.stringMatching(/\S/) });
    // Enumerating entries verifies that both names survived the JSON boundaries as own keys.
    expect(Object.entries(result.progress).sort()).toEqual([[resume, 'pass'], ['__proto__', 'pass'], ['constructor', 'pass']].sort());
  });

  it('retains the failure when a repeated leaf first passes then fails after its second business write', async () => {
    const submit = { ...click('register'), expect: { kind: 'expr' as const, value: 'window.actionCount < 2' } };
    const draft = script(click('begin', 'B'), loop('three', 3, submit), click('after', 'B'));
    const start = target.trace.length;
    const read = target.adapter.readExpression.bind(target.adapter);
    const reads = vi.spyOn(target.adapter, 'readExpression').mockImplementation(async (...args) => {
      const answer = await read(...args);
      target.trace.push({ object: 'register', operation: 'answer:' + JSON.stringify(answer), count: target.counts().A });
      return answer;
    });
    const playback = target.adapter.playback.bind(target.adapter);
    const progress = vi.spyOn(target.adapter, 'playback').mockImplementationOnce((draft, report, fromStepId) =>
      playback(draft, (id, status, ...detail) => {
        if (id === 'register' && (status === 'pass' || status === 'fail')) {
          target.trace.push({ object: id, operation: status, count: target.counts().A });
        }
        return report?.(id, status, ...detail);
      }, fromStepId));
    let result: Receipt;
    try {
      result = await replay(first, draft, { includeProgress: true });
    } finally { reads.mockRestore(); progress.mockRestore(); }
    expect(target.trace.slice(start)
      .filter(event => event.object === 'register' || event.operation === 'business-click' || event.operation === 'read-expression')
      .map(event => [event.object, event.operation, event.count])).toEqual([
      ['B', 'business-click', 1],
      ['A', 'business-click', 1], ['A', 'read-expression', 1], ['register', 'answer:true', 1], ['register', 'pass', 1],
      ['A', 'business-click', 2], ['A', 'read-expression', 2], ['register', 'answer:false', 2], ['register', 'fail', 2],
    ]);
    expect(target.counts()).toEqual({ A: 2, B: 1 });
    expect(result).toEqual({
      ok: false, failedStepId: 'register', error: expect.stringMatching(/\S/), runId: expect.stringMatching(/\S/),
      progress: { begin: 'pass', register: 'fail' },
    });
  });

  it('reports only the adapter events actually received, even when the business action completes', async () => {
    const playback = target.adapter.playback.bind(target.adapter);
    const partial = vi.spyOn(target.adapter, 'playback').mockImplementationOnce((draft, report, fromStepId) =>
      playback(draft, (id, status) => {
        if (id === 'started' && status === 'running') return report?.(id, status);
      }, fromStepId));
    try {
      const result = await replay(first, script(click('started'), click('unreported')), { includeProgress: true });
      expect(target.counts()).toEqual({ A: 2, B: 0 });
      expect(result).toEqual({ ok: true, runId: expect.stringMatching(/\S/), progress: { started: 'running' } });
    } finally {
      partial.mockRestore();
    }
  });

  it('returns the same narrow receipt from a server that runs an injected adapter directly', async () => {
    const direct = createMcpServer({
      adapter: target.adapter, loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
    });
    const client = new Client({ name: 'direct-receipt', version: '1' });
    const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
    try {
      await direct.connect(serverEnd);
      await client.connect(clientEnd);
      const memo = 'private dispatch note';
      const draft = script({
        id: 'save', type: 'eval', source: 'agent', params: { code: `(window.receiptMemo = ${JSON.stringify(memo)})` },
      }, { ...click('register'), expect: { kind: 'titleIs', value: 'Other title' } }, click('after', 'B'));
      const result = await replay(client, draft, { includeProgress: true });
      expect(target.a.window.receiptMemo).toBe(memo);
      expect(target.counts()).toEqual({ A: 1, B: 0 });
      expect(JSON.stringify(result)).not.toContain(memo);
      expect(result).toEqual({
        ok: false, failedStepId: 'register', error: expect.stringMatching(/\S/), runId: expect.stringMatching(/\S/),
        progress: { save: 'pass', register: 'fail' },
      });
    } finally {
      await client.close();
      await direct.close();
    }
  });

  it('rejects invalid options and missing resume IDs before any business write', async () => {
    const draft = script(click('register'));
    for (const options of [{ includeProgress: 'false' }, { includeProgress: null }, { includeProgress: true, fromStepId: 'missing' }]) {
      const reply = await first.callTool({ name: toolName, arguments: { script: draft, ...options } });
      expect.soft(reply.isError, JSON.stringify(options)).toBe(true);
      expect.soft(replyText(reply)).not.toContain('"runId"');
    }
    expect(target.counts()).toEqual({ A: 0, B: 0 });
  });

  it.each(['success', 'failure'] as const)('identifies a known %s from an older workbench without rerunning it', async outcome => {
    const submit = click('register');
    if (outcome === 'failure') submit.expect = { kind: 'titleIs', value: 'Other title' };
    const draft = script(submit);
    await call(first, 'script.open', { script: draft });
    const pause = holdNextPlaybackReply();
    const pending = first.callTool({ name: toolName, arguments: { script: draft, includeProgress: true } });
    try {
      const held = await pause.held;
      const completed = bridge.getState().run;
      held.replyAsOldWorkbench();
      const reply = await pending;
      expect(target.counts()).toEqual({ A: 1, B: 0 });
      expect(target.a.window.document.getElementById('status').textContent).toBe('completed:A:1');
      expect(completed).toMatchObject(outcome === 'success'
        ? { result: { ok: true }, steps: { register: 'pass' } }
        : { result: { ok: false, failedStepId: 'register' }, steps: { register: 'fail' } });
      expect(reply.isError).toBe(true);
      const text = outcome === 'success'
        ? '脚本已返回成功，工作台未提供该次运行的步骤回执。请先核对软件中的业务记录。'
        : '脚本已返回失败（register）：断言失败 @ step register: titleIs，工作台未提供该次运行的步骤回执。请先核对软件中的业务记录。';
      expect(reply.content).toEqual([{ type: 'text', text }]);
    } finally {
      pause.restore();
    }
  });

  // Drop the completed workbench playback reply. This does not simulate a lost guest input acknowledgement.
  it('keeps a lost receipt unconfirmed after a single write that a public read can verify', async () => {
    const draft = script(click('register'));
    await call(first, 'script.open', { script: draft });
    const receipt = { kind: 'expr', value: 'document.getElementById("status").textContent === "completed:A:1"' };
    const statuses = () => [target.a, target.b].map(surface => surface.window.document.getElementById('status').textContent);
    expect(statuses()).toEqual(['idle', 'idle']);
    expect(await call(second, 'assert.run', receipt)).toMatchObject({ passed: false });
    expect(target.counts()).toEqual({ A: 0, B: 0 });
    const pause = holdNextPlaybackReply();
    const pending = first.callTool({ name: toolName, arguments: { script: draft, includeProgress: true } });
    try {
      const held = await pause.held;
      held.drop();
      const reply = await pending;
      expect(reply.isError).toBe(true);
      // 整个响应只能有这一条结论，不能在后文或另一段中又宣告成功。
      expect(reply.content).toEqual([{
        type: 'text', text: 'TRANSPORT_CLOSED (playback): 执行结果未确认，请勿自动重试',
      }]);
      expect(statuses()).toEqual(['completed:A:1', 'idle']);
      expect(await call(second, 'assert.run', receipt)).toEqual({ passed: true });
      expect(target.counts()).toEqual({ A: 1, B: 0 });
    } finally {
      pause.restore();
    }
  });
});
