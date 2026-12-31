import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { runCli } from '../src/cli';
import { dispatchTool, type McpAdapter } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import type { Script, Step } from '../src/types/step';

const expr = { kind: 'expr', value: 'window.ready' } as const;
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const draft = (...steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: 'Orders' }, steps });
const guard = { id: 'guard', source: 'agent' } as const;
const checks: { label: string; step: Step; before: string[] }[] = [
  { label: 'assert.params', step: { ...guard, type: 'assert', params: { assertion: expr } }, before: [] },
  { label: 'assert.expect', step: { ...guard, type: 'assert', expect: expr }, before: [] },
  { label: 'waitUntil', step: { ...guard, type: 'waitUntil', params: { assertion: expr, timeoutMs: 500 } }, before: [] },
  { label: 'if', step: { ...guard, type: 'assert', control: { kind: 'if', condition: expr },
    children: [click('accept'), click('reject')] }, before: [] },
  { label: 'while', step: { ...guard, type: 'repeat', control: { kind: 'while', condition: expr, loopCount: 2 },
    children: [click('submit')] }, before: [] },
  { label: 'action.expect', step: { ...click('guard'), expect: expr }, before: ['#guard'] },
  { label: 'group.expect', step: { ...guard, type: 'repeat', control: { kind: 'sequence' },
    children: [click('send')], expect: expr }, before: ['#send'] },
];

function fixture(readExpression?: (source: string) => Promise<boolean>) {
  const events: string[] = [];
  const adapter: McpAdapter = {
    async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget() {},
    async click(locator) { events.push(locator.css!); },
    async fill() {}, async select() {}, async hover() {}, async wait() {},
    async eval(source) { events.push('eval ' + source); return true; },
    async query() { return null; }, async snapshot() { return []; },
    ...(readExpression && { readExpression }),
  };
  return { adapter, events };
}

it.each(checks)('never borrows eval when $label lacks readExpression', async ({ step, before }) => {
  const { adapter, events } = fixture();
  const result = await runCli({ adapter, script: draft(step, click('finish')) });
  // A preflight refusal can also prevent the original action.
  expect.soft(events).toEqual(before.slice(0, events.length));
  expect.soft(result).toMatchObject({ ok: false, error: expect.stringMatching(/readExpression|只读|不支持/i) });
});

it.each(checks)('propagates $label read errors without retry, branch or resubmission', async ({ step, before }) => {
  const read = vi.fn(async (_source: string): Promise<boolean> => { throw new Error('Order state unavailable'); });
  const { adapter, events } = fixture(read);
  const result = await runCli({ adapter, script: draft(step, click('finish')) });
  expect.soft(events).toEqual(before);
  expect.soft(read.mock.calls).toEqual([[expr.value]]);
  expect.soft(result).toMatchObject({ ok: false, failedStepId: 'guard', error: expect.stringContaining('Order state unavailable') });
  expect.soft(result.error ?? '').not.toMatch(/超时|timed? ?out/i);
});

it.each(['assert.run', 'page.waitUntil'])('%s refuses a legacy adapter before calling eval', async name => {
  const { adapter, events } = fixture();
  const response = await dispatchTool(name, { ...expr, timeoutMs: 500 }, {
    adapter, loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
  });
  expect.soft(events).toEqual([]);
  const error = response.ok ? (response.data as { reason?: string; error?: string }) : response;
  if (response.ok) expect.soft(response.data).toMatchObject(name === 'assert.run' ? { passed: false } : { ok: false });
  const diagnostic = ('reason' in error ? error.reason : undefined) ?? error.error;
  expect.soft(diagnostic ?? '').toMatch(/readExpression|只读|不支持/i);
  expect.soft(diagnostic ?? '').not.toMatch(/超时|timed? ?out/i);
});

it.each(['assert.run', 'page.waitUntil'])('%s reports read errors separately from an ordinary false result', async name => {
  const read = vi.fn(async (_source: string) => false);
  const { adapter, events } = fixture(read);
  const observe = () => dispatchTool(name, { ...expr, timeoutMs: 0 }, {
    adapter, loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
  });
  const negative = await observe();
  if (name === 'assert.run') {
    expect.soft(negative).toMatchObject({ ok: true, data: { passed: false } });
    expect.soft(JSON.stringify(negative)).not.toMatch(/只读|读取失败|求值失败|超时|timed? ?out/i);
  } else {
    expect.soft(negative).toMatchObject({ ok: false, error: expect.stringMatching(/超时|timed? ?out/i) });
  }
  read.mockRejectedValueOnce(new Error('Order state unavailable'));
  const failure = await observe();
  if (failure.ok) {
    expect.soft(name).toBe('assert.run');
    expect.soft(failure.data).toMatchObject({ passed: false, reason: expect.stringContaining('Order state unavailable') });
  } else expect.soft(failure.error).toContain('Order state unavailable');
  expect.soft(JSON.stringify(failure)).not.toMatch(/超时|timed? ?out/i);
  expect.soft(read.mock.calls).toEqual([[expr.value], [expr.value]]);
  expect.soft(events).toEqual([]);
});

it('uses a valid false read to leave the loop and finish without submitting', async () => {
  const read = vi.fn(async (_source: string) => false);
  const { adapter, events } = fixture(read);
  const result = await runCli({ adapter, script: draft({
    ...guard, type: 'repeat', control: { kind: 'while', condition: expr, loopCount: 2 }, children: [click('submit')],
  }, click('finish')) });
  expect.soft(result).toMatchObject({ ok: true });
  expect.soft(read.mock.calls).toEqual([[expr.value]]);
  expect.soft(events).toEqual(['#finish']);
});

it('polls a false condition afresh, then accepts a receipt without repeating the original eval', async () => {
  let accepted = false;
  const read = vi.fn(async (_source: string) => accepted);
  const { adapter, events } = fixture(read);
  const code = 'window.submitOrder()';
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  try {
    const pending = runCli({ adapter, script: draft(
      { id: 'submit', type: 'eval', source: 'agent', params: { code } },
      { ...guard, type: 'waitUntil', params: { assertion: expr, timeoutMs: 2000 } },
      click('finish'),
    ) });
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(events).toEqual(['eval ' + code]);
    expect.soft(read.mock.calls).toEqual([[expr.value]]);
    accepted = true;
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ ok: true });
    expect(read.mock.calls).toEqual([[expr.value], [expr.value]]);
    expect(events).toEqual(['eval ' + code, '#finish']);
  } finally { vi.useRealTimers(); }
});

const operations = ['loadScript', 'playback', 'playbackTrace'] as const;
type Operation = typeof operations[number];

// This server honours groups, accepts every draft and would even evaluate writes.
// Check the wire itself, since rejecting a response after dispatch is too late.
async function legacyWorkbench() {
  const sessionId = 'legacy';
  const http = createServer((request, response) => {
    if (request.url !== '/health') return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    response.end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId }));
  });
  const sockets = new WebSocketServer({ server: http, path: '/kernel-ws' });
  const requests: { method: string; args: unknown[] }[] = [];
  sockets.on('connection', socket => socket.on('message', raw => {
    const { id, method, args = [] } = JSON.parse(raw.toString());
    requests.push({ method, args });
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
    if (method === 'session.state') return reply({ sessionId, connected: true, connectedPort: 9244,
      targets: [{ id: 'orders', title: 'Orders', type: 'page' }], mode: 'idle', revision: 1 });
    if (method === 'script.capabilities') return reply(['groupExpectation']);
    if (method === 'loadScript') return reply(args[0]);
    if (method === 'playback') return reply({ ok: true });
    if (method === 'playbackTrace') return reply({ ok: true, runId: sessionId, progress: { send: 'pass' },
      trace: { counts: { send: 1 }, omitted: 0, events: [{ stepId: 'send', status: 'pass' }] } });
    if (method === 'eval') return reply(true);
    socket.send(JSON.stringify({ id, ok: false, error: '未知方法 ' + method }));
  }));
  onTestFinished(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>(resolve => sockets.close(() => resolve()));
    http.closeAllConnections();
    if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
  });
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const session = createLiveSession(undefined, { workbenchUrl: 'http://127.0.0.1:' + (http.address() as AddressInfo).port });
  onTestFinished(() => session.dispose());
  const call = (name: string, args: Record<string, unknown>) => dispatchTool(name, args, session);
  const send = (operation: Operation, script: Script) => operation === 'loadScript'
    ? call('script.open', { script }) : call('actions.execute_steps', { script, includeTrace: operation === 'playbackTrace' });
  return { call, send, requests: () => requests.filter(request => request.method !== 'session.state') };
}

for (const operation of operations) {
  it.each(checks)(operation + ' withholds a nested $label from a bridge supporting only groups', async ({ step }) => {
    const bridge = await legacyWorkbench();
    const script = draft(click('first'), {
      id: 'outer', type: 'repeat', source: 'agent', control: { kind: 'sequence' }, children: [step],
    });
    const response = await bridge.send(operation, script);
    expect.soft(bridge.requests()).toEqual([{ method: 'script.capabilities', args: [] }]);
    expect.soft(response.ok ? response.data : response).toMatchObject({ ok: false,
      error: expect.stringMatching(/升级|更新|readExpression|只读|upgrade|update/i) });
  });

  it(operation + ' preserves a dormant expression carried by a sequence on a legacy bridge', async () => {
    const bridge = await legacyWorkbench();
    const script = draft({ ...guard, type: 'assert', params: { assertion: expr },
      control: { kind: 'sequence' }, children: [click('send')] });
    const original = structuredClone(script);
    const response = await bridge.send(operation, script);
    expect(response).toMatchObject({ ok: true, data: operation === 'loadScript' ? { opened: true } : { ok: true } });
    const deliveries = bridge.requests().filter(request => request.method !== 'script.capabilities');
    expect(deliveries.map(request => request.method)).toEqual([operation]);
    expect(deliveries[0].args[0]).toEqual(original);
  });
}

it('never falls back to writable RPC when an old bridge rejects the expression read', async () => {
  const bridge = await legacyWorkbench();
  const reply = await bridge.call('assert.run', expr);
  const requests = bridge.requests();
  expect.soft(requests.map(request => request.method)).toEqual(['readExpression']);
  expect.soft(requests[0]?.args).toEqual([expr.value]);
  if (reply.ok) expect(reply.data).toMatchObject({ passed: false, reason: expect.stringMatching(/readExpression|只读|升级|未知方法/i) });
  else expect(reply.error).toMatch(/readExpression|只读|升级|未知方法/i);
});

it('refuses page.waitUntil on a legacy bridge before sending any script or writable request', async () => {
  const bridge = await legacyWorkbench();
  const reply = await bridge.call('page.waitUntil', { ...expr, timeoutMs: 400 });
  expect.soft(bridge.requests()).toEqual([{ method: 'script.capabilities', args: [] }]);
  expect.soft(reply).toMatchObject({ ok: false, error: expect.stringMatching(/升级|更新|readExpression|只读|upgrade|update/i) });
  expect.soft(JSON.stringify(reply)).not.toMatch(/超时|timed? ?out/i);
});
