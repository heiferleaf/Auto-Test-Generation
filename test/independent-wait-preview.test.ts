// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import type { SessionSnapshot } from '../src/session/shared-state';
import type { RunResult, RunProgress } from '../src/types/run';
import type { Script } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('shows a passed timer without a screenshot as executed in the selected step preview', async () => {
  const app = await bootAppFixture();
  const draft: Script = {
    schema: 'electron-auto-test/step/v2', app: { name: 'Queue' },
    steps: [{ id: 'pause', type: 'wait', source: 'agent', params: { durationMs: 1 } }],
  };
  app.state.screenshotBase64 = '';
  await app.load(draft);
  let release!: () => void;
  app.state.playbackGate = new Promise(resolve => { release = resolve; });
  const snapshot: SessionSnapshot = {
    sessionId: 'queue', revision: 1, connected: true, targets: [{ id: 'main', type: 'page', title: 'Queue' }],
    script: draft, mode: 'running', run: { id: 'run-1', kind: 'script', status: 'running', steps: {} },
  };
  const unexpected = () => { throw new Error('A timer should not access page content'); };
  const adapter: CdpAdapter = {
    connect: async () => {}, disconnect: async () => {}, listTargets: () => [], selectTarget: unexpected,
    query: unexpected, click: unexpected, fill: unexpected, select: unexpected, hover: unexpected,
    eval: unexpected, snapshot: unexpected,
    wait: ({ durationMs }) => new Promise(resolve => setTimeout(resolve, durationMs)),
  };
  try {
    // Drive the real button, then deliver the CLI progress and terminal result as the workbench socket would.
    const script = await app.runPayload();
    expect(script.steps).toEqual(draft.steps);
    app.session(snapshot);
    const result = await runCli({
      script, adapter, onStep: (stepId, status) => {
        snapshot.run!.steps[stepId] = status;
        app.progress({ runId: snapshot.run!.id, stepId, status });
      },
    });
    expect(result.ok).toBe(true);
    expect(snapshot.run!.steps).toEqual({ pause: 'pass' });
    app.session({ ...snapshot, revision: 2, mode: 'idle', run: { ...snapshot.run, result, status: 'passed' } });
  } finally {
    release();
  }
  await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(false));
  const selected = () => document.querySelector<HTMLElement>('[data-cfg-node="pause"]')!;
  selected().click();
  const preview = document.querySelector('[data-preview-status="pass"]')?.textContent;
  expect(preview).toContain('通过');
  expect(preview).not.toMatch(/未运行|未执行/);
  const label = selected().textContent;
  expect(label).toMatch(/等待\s*1\s*ms/);
  expect(label).toContain('通过');
  expect(label).not.toMatch(/未运行|未执行/);
});

const timer = (id: string) => ({ id, type: 'wait', source: 'agent', params: { durationMs: 250 } } as const);
const card = (id: string) => document.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`)!;
const frame = (id: string) => document.querySelector(`[data-stage][data-preview-step="${id}"] [data-frame]`)?.textContent;

function expectTimerWithoutImage() {
  expect(document.querySelector('[data-stage] img')).toBeNull();
  // Both a generic missing image and a timer-specific explanation are accurate while the step executes.
  expect.soft(frame('pause')).toMatch(/暂无截图|无界面配图/);
  expect.soft(frame('pause')).not.toMatch(/未运行|未执行/);
}

function expectPending(id: string) {
  const node = card(id);
  expect.soft(node.dataset.cfgStatus).toBe('pending');
  expect.soft(node.querySelector('[data-cfg-status-label]')?.textContent).toBe('未执行');
  expect.soft(node.dataset.cfgShot).toBe('none');
  expect.soft(node.querySelector('[data-cfg-shot-hint]')?.textContent).toBe('未运行，暂无截图');
}

// Hold the RPC response so the final session render cannot hide an incorrect in-flight label.
async function duringPlayback(
  steps: Script['steps'], result: RunResult,
  observe: (progress: (stepId: string, status: RunProgress[string]) => void) => void,
) {
  const app = await bootAppFixture();
  app.state.screenshotBase64 = '';
  await app.load({ schema: 'electron-auto-test/step/v2', app: { name: 'Queue' }, steps });
  let release!: () => void;
  app.state.playbackGate = new Promise(resolve => { release = resolve; });
  app.state.playbackResult = result;
  try {
    const script = await app.runPayload();
    expect(script.steps).toEqual(steps);
    const run = { id: 'queue-run', kind: 'script' as const, steps: {} as RunProgress };
    const session = { sessionId: 'queue', connected: true, targets: [{ id: 'main', type: 'page', title: 'Queue' }], script };
    app.session({ ...session, revision: 1, mode: 'running', run: { ...run, status: 'running' } });
    observe((stepId, status) => {
      run.steps[stepId] = status;
      app.progress({ runId: run.id, stepId, status });
    });
    app.session({ ...session, revision: 2, mode: 'idle', run: { ...run, result, status: result.ok ? 'passed' : 'failed' } });
  } finally { release(); }
  await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(false));
  expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(1);
}

it('keeps the current timer and its empty preview consistent before the run finishes', async () => {
  await duringPlayback([timer('pause')], { ok: true }, progress => {
    expectPending('pause');
    progress('pause', 'running');
    expect(card('pause').dataset.cfgStatus).toBe('running');
    expect(document.querySelector('[data-preview-status="running"]')?.textContent).toContain('执行中');
    expectTimerWithoutImage();
    progress('pause', 'pass');
    expect(document.querySelector('[data-preview-status="pass"]')?.textContent).toContain('通过');
    expectTimerWithoutImage();
  });
  card('pause').querySelector<HTMLElement>('[data-locator-text]')!.click();
  expectTimerWithoutImage();
});

it.each(['pass', 'fail'] as const)('keeps unvisited branch cards untouched when the condition reports %s', async status => {
  const steps: Script['steps'] = [{
    id: 'gate', type: 'assert', source: 'agent',
    control: { kind: 'if', condition: { kind: 'exists', locator: { css: '#receipt' } } },
    children: [timer('then'), timer('else')],
  }];
  const result = status === 'pass' ? { ok: true } : { ok: false, failedStepId: 'gate', error: 'Cannot read receipt' };
  await duringPlayback(steps, result, progress => {
    progress('gate', 'running');
    expect(card('gate').dataset.cfgStatus).toBe('running');
    expectPending('then');
    expectPending('else');
    progress('gate', status);
    expect(card('gate').dataset.cfgStatus).toBe(status);
    expectPending('then');
    expectPending('else');
    if (status === 'pass') {
      // A successful condition read may select Else. It cannot prove that Then executed.
      progress('else', 'running');
      progress('else', 'pass');
      expect(card('else').querySelector('[data-cfg-status-label]')?.textContent).toContain('通过');
    }
  });
  expectPending('then');
  card('then').querySelector<HTMLElement>('[data-locator-text]')!.click();
  expect(document.querySelector('[data-preview-status="pending"]')?.textContent).toContain('未执行');
  expect(frame('then')).toBe('未运行，暂无截图');
});
