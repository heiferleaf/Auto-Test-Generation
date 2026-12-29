import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { runCli } from '../src/cli';
import { KernelSession } from '../src/session/kernel-session';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import type { Script, Step, StepProgressEvent } from '../src/types/step';

const draft = (...steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps });
const click = (id: string): Step => ({ id, source: 'agent', type: 'click', target: 'orders', locator: { testId: id } });
const group = (children: Step[]): Step => ({
  id: 'batch', source: 'agent', type: 'wait', control: { kind: 'sequence' }, children,
});
const failedBox = { x: 140, y: 32, width: 80, height: 30, visible: true, inViewport: true };

function workbench() {
  const actions: string[] = [];
  const progress: string[] = [];
  const starts: string[] = [];
  let selected = 'inbox';
  const unexpected = () => { throw new Error('Unexpected adapter operation'); };
  const adapter: KernelAdapter = {
    connect: async () => {}, disconnect: async () => {},
    getConnectionState: () => ({ connected: true }),
    listTargets: () => [{ id: 'inbox', type: 'page', title: '收件箱', isMain: true },
      { id: 'orders', type: 'page', title: '订单' }],
    selectTarget: id => { selected = id; },
    click: async locator => {
      actions.push(`${selected}:${locator.testId}`);
      if (locator.testId === 'confirm') throw new Error('提交被拒绝');
    },
    playback: (script, onStep, fromStepId) => {
      starts.push(script.steps[0].id);
      return runCli({ adapter, script, onStep, fromStepId });
    },
    screenshot: async () => Buffer.from(selected),
    locateVisual: async locator => locator.testId === 'confirm' ? { ...failedBox } : { ...failedBox, x: 0 },
    fill: unexpected, select: unexpected, hover: unexpected, query: unexpected,
    wait: unexpected, eval: unexpected, snapshot: unexpected,
    startRecording: unexpected, stopRecording: unexpected, startPick: unexpected, cancelPick: unexpected,
  };
  const announced: string[] = [];
  const session = new KernelSession(adapter, (event, payload) => {
    announced.push(event);
    if (event === 'step-progress') {
      const step = payload as StepProgressEvent;
      progress.push(`${step.stepId}:${step.status}`);
    }
  });
  return { session, actions, starts, progress, announced };
}

function summary(session: KernelSession) {
  const { run, mode } = session.state;
  // Include all executed IDs for the oracle while bounding the diagnostic on a broken run.
  const completed: string[] = [];
  for (const [id, status] of Object.entries(run?.steps ?? {})) {
    if (status === 'pass' || status === 'fail') completed.push(`${id}:${status}`);
    if (completed.length === 4) break;
  }
  return {
    mode, id: run?.id, status: run?.status, completed: completed.sort(),
    failure: run?.failure && { stepId: run.failure.stepId, target: run.failure.target, rect: run.failure.rect },
  };
}

async function exercise(width: number, invalid: boolean) {
  const { session, actions, progress, starts, announced } = workbench();
  try {
    const baseline = await session.playback(draft(click('previous')));
    const previous = structuredClone(session.state.run);
    const original = summary(session);
    const initialNotice = announced.includes('session-state');
    announced.length = 0;
    progress.length = 0;
    const children: Step[] = [];
    for (let index = 0; index < width - 2; index++) {
      children.push({ id: 'w' + index, type: 'wait', source: 'agent', params: { durationMs: 1 } });
    }
    // Start at the penultimate child in the valid case. An invalid last child must
    // block even a top-level action that precedes the group.
    children.push(click('open'), click(invalid ? 'confirm-order' : 'confirm'));
    const input = invalid ? draft(click('confirm-order'), group(children)) : draft(group(children), click('must-not-run'));
    const result = await session.playback(input, invalid ? undefined : 'open')
      .then(reply => ({ ok: reply.ok, failedStepId: reply.failedStepId, error: reply.error }),
        error => ({ ok: false, error: String(error) }));
    const outcome = {
      result, state: summary(session), preserved: invalid && isDeepStrictEqual(previous, structuredClone(session.state.run)),
      progress: progress.slice(0, 6), actions: actions.slice(0, 6), notices: announced.slice(0, 5),
    };
    const recovered = await session.playback(draft(click('next'))).catch(error => String(error));
    return { baseline, original, initialNotice, outcome, recovered, starts, actions: actions.slice(0, 6), next: summary(session) };
  } finally { session.dispose(); }
}

// Vitest's worker thread accepts larger groups than a stock Node process.
if (process.argv[2] === '--probe-wide-session') {
  const result = await exercise(131_072, process.argv[3] === 'invalid');
  process.stdout.write('\nSESSION-PROBE ' + JSON.stringify(result) + '\n');
} else {
  const { expect, it, onTestFinished } = await import('vitest');
  async function observe(size: string, invalid: boolean): Promise<Awaited<ReturnType<typeof exercise>>> {
    if (size === '小组') return exercise(3, invalid);
    const child = new AbortController();
    onTestFinished(() => child.abort());
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--import', 'tsx', fileURLToPath(import.meta.url), '--probe-wide-session', invalid ? 'invalid' : 'valid',
    ], { windowsHide: true, encoding: 'utf8', signal: child.signal });
    const line = stdout.split(/\r?\n/).find(value => value.startsWith('SESSION-PROBE '));
    if (!line) throw new Error('Missing session probe result');
    return JSON.parse(line.slice('SESSION-PROBE '.length));
  }

  function checkRecovery(observed: Awaited<ReturnType<typeof exercise>>) {
    const { baseline, initialNotice, original, outcome, next, recovered } = observed;
    expect(baseline).toMatchObject({ ok: true });
    expect(initialNotice).toBe(true);
    expect(original).toMatchObject({ status: 'passed', completed: ['previous:pass'] });
    for (const state of [original, outcome.state, next]) expect.soft(state.id).toMatch(/\S/);
    expect.soft(recovered).toMatchObject({ ok: true });
    expect.soft(next).toMatchObject({ mode: 'idle', status: 'passed', completed: ['next:pass'] });
    expect.soft(next.id).not.toEqual(original.id);
    expect.soft(next.id).not.toEqual(outcome.state.id);
    expect.soft(next.failure).toBeUndefined();
  }

  const sizes = ['小组', '普通 Node 进程中的 131072 项大组'];
  it.each(sizes)('%s从倒数第二项开始，定位到末项失败，释放会话并隔离下一稿结果', async size => {
    const observed = await observe(size, false);
    const { outcome, original, starts, actions } = observed;
    checkRecovery(observed);
    expect.soft(outcome.result).toMatchObject({ ok: false, failedStepId: 'confirm', error: expect.stringContaining('提交被拒绝') });
    expect.soft(outcome.state.id).not.toEqual(original.id);
    expect.soft(outcome.state).toMatchObject({
      mode: 'idle', status: 'failed', completed: ['confirm:fail', 'open:pass'],
      failure: { stepId: 'confirm', target: 'orders', rect: failedBox },
    });
    expect.soft(outcome.progress).toEqual(['open:running', 'open:pass', 'confirm:running', 'confirm:fail']);
    expect.soft(outcome.actions).toEqual(['orders:previous', 'orders:open', 'orders:confirm']);
    expect.soft(starts).toEqual(['previous', 'batch', 'next']);
    expect.soft(actions).toEqual(['orders:previous', 'orders:open', 'orders:confirm', 'orders:next']);
  });

  it.each(sizes)('%s尾项标识重复时整稿拒绝，无事件和前序操作，保留上次完整结果并接纳下一稿', async size => {
    const observed = await observe(size, true);
    const { outcome, original, starts, actions } = observed;
    checkRecovery(observed);
    expect.soft(outcome.result.ok).toBe(false);
    expect.soft(outcome.result.error).toMatch(/confirm-order/);
    expect.soft(outcome.result.error).toMatch(/重复|不唯一|冲突|duplicate|not unique|already (?:used|exists)/i);
    expect.soft(outcome.notices).toEqual([]);
    expect.soft(outcome.progress).toEqual([]);
    expect.soft(outcome.actions).toEqual(['orders:previous']);
    expect.soft(outcome.preserved).toBe(true);
    expect.soft(outcome.state).toEqual(original);
    expect.soft(starts).toEqual(['previous', 'next']);
    expect.soft(actions).toEqual(['orders:previous', 'orders:next']);
  });
}
