import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import { runCli } from '../src/cli';
import { createMcpServer } from '../src/mcp/server';
import { createLiveSession } from '../src/mcp/session';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { RunResultWithProgress } from '../src/types/run';
import type { Assertion, Script, Step } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';

const name = 'actions.execute_steps';
const input = 'private memo from the draft';
const scene = 'private screenshot of the inbox';
const fill: Step = { id: 'constructor', type: 'fill', source: 'agent', locator: { css: '#memo' }, params: { value: input } };
const draft = (...steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: 'Inbox' }, steps });
const click = (id: string, css = '#post'): Step => ({ id, type: 'click', source: 'agent', locator: { css } });
const exists = (css: string): Assertion => ({ kind: 'exists', locator: { css } });
const group = (id: string, control: Step['control'], ...children: Step[]): Step =>
  ({ id, type: 'repeat', source: 'agent', control, children });
const pass = (stepId: string) => ({ stepId, status: 'pass' });
const fail = (stepId: string) => ({ stepId, status: 'fail' });
const decision = (id: string, value: boolean) => ({ ...pass(id), decision: value });
const runId = expect.stringMatching(/\S/);
type Receipt = RunResultWithProgress & { trace: { counts: Record<string, number>; events: unknown[]; omitted: number } };

// The ledger observes target operations independently of the executor's progress callback.
async function connect(mode: 'direct' | 'shared') {
  const ledger: string[] = [];
  const answers: (boolean | Error)[] = [];
  const unexpected = () => { throw new Error('Unexpected adapter call'); };
  const capture = async () => Buffer.from(scene);
  const adapter = {
    connect: async () => {}, disconnect: async () => {}, listTargets: () => [], selectTarget: unexpected,
    async click(locator) { ledger.push(locator.css!); },
    async fill(_, value) { ledger.push(value); },
    async query(locator) {
      ledger.push('read ' + locator.css);
      const next = answers.shift();
      if (next === undefined) throw new Error('Unexpected condition read');
      if (next instanceof Error) throw next;
      return next ? {} : null;
    },
    playback: (script, onStep, fromStepId): ReturnType<typeof runCli> => runCli({ adapter, script, onStep, fromStepId }),
    captureClickScene: capture, screenshot: capture, captureRunScene: capture,
    select: unexpected, hover: unexpected, wait: unexpected, eval: unexpected, snapshot: unexpected,
    startRecording: unexpected, stopRecording: unexpected, startPick: unexpected, cancelPick: unexpected, locateVisual: unexpected,
  } satisfies BridgeAdapter;
  const http = createServer();
  const bridge = mode === 'shared' ? attachKernelBridge(http, undefined, adapter) : undefined;
  const clients: Array<() => Promise<void>> = [];
  onTestFinished(async () => {
    try {
      await Promise.all(clients.map(close => close()));
    } finally {
      await bridge?.close();
      if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
    }
  });
  if (bridge) {
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
  }
  const address = () => '127.0.0.1:' + (http.address() as AddressInfo).port;
  const viewer = () => new RpcClient('ws://' + address() + '/kernel-ws', {
    createSocket: url => new WebSocket(url) as unknown as RpcSocket,
  });
  async function newClient() {
    const client = new Client({ name: 'trace-contract-' + clients.length, version: '1' });
    const session = bridge ? createLiveSession(undefined, { workbenchUrl: 'http://' + address() }) : undefined;
    const server = createMcpServer(session ?? {
      adapter, loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
    });
    clients.push(async () => {
      try { await Promise.all([client.close(), server.close()]); } finally { await session?.dispose(); }
    });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await server.connect(remote);
    await client.connect(local);
    return toolsFor(client);
  }
  return { ...await newClient(), ledger, answers, adapter, state: () => bridge?.getState(), viewer, newClient };
}

function toolsFor(client: Client) {
  const request = (args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  async function execute(args: Record<string, unknown>): Promise<Receipt> {
    const reply = await request(args);
    const part = Array.isArray(reply.content) && reply.content[0];
    if (part?.type !== 'text' || reply.isError) throw new Error(part?.text ?? 'Missing MCP text response');
    const receipt = JSON.parse(part.text);
    if (reply.structuredContent !== undefined) expect(reply.structuredContent).toEqual(receipt);
    // Check the entire envelope, including additional text blocks, metadata and encoded image data.
    expect(reply.content).not.toContainEqual(expect.objectContaining({ type: 'image' }));
    const envelope = JSON.stringify([reply, receipt]);
    for (const secret of [input, scene]) {
      expect(envelope).not.toContain(secret);
      expect(envelope).not.toContain(Buffer.from(secret).toString('base64'));
    }
    return receipt;
  }
  const run = (script: Script, options = {}) => execute({ script, includeTrace: true, ...options });
  return { client, request, execute, run };
}

describe.each(['direct', 'shared'] as const)('UC-09 step trace via %s MCP', mode => {
  it('distinguishes two actual orders with identical final progress, first visits and counts', async () => {
    const { run, ledger, answers, state } = await connect(mode);
    const script = draft(group('queue', { kind: 'while', loopCount: 8, condition: exists('#pending') },
      group('route', { kind: 'if', condition: exists('#priority') }, click('fast', '#fast'), click('slow', '#slow'))));
    const receipts = [];
    for (const order of [[true, false, true, false, true], [true, false, false, true, true]]) {
      answers.push(...order.flatMap(flag => [true, flag]), false);
      const result = await run(script, { includeProgress: false });
      expect(ledger.splice(0)).toEqual([...order.flatMap(flag => [
        'read #pending', 'read #priority', flag ? '#fast' : '#slow',
      ]), 'read #pending']);
      expect(result).toEqual({
        ok: true, runId, progress: { queue: 'pass', route: 'pass', fast: 'pass', slow: 'pass' },
        trace: {
          counts: { queue: 6, route: 5, fast: 3, slow: 2 }, omitted: 0,
          events: [...order.flatMap(flag => [
            decision('queue', true), decision('route', flag), pass(flag ? 'fast' : 'slow'),
          ]), decision('queue', false)],
        },
      });
      if (mode === 'shared') {
        expect(state()?.run).toMatchObject({ id: result.runId, steps: result.progress, status: 'passed' });
        expect(state()?.run?.result).toEqual({ ok: true });
        expect(state()?.script).not.toHaveProperty('trace');
      }
      receipts.push(result);
    }
    expect(receipts[0].runId).not.toBe(receipts[1].runId);
  });

  it('leaves a third condition read untouched at the positive limit and continues after the loop', async () => {
    const { run, ledger, answers, state } = await connect(mode);
    const extraRead = new Error('read beyond the limit');
    answers.push(true, true, extraRead);
    const result = await run(draft(fill, group('batch', { kind: 'while', loopCount: 2, condition: exists('#pending') },
      click('post')), click('after', '#after')));
    expect(ledger).toEqual([input, 'read #pending', '#post', 'read #pending', '#post', '#after']);
    expect(answers).toEqual([extraRead]);
    expect(result).toEqual({
      ok: true, runId, progress: { constructor: 'pass', batch: 'pass', post: 'pass', after: 'pass' },
      trace: {
        counts: { constructor: 1, batch: 2, post: 2, after: 1 }, omitted: 0,
        events: [pass('constructor'), decision('batch', true), pass('post'), decision('batch', true), pass('post'), pass('after')],
      },
    });
    if (mode === 'shared') expect(state()?.script?.shots?.after).toContain(Buffer.from(scene).toString('base64'));
  });

  it.each(['if', 'while'] as const)('keeps a failed %s read without a fabricated decision or later actions', async kind => {
    const { run, ledger, answers, state } = await connect(mode);
    answers.push(true, new Error('queue unavailable'));
    const result = await run(draft(group('twice', { kind: 'while', loopCount: 2 },
      group('check', { kind, condition: exists('#pending') }, click('post'))), click('after', '#after')));
    expect(ledger).toEqual(['read #pending', '#post', 'read #pending']);
    expect(result).toEqual({
      ok: false, failedStepId: 'check', error: expect.stringContaining('queue unavailable'), runId,
      progress: { check: 'fail', post: 'pass' },
      trace: { counts: { check: 2, post: 1 }, events: [decision('check', true), pass('post'), fail('check')], omitted: 0 },
    });
    if (mode === 'shared') expect(state()?.run?.failure?.stepId).toBe('check');
  });

  it('counts a repeated write failing its second postcondition once per attempt and omits unvisited steps', async () => {
    const { run, ledger, answers } = await connect(mode);
    answers.push(false, true, true, false);
    const start = ' 等待/2 ';
    const script = draft(click('skip'), group('sequence', { kind: 'sequence' },
      { id: start, type: 'waitUntil', source: 'agent', params: { assertion: exists('#ready'), timeoutMs: 2000 } },
      group('zero', { kind: 'while', loopCount: 0 }, click('never')),
      fill,
      group('batch', { kind: 'while', loopCount: 3 }, { ...click('__proto__'), expect: exists('#saved') }),
      click('after')));
    const result = await run(script, { fromStepId: start, includeProgress: true });
    expect(ledger).toEqual(['read #ready', 'read #ready', input, '#post', 'read #saved', '#post', 'read #saved']);
    expect(result).toEqual({
      ok: false, failedStepId: '__proto__', error: expect.stringMatching(/\S/), runId,
      progress: { [start]: 'pass', constructor: 'pass', ['__proto__']: 'fail' },
      trace: {
        counts: { [start]: 1, constructor: 1, ['__proto__']: 2 }, omitted: 0,
        events: [pass(start), pass('constructor'), pass('__proto__'), fail('__proto__')],
      },
    });
    expect(Object.hasOwn(result.trace.counts, '__proto__')).toBe(true);
  });

  it('returns an empty record when no leaf or condition completes', async () => {
    const { run, ledger } = await connect(mode);
    const result = await run(draft(group('none', { kind: 'while', loopCount: 0, condition: exists('#unused') }, click('unused'))));
    expect(ledger).toEqual([]);
    expect(result).toEqual({ ok: true, runId, progress: {}, trace: { events: [], counts: {}, omitted: 0 } });
  });

  it('retains exactly the last 100 completions including a final failure without losing totals', async () => {
    const { run, ledger, answers } = await connect(mode);
    answers.push(false);
    const script = draft(group('pairs', { kind: 'while', loopCount: 51 }, click('a', '#a'), click('b', '#b')),
      { id: 'last', type: 'assert', source: 'agent', expect: exists('#saved') });
    const result = await run(script);
    expect(ledger).toEqual([...Array(51).fill(['#a', '#b']).flat(), 'read #saved']);
    expect(result).toMatchObject({ ok: false, failedStepId: 'last', progress: { a: 'pass', b: 'pass', last: 'fail' } });
    expect(result.trace).toEqual({
      counts: { a: 51, b: 51, last: 1 }, omitted: 3,
      events: [pass('b'), ...Array(49).fill([pass('a'), pass('b')]).flat(), fail('last')],
    });
  });

  it('charges every occurrence in UTF-16 units, keeps the exact 16384-unit suffix and drops an oversized ID', async () => {
    const { run, ledger } = await connect(mode);
    const large = '🚀'.repeat(4095) + 'a';
    const twice = group('two', { kind: 'while', loopCount: 2 }, click(large));
    const exact = await run(draft(click('p'), twice, click('xy')));
    expect(ledger.splice(0)).toEqual(Array(4).fill('#post'));
    expect(exact.trace).toEqual({
      counts: { p: 1, [large]: 2, xy: 1 }, events: [pass(large), pass(large), pass('xy')], omitted: 1,
    });
    const huge = 'x'.repeat(16385);
    const overflow = await run(draft(click('old'), click(huge), click('new')));
    expect(ledger).toEqual(Array(3).fill('#post'));
    expect(overflow.trace).toEqual({ counts: { old: 1, [huge]: 1, new: 1 }, events: [pass('new')], omitted: 2 });
  });

  it('rejects non-boolean values before dispatch in either argument shape', async () => {
    const { request, ledger, state } = await connect(mode);
    const script = draft(click('post'));
    for (const includeTrace of [null, 0, 1, 'false', [], {}]) {
      for (const args of [{ script, includeTrace }, { ...script, includeTrace }]) {
        expect.soft((await request(args)).isError).toBe(true);
      }
    }
    expect.soft(state()?.run).toBeUndefined();
    expect(ledger).toEqual([]);
  });

  it('keeps both old receipt formats for successes and failures', async () => {
    const { execute, answers, ledger } = await connect(mode);
    for (const flags of [{}, { includeTrace: false }]) {
      for (const includeProgress of [false, true]) {
        for (const ok of [true, false]) {
          answers.push(ok);
          const script = draft({ ...click('post'), expect: exists('#saved') });
          expect(await execute({ script, ...flags, includeProgress })).toEqual({
            ok, ...ok ? {} : { failedStepId: 'post', error: expect.stringMatching(/\S/) },
            ...includeProgress ? { runId, progress: { post: ok ? 'pass' : 'fail' } } : {},
          });
        }
      }
    }
    expect(ledger).toEqual(Array(8).fill(['#post', 'read #saved']).flat());
  });
});

it('advertises optional trace support and separates flat options from nested Script extensions', async () => {
  const { client, execute, run, state, ledger } = await connect('shared');
  const tool = (await client.listTools()).tools.find(tool => tool.name === name);
  expect.soft(tool?.inputSchema.properties?.includeTrace).toMatchObject({ type: 'boolean' });
  expect(tool?.inputSchema.required ?? []).not.toContain('includeTrace');
  const script = { ...draft(click('prefix', '#skip'), click('includeTrace')), reference: 'B17' };
  const options = { fromStepId: 'includeTrace', includeTrace: true };
  const flat = await execute({ ...script, ...options });
  expect(state()?.script).toMatchObject(script);
  expect.soft(state()?.script).not.toHaveProperty('includeTrace');
  const nested = { ...script, includeTrace: 'archived' };
  const wrapped = await run(nested, options);
  expect(state()?.script).toMatchObject(nested);
  expect(ledger).toEqual(['#post', '#post']);
  for (const result of [flat, wrapped]) expect(result).toEqual({
    ok: true, runId, progress: { includeTrace: 'pass' },
    trace: { counts: { includeTrace: 1 }, events: [pass('includeTrace')], omitted: 0 },
  });
});

it('does not infer a completion from running, successful execution or the authored steps', async () => {
  const { run, adapter, ledger } = await connect('shared');
  const playback = adapter.playback.bind(adapter);
  adapter.playback = (script, report, fromStepId) => playback(script, (id, status) => {
    if (id === 'first' && status === 'running') return report?.(id, status);
  }, fromStepId);
  const result = await run(draft(click('first'), click('hidden')));
  expect(ledger).toEqual(['#post', '#post']);
  expect(result).toEqual({ ok: true, runId, progress: { first: 'running' }, trace: { counts: {}, events: [], omitted: 0 } });
});

it.each(['playback', 'playbackTrace'])('rejects coerced start IDs before writing over raw WS %s', async method => {
  const { viewer, ledger } = await connect('shared');
  const rpc = viewer();
  const ids = ['false', '0', 'send', ' send '];
  const script = draft(...ids.map((id, i) => click(id, '#row' + i)));
  try {
    await rpc.call('connect');
    for (const start of [undefined, null, ...ids]) {
      const args = start === undefined ? [script] : [script, start];
      const result = await rpc.call(method, args);
      const visited = ids.slice(start == null ? 0 : ids.indexOf(start));
      expect(ledger.splice(0)).toEqual(visited.map(id => '#row' + ids.indexOf(id)));
      expect(result).toEqual(method === 'playback' ? { ok: true } : {
        ok: true, runId, progress: Object.fromEntries(visited.map(id => [id, 'pass'])),
        trace: { events: visited.map(pass), counts: Object.fromEntries(visited.map(id => [id, 1])), omitted: 0 },
      });
    }
    for (const start of [false, 0, ['send']]) {
      const result = await rpc.call(method, [script, start]).catch(error => ({ ok: false, error: String(error) }));
      expect.soft(result, JSON.stringify(start)).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) });
      expect.soft(ledger.splice(0), JSON.stringify(start)).toEqual([]);
    }
    // A broken connection would also reject all three requests without writing.
    expect(await rpc.call(method, [script, ' send '])).toMatchObject({ ok: true });
    expect(ledger).toEqual(['#row3']);
  } finally {
    rpc.close();
  }
});

it('does not resend after losing a completed trace and gives a new MCP client only its own run', async () => {
  const { request, ledger, newClient, state } = await connect('shared');
  const send = WebSocket.prototype.send;
  const methods: string[] = [];
  let lostId: string | undefined;
  const spy = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, ...args: Parameters<typeof send>) {
    if (typeof args[0] === 'string') {
      const frame = JSON.parse(args[0]);
      if (frame.method === 'playback' || frame.method === 'playbackTrace') methods.push(frame.method);
      if (frame.ok === true && frame.result?.trace && !lostId) {
        lostId = frame.result.runId;
        this.terminate();
        return;
      }
    }
    return send.apply(this, args);
  });
  try {
    const lost = await request({ script: draft(click('post')), includeTrace: true });
    expect(lostId).toMatch(/\S/);
    expect(lost.isError).toBe(true);
    expect(JSON.stringify(lost.content)).toMatch(/未确认/);
    expect(methods).toEqual(['playbackTrace']);
    expect(ledger).toEqual(['#post']);
    const other = await newClient();
    const result = await other.run(draft(click('archive', '#archive')));
    expect(methods).toEqual(['playbackTrace', 'playbackTrace']);
    expect(ledger).toEqual(['#post', '#archive']);
    expect(result.runId).toMatch(/\S/);
    expect(result.runId).not.toBe(lostId);
    expect(result).toEqual({
      ok: true, runId: state()?.run?.id, progress: { archive: 'pass' },
      trace: { counts: { archive: 1 }, omitted: 0, events: [pass('archive')] },
    });
  } finally {
    spy.mockRestore();
  }
});

it('fails explicitly on an old workbench without falling back to an ordinary playback', async () => {
  const { request, execute, ledger } = await connect('shared');
  const script = draft(click('post'));
  const methods: string[] = [];
  const send = WebSocket.prototype.send;
  const spy = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, ...args: Parameters<typeof send>) {
    if (typeof args[0] === 'string') {
      const frame = JSON.parse(args[0]);
      if (frame.method === 'playback' || frame.method === 'playbackTrace') methods.push(frame.method);
      // Exercise the bridge's real unknown-method response, leaving ordinary playback operational.
      if (frame.method === 'playbackTrace') args[0] = JSON.stringify({ ...frame, method: 'unsupported.playbackTrace' });
    }
    return send.apply(this, args);
  });
  try {
    expect(await execute({ script })).toEqual({ ok: true });
    expect(ledger.splice(0)).toEqual(['#post']);
    const reply = await request({ script, includeTrace: true });
    expect.soft(methods).toEqual(['playback', 'playbackTrace']);
    expect.soft(reply.isError).toBe(true);
    expect.soft(JSON.stringify(reply.content)).toMatch(/未知方法|playbackTrace|不支持|升级/);
    expect(ledger).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});
