import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { runScript } from '../src/executor/executor';
import { dispatchTool } from '../src/mcp/dispatch';
import { createMcpServer } from '../src/mcp/server';
import type { Script } from '../src/types/step';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';
import { independentDom } from './helpers/independent-dom';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  const errors = [];
  for (const close of cleanup.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  vi.restoreAllMocks();
  if (errors.length) throw new AggregateError(errors, 'Closing wait fixtures');
});

async function connectedAdapter(evaluate?: (expression: string) => Promise<unknown>) {
  prepareTransportConnection(evaluate);
  const adapter = new PlaywrightCdpAdapter();
  cleanup.push(() => adapter.disconnect());
  await adapter.connect({ port: 9222 });
  return adapter;
}

// Observe both early success and early failure without blocking forever on a stopped clock.
function observe<T>(work: Promise<T>) {
  const settled = vi.fn();
  void work.then(value => settled('resolved', value), error => settled('rejected', error));
  return settled;
}

function startClock() {
  vi.useFakeTimers({
    now: 0,
    toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
}

it('advances the timer, wall clock and monotonic clock together, including fractional ticks', async () => {
  startClock();
  const fired = vi.fn();
  setTimeout(() => fired(Date.now(), performance.now()), 3);
  await vi.advanceTimersByTimeAsync(2.875);
  expect(Date.now()).toBe(2);
  expect(performance.now()).toBe(2.875);
  expect(fired).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(0.125);
  expect(fired.mock.calls).toEqual([[3, 3]]);
});

const timerLimit = 2 ** 31 - 1;
it('ignores a forward wall-clock correction while a long timer is pending', async () => {
  const adapter = await connectedAdapter();
  startClock();
  const settled = observe(adapter.wait({ durationMs: timerLimit + 37 }));
  await vi.advanceTimersByTimeAsync(1);
  vi.setSystemTime(Date.now() + 86_400_000);
  expect(Date.now()).toBe(86_400_001);
  expect(performance.now()).toBe(1);
  await vi.advanceTimersByTimeAsync(timerLimit - 1);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(39);
  expect(settled.mock.calls[0]?.[0]).toBe('resolved');
});

describe.each(['driver', 'script'])('%s fixed wait', path => {
  it.each([0, 0.5, 37, 37.5, timerLimit - 1, timerLimit, timerLimit + 0.5, timerLimit + 1, timerLimit * 2 + 37])(
    'honours a %d ms deadline',
    async durationMs => {
      const adapter = await connectedAdapter();
      const submit = vi.spyOn(adapter, 'click').mockResolvedValue();
      const progress: string[] = [];
      const script: Script = {
        schema: 'electron-auto-test/step/v2', app: { name: 'Receipt' },
        steps: [
          { id: 'pause', source: 'agent', type: 'wait', params: { durationMs } },
          { id: 'submit', source: 'agent', type: 'click', locator: { css: '#submit' } },
        ],
      };
      startClock();
      const scripted = path === 'script';
      const settled = observe(scripted
        ? runScript(adapter, script, (id, status) => { progress.push(`${id}:${status}`); })
        : adapter.wait({ durationMs }));

      if (durationMs > 0) {
        await vi.advanceTimersByTimeAsync(durationMs - 0.125);
        expect.soft(progress).toEqual(scripted ? ['pause:running'] : []);
        expect.soft(submit).not.toHaveBeenCalled();
        expect(settled).not.toHaveBeenCalled();
      }
      // Give callbacks a scheduling turn beyond the deadline, without requiring exact rounding.
      await vi.advanceTimersByTimeAsync(2);
      expect(settled.mock.calls[0]?.[0], JSON.stringify(settled.mock.calls)).toBe('resolved');
      if (scripted) {
        expect(progress).toEqual(['pause:running', 'pause:pass', 'submit:running', 'submit:pass']);
        expect(submit.mock.calls).toEqual([[{ css: '#submit' }]]);
      }
    },
  );
});

const assertion = { kind: 'exists', locator: { css: '#receipt' } };
const text = 'Receipt ready';
const pages = {
  ready: '<p id="receipt">Receipt ready</p>',
  elementOnly: '<p id="receipt">Pending</p>',
  textOnly: '<p>Receipt ready</p>',
};
async function tools(html = pages.ready) {
  const dom = independentDom(html);
  cleanup.push(() => dom.window.close());
  const evaluate = async (expression: string) => dom.window.eval(expression);
  const read = vi.fn(evaluate);
  const adapter = await connectedAdapter(read);
  const deps = {
    adapter, loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(),
    startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
  };
  const server = createMcpServer(deps);
  const client = new Client({ name: 'wait-clock', version: '1' });
  const [agentEnd, serverEnd] = InMemoryTransport.createLinkedPair();
  cleanup.push(() => server.close(), () => client.close());
  await server.connect(serverEnd);
  await client.connect(agentEnd);
  read.mockClear();
  const select = vi.spyOn(adapter, 'selectTarget');
  const wait = vi.spyOn(adapter, 'wait');
  const query = vi.spyOn(adapter, 'query');
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: { targetId: 'main', ...args } });
  const showReceipt = (state: keyof typeof pages) => {
    dom.window.document.body.innerHTML = pages[state];
  };
  return { call, deps, read, evaluate, select, wait, query, showReceipt };
}

function expectTimeArgumentError(message: string, field: string) {
  const timeReason = /毫秒|非负有限|millisecond|non[- ]?negative finite/i;
  if (!message.includes(field)) expect.soft(message).toMatch(timeReason);
}

describe('MCP millisecond arguments', () => {
  it.each([
    { name: 'page.wait', field: 'durationMs', args: {} },
    { name: 'page.wait', field: 'durationMs', args: { text } },
    { name: 'page.waitUntil', field: 'timeoutMs', args: assertion },
    { name: 'page.waitUntil', field: 'timeoutMs', args: { assertion } },
  ])('$name $args rejects invalid $field before touching the target', async ({ name, field, args }) => {
    const { call, deps, select, read, wait, query } = await tools();
    wait.mockResolvedValue();
    for (const bad of ['', ' \t ', '0', '25', 'abc', true, false, null, [], [25], {}, -1, -0.25]) {
      const reply = await call(name, { ...args, [field]: bad });
      expect.soft(reply.isError, JSON.stringify({ bad, message: replyText(reply) })).toBe(true);
      if (reply.isError) expectTimeArgumentError(replyText(reply), field);
    }
    // A JSON round trip would silently turn all three non-finite numbers into null.
    for (const bad of [NaN, Infinity, -Infinity]) {
      const reply = await dispatchTool(name, { targetId: 'main', ...args, [field]: bad }, deps);
      expect.soft(reply.ok, String(bad)).toBe(false);
      if (!reply.ok) expectTimeArgumentError(reply.error, field);
    }
    for (const operation of [select, read, wait, query]) expect.soft(operation).not.toHaveBeenCalled();
  });

  it('rejects a fixed wait with no duration before selecting a target', async () => {
    const { call, select, read, wait, query } = await tools();
    wait.mockResolvedValue();
    const reply = await call('page.wait', {});
    expect(reply.isError).toBe(true);
    expectTimeArgumentError(replyText(reply), 'durationMs');
    for (const operation of [select, read, wait, query]) expect(operation).not.toHaveBeenCalled();
  });

  it.each([0, 0.5, 37.5])('does not reply to page.wait before %d ms elapse', async durationMs => {
    const { call } = await tools();
    startClock();
    const reply = call('page.wait', { durationMs });
    const settled = observe(reply);
    if (durationMs > 0) {
      await vi.advanceTimersByTimeAsync(durationMs - 0.125);
      expect(settled).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(2);
    expect(settled).toHaveBeenCalledOnce();
    expectSuccess(await reply);
  });

  it('keeps the tool pending beyond a single timer even for a fractional remainder', async () => {
    // Bypass only the SDK client's own shorter request timeout.
    const { deps } = await tools();
    startClock();
    const durationMs = timerLimit + 0.5;
    const reply = dispatchTool('page.wait', { durationMs }, deps);
    const settled = observe(reply);
    await vi.advanceTimersByTimeAsync(durationMs - 0.125);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(settled).toHaveBeenCalledOnce();
    expect(await reply).toMatchObject({ ok: true, data: { ok: true } });
  });
});

type Reply = Awaited<ReturnType<Client['callTool']>>;
function expectSuccess(result: Reply) {
  expect(result.isError, replyText(result)).not.toBe(true);
  expect(JSON.parse(replyText(result))).toMatchObject({ ok: true });
}

function expectTimeout(result: Reply) {
  expect(expectReadFailure(result)).toMatch(/超时|时限|期限|timed?\s*out|deadline/i);
}

describe.each([
  { label: 'text', name: 'page.wait', args: { text }, field: 'durationMs' },
  { label: 'flat', name: 'page.waitUntil', args: assertion, field: 'timeoutMs' },
  { label: 'nested', name: 'page.waitUntil', args: { assertion }, field: 'timeoutMs' },
])('$name $label', ({ name, args, field }) => {
  it('checks once at zero and distinguishes a missing receipt from a match', async () => {
    const { call, read, evaluate, showReceipt } = await tools();
    startClock();
    async function probe(state: 'textOnly' | 'elementOnly', matches: boolean) {
      showReceipt(state);
      read.mockClear();
      const reply = call(name, { ...args, [field]: 0 });
      const settled = observe(reply);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledOnce();
      if (matches) expectSuccess(await reply);
      else expectTimeout(await reply);
      await vi.advanceTimersByTimeAsync(10_001);
      return Promise.all(read.mock.results.map(result => result.value));
    }
    // Only count renderer responses affected by the receipt, excluding unrelated page checks.
    const missing = name === 'page.wait' ? 'elementOnly' : 'textOnly';
    const matching = name === 'page.wait' ? 'textOnly' : 'elementOnly';
    const pending = await probe(missing, false);
    const ready = await probe(matching, true);
    const misses = pending.filter(item => !ready.some(other => isDeepStrictEqual(item, other)));
    const hits = ready.filter(item => !pending.some(other => isDeepStrictEqual(item, other)));
    expect(misses).toHaveLength(1);
    expect(hits).toHaveLength(1);

    // Change the document after the first negative observation, before returning its result.
    // A second attempt would now find the receipt, but zero permits only the first check.
    const checks: string[] = [];
    read.mockImplementation(async expression => {
      const result = await evaluate(expression);
      if (isDeepStrictEqual(result, misses[0])) {
        checks.push('missing');
        showReceipt(matching);
      } else if (isDeepStrictEqual(result, hits[0])) {
        checks.push('matching');
      }
      return result;
    });
    await probe(missing, false);
    expect(checks).toEqual(['missing']);
  });

  it.each([
    { limit: 'default', options: {}, arrives: 0 },
    { limit: 'default', options: {}, arrives: 9_500 },
    { limit: '600.5 ms', options: { [field]: 600.5 }, arrives: 100 },
    { limit: 'long', options: { [field]: timerLimit + 0.5 }, arrives: 100 },
    { limit: 'long', options: { [field]: timerLimit + 0.5 }, arrives: 10_100 },
  ])('observes a receipt at $arrives ms within the $limit limit', async ({ options, arrives }) => {
    const { call, showReceipt } = await tools(arrives === 0 ? pages.ready : '<p>Pending</p>');
    startClock();
    const reply = call(name, { ...args, ...options });
    const settled = observe(reply);
    if (arrives > 0) {
      await vi.advanceTimersByTimeAsync(arrives);
      expect(settled).not.toHaveBeenCalled();
      showReceipt('ready');
    }
    await vi.advanceTimersByTimeAsync(400);
    expect(settled).toHaveBeenCalledOnce();
    expectSuccess(await reply);
  });

  it.each([
    { label: 'late receipt', limit: 10_000, options: {}, late: true },
    { label: 'late receipt', limit: 600, options: { [field]: 600 }, late: true },
    { label: 'absent receipt', limit: 600.5, options: { [field]: 600.5 }, late: false },
  ])('times out for a $label at a limit of $limit ms', async ({ limit, options, late }) => {
    const { call, showReceipt } = await tools('<p>Pending</p>');
    startClock();
    const reply = call(name, { ...args, ...options });
    const settled = observe(reply);
    await vi.advanceTimersByTimeAsync(limit - 0.125);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1.125);
    if (late) showReceipt('ready');
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toHaveBeenCalledOnce();
    expectTimeout(await reply);
  });
});
