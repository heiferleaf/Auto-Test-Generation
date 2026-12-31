import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import type { Script, Step } from '../src/types/step';
import { runScript } from '../src/executor/executor';
import { runAssertion } from '../src/executor/assert';
import { runCli } from '../src/cli';
import { isAtomicGroup } from '../src/editor/editor';
import { buildCfgGraph } from '../src/ui/cfg-view';

function fixture() {
  const calls: string[] = [];
  let current = 'main';
  let submissions = 0;
  const adapter: CdpAdapter = {
    async connect() {}, async disconnect() {}, listTargets: () => [],
    selectTarget(id) { current = id; calls.push(`target:${id}`); },
    async click() { submissions += 1; calls.push('click'); },
    async fill() {}, async select() {}, async hover() {},
    async wait(opts) { calls.push('wait'); if (opts.durationMs === undefined && opts.text === undefined) throw new Error('missing wait condition'); },
    async eval() { return submissions > 0; },
    async snapshot() { return []; },
    async query() { calls.push(`query:${current}`); return submissions > 0 ? {} : null; },
  };
  return { adapter, calls, submissions: () => submissions, current: () => current };
}
const script = (steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps });
const click = (id: string, patch: Partial<Step> = {}): Step => ({ id, type: 'click', source: 'agent', locator: { testId: 'submit' }, ...patch });
const sequence = (id: string, children: Step[]): Step => ({ id, type: 'wait', source: 'manual', control: { kind: 'sequence' }, children });

function startWaitClock() {
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
}

afterEach(() => { vi.useRealTimers(); });

describe('non-idempotent action and observation contract', () => {
  it('submits once before checking its postcondition', async () => {
    const f = fixture();
    await runScript(f.adapter, script([click('submit', { expect: { kind: 'exists', locator: { testId: 'receipt' } } })]));
    expect(f.submissions()).toBe(1);
    expect(f.calls).toEqual(['click', 'query:main']);
  });

  it('does not retry a submitted action when its expectation fails', async () => {
    const f = fixture();
    f.adapter.query = async () => null;
    await expect(runScript(f.adapter, script([
      click('submit', { expect: { kind: 'exists', locator: { testId: 'receipt' } } }), click('must-not-run'),
    ]))).rejects.toMatchObject({ stepId: 'submit' });
    expect(f.submissions()).toBe(1);
  });

  it('read-only wait polls the result without submitting again', async () => {
    startWaitClock();
    const f = fixture();
    let observations = 0;
    f.adapter.query = async () => { observations += 1; return observations >= 3 ? {} : null; };
    const done = runScript(f.adapter, script([
      click('submit'), { id: 'receipt', type: 'waitUntil', source: 'agent', params: {
        timeoutMs: 1000, assertion: { kind: 'exists', locator: { testId: 'receipt' } },
      } },
    ]));
    await vi.runAllTimersAsync();
    await done;
    expect(observations).toBe(3);
    expect(f.submissions()).toBe(1);
  });

  it.each([
    { name: 'omitted', timeout: {}, effective: 10_000 },
    { name: 'explicit', timeout: { timeoutMs: 5000 }, effective: 5000 },
  ])('enforces the $name waiting window against a condition that stays false', async ({ timeout, effective }) => {
    startWaitClock();
    const f = fixture();
    let state = 'waiting';
    const done = runCli({ adapter: f.adapter, script: script([{
      id: 'wait-for-receipt', type: 'waitUntil', source: 'agent',
      params: { ...timeout, assertion: { kind: 'exists', locator: { testId: 'receipt' } } },
    }, click('after-receipt')]) }).then(result => { state = 'finished'; return result; });
    await vi.advanceTimersByTimeAsync(effective - 1);
    expect(f.calls).toContain('query:main');
    expect(state).toBe('waiting');
    await vi.advanceTimersByTimeAsync(201);
    expect(state).toBe('finished');
    await expect(done).resolves.toMatchObject({ ok: false, failedStepId: 'wait-for-receipt' });
    expect(f.submissions()).toBe(0);
  });

  it('reports missing target with its step id and never dispatches the action', async () => {
    const f = fixture();
    f.adapter.selectTarget = () => { throw new Error('target disappeared'); };
    const result = await runCli({ adapter: f.adapter, script: script([click('submit', { target: 'gone' })]) });
    expect(result).toMatchObject({ ok: false, failedStepId: 'submit' });
    expect(f.submissions()).toBe(0);
  });

  it('honours assertion waitMs before reading the result', async () => {
    startWaitClock();
    const f = fixture();
    const read = vi.fn(async () => true);
    f.adapter.readExpression = read;
    const done = runAssertion(f.adapter, { kind: 'expr', value: 'true', waitMs: 100 });
    await vi.advanceTimersByTimeAsync(99);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(done).resolves.toEqual({ passed: true });
    expect(read).toHaveBeenCalledOnce();
  });
});

describe('control-flow target and empty branch contract', () => {
  it('evaluates an if condition in the group target', async () => {
    const f = fixture();
    f.adapter.query = async () => f.current() === 'nested' ? {} : null;
    await runScript(f.adapter, script([{
      id: 'choose', type: 'wait', source: 'agent', target: 'nested',
      control: { kind: 'if', condition: { kind: 'exists', locator: { testId: 'receipt' } } },
      children: [click('then'), sequence('else', [])],
    }]));
    expect(f.calls[0]).toBe('target:nested');
    expect(f.submissions()).toBe(1);
  });

  it('does not execute an empty Else as a wait leaf', async () => {
    const f = fixture();
    await runScript(f.adapter, script([{
      id: 'choose', type: 'wait', source: 'agent',
      control: { kind: 'if', condition: { kind: 'exists', locator: { testId: 'absent' } } },
      children: [click('then'), sequence('else', [])],
    }]));
    expect(f.calls).toEqual(['query:main']);
    expect(f.submissions()).toBe(0);
  });

  it('preserves the failing child id instead of blaming its parent if', async () => {
    const f = fixture();
    f.adapter.click = async () => { throw new Error('real click failed'); };
    f.adapter.readExpression = async code => code === 'true';
    await expect(runScript(f.adapter, script([{
      id: 'choose', type: 'wait', source: 'agent', control: { kind: 'if', condition: { kind: 'expr', value: 'true' } }, children: [click('child')],
    }]))).rejects.toMatchObject({ stepId: 'child' });
  });

  it('keeps an atomic sequence action without a children array executable', async () => {
    const f = fixture();
    await runScript(f.adapter, script([click('atomic', { control: { kind: 'sequence' } })]));
    expect(f.submissions()).toBe(1);
  });

  it('treats an explicitly empty sequence container as zero actions', async () => {
    const f = fixture();
    await runScript(f.adapter, script([sequence('empty', [])]));
    expect(f.calls).toEqual([]);
  });

  it('uses the same empty-container interpretation in the editor and CFG', () => {
    const empty = sequence('empty', []);
    expect(isAtomicGroup(empty)).toBe(false);
    expect(buildCfgGraph(script([empty])).nodes[0].isLeaf).toBe(false);
  });
});
