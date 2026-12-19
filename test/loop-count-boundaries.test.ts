import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { createMcpServer } from '../src/mcp/server';
import type { Assertion, Script, Step } from '../src/types/step';

const pending: Assertion = { kind: 'exists', locator: { css: '#pending' } };
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const draft = (...steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: 'Inbox' }, steps });
function loop(loopCount?: number, condition?: Assertion, ...children: Step[]): Step {
  return { id: 'batch', type: 'repeat', source: 'agent', control: { kind: 'while', loopCount, condition }, children };
}

async function connect() {
  const effects: string[] = [];
  const answers: (boolean | Error)[] = [];
  const unexpected = () => { throw new Error('Unexpected adapter call'); };
  const adapter: CdpAdapter = {
    async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget: unexpected,
    async click(locator) {
      effects.push(locator.css!);
      // Stop immediately if preflight lets the first write through.
      if (locator.css !== '#finish') throw new Error('Unexpected write');
    },
    async query(locator) {
      effects.push('read ' + locator.css);
      const answer = answers.shift();
      if (answer === undefined) throw new Error('Unexpected extra condition read');
      if (answer instanceof Error) throw answer;
      return answer ? {} : null;
    },
    fill: unexpected, hover: unexpected, select: unexpected, wait: unexpected, snapshot: unexpected, eval: unexpected,
  };
  const server = createMcpServer({
    adapter, loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
  });
  const client = new Client({ name: 'loop-count', version: '1' });
  onTestFinished(async () => { await Promise.all([client.close(), server.close()]); });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  async function execute(script: Script) {
    const result = await call('actions.execute_steps', { script, includeTrace: true });
    const part = Array.isArray(result.content) && result.content[0];
    if (part?.type !== 'text' || result.isError) throw new Error(part?.text ?? 'Missing MCP response');
    return JSON.parse(part.text);
  }
  return { effects, answers, call, execute };
}

describe('UC-09 loop count boundaries', () => {
  it.each([
    { count: Number.MAX_SAFE_INTEGER + 1, nested: false },
    { count: 2 ** 54, nested: true },
    { count: -1, nested: true },
    { count: 1.5, nested: false },
  ])('rejects $count on import and before any write (nested=$nested)', async ({ count, nested }) => {
    const { call, effects, answers } = await connect();
    if (nested) answers.push(true);
    const invalid = loop(count, nested ? pending : undefined, click('submit'));
    const later: Step = nested ? {
      id: 'route', source: 'agent', type: 'assert', control: { kind: 'if', condition: pending },
      children: [click('chosen'), invalid],
    } : invalid;
    const script = draft(click('begin'), later);
    for (const reply of [
      await call('script.import', { json: JSON.stringify(script) }),
      await call('actions.execute_steps', { script }),
    ]) {
      expect.soft(reply.isError).toBe(true);
      expect.soft(JSON.stringify(reply.content)).toMatch(/loopCount|循环次数/);
    }
    expect(effects).toEqual([]);
  });

  it('continues immediately after an empty fixed loop at the safe integer limit', () => {
    // A stuck loop can starve timers in its own event loop. Node enforces the timeout from outside.
    const script = draft(click('begin'), loop(Number.MAX_SAFE_INTEGER), click('finish'));
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
      import { runScript } from './src/executor/executor.ts';
      import { importScript } from './src/script/io.ts';
      const script = importScript(process.argv[1]);
      const adapter = { async click(locator) { console.log(locator.css); } };
      await runScript(adapter, script);
      console.log('complete');
    `, JSON.stringify(script)], { encoding: 'utf8', windowsHide: true, timeout: 5_000, killSignal: 'SIGKILL' });
    expect(child.stdout.trim().split(/\r?\n/), child.stderr || child.error?.message).toEqual(['#begin', '#finish', 'complete']);
    expect(child.status).toBe(0);
  }, 10_000);

  it.each([
    { count: 4, decisions: [true, false] },
    { count: 2, decisions: [true, true] },
    { count: 0, decisions: [] },
    { count: undefined, decisions: [true] },
  ])('evaluates the empty conditional body up to $count or first false', async ({ count, decisions }) => {
    const { answers, effects, execute } = await connect();
    answers.push(...decisions);
    const result = await execute(draft(loop(count, pending), click('finish')));
    expect(effects).toEqual([...decisions.map(() => 'read #pending'), '#finish']);
    expect(result.ok).toBe(true);
    expect(result.trace.events).toEqual([
      ...decisions.map(decision => ({ stepId: 'batch', status: 'pass', decision })),
      { stepId: 'finish', status: 'pass' },
    ]);
  });

  it('stops before the following action on a failed read even with no children', async () => {
    const { answers, effects, execute } = await connect();
    answers.push(true, new Error('Inbox disconnected'));
    const result = await execute(draft(loop(3, pending), click('finish')));
    expect(effects).toEqual(['read #pending', 'read #pending']);
    expect(result).toMatchObject({
      ok: false, failedStepId: 'batch', error: expect.stringContaining('Inbox disconnected'),
    });
    expect(result.trace.events).toEqual([
      { stepId: 'batch', status: 'pass', decision: true }, { stepId: 'batch', status: 'fail' },
    ]);
  });
});
