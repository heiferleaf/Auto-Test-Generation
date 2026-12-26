import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Script, Step } from '../src/types/step';
import type { runCli as RunCli } from '../src/cli';
import { bounded, ContextFixture, evidence, gate, sourceModule } from './helpers/independent-default-operation-context';

const { runCli } = await import(/* @vite-ignore */ sourceModule('src/cli.ts')) as { runCli: typeof RunCli };
const fixtures: ContextFixture[] = [];
const script = (...steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v1', app: { name: 'Independent default context' }, steps });
const click = (id: string, target?: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#manage' }, ...(target === undefined ? {} : { target }) });
const fixture = async (options: { noMain?: boolean } = {}) => { const f = new ContextFixture(); fixtures.push(f); return f.start(options); };
const decodeShot = (shot?: string) => shot ? Buffer.from(shot.replace(/^data:image\/png;base64,/, ''), 'base64').toString() : undefined;

afterEach(async () => {
  for (const f of fixtures.splice(0).reverse()) await f.stop();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe('independent default operation context public behavior', () => {
  it('DOC-01 observation of hidden webview never becomes the next root run default', async () => {
    const f = await fixture();
    const mainSnapshot = await f.observe('A');
    const hiddenSnapshot = await f.observe('B');
    const first = await f.session.playback(script(click('manage-one')));
    const firstCounts = f.counts();
    const firstShot = decodeShot(f.shots()['manage-one']);
    await f.observe('B');
    const second = await f.session.playback(script(click('manage-two')));
    evidence('DOC-01', { mainSnapshot, hiddenSnapshot, first, firstCounts, firstShot, second, counts: f.counts(), shot: decodeShot(f.shots()['manage-two']), trace: f.trace });
    expect.soft(mainSnapshot.some(n => n.text === 'Manage')).toBe(true);
    expect.soft(hiddenSnapshot.some(n => n.text === 'Manage')).toBe(true);
    expect.soft(first).toMatchObject({ ok: true });
    expect.soft(firstCounts).toEqual({ A: 1, B: 0 });
    expect.soft(firstShot).toBe('capture:A:count=0');
    expect.soft(second).toMatchObject({ ok: true });
    expect.soft(f.counts()).toEqual({ A: 2, B: 0 });
    expect.soft(decodeShot(f.shots()['manage-two'])).toBe('capture:A:count=1');
  });

  it('DOC-02 explicit leaf and if targets are local and fromStepId starts at the run default', async () => {
    const f = await fixture();
    const branch: Step = { id: 'branch', type: 'eval', source: 'agent', target: 'B', control: { kind: 'if', condition: { kind: 'titleIs', value: 'B' } }, children: [
      { id: 'then', type: 'eval', source: 'agent', control: { kind: 'sequence' }, children: [click('branch-child')] },
    ] };
    const first = await f.session.playback(script(click('explicit-B', 'B'), click('omitted-after-B'), branch));
    const firstCounts = f.counts();
    const unsupportedWebviewShot = f.shots()['explicit-B'];
    await f.observe('B');
    const from = await f.session.playback(script(click('skipped-B', 'B'), click('from-omitted')), 'from-omitted');
    const businesses = f.trace.filter(event => event.operation === 'business-click');
    evidence('DOC-02', { first, firstCounts, unsupportedWebviewShot, from, counts: f.counts(), businesses, trace: f.trace });
    expect.soft(first).toMatchObject({ ok: true });
    expect.soft(firstCounts).toEqual({ A: 2, B: 1 });
    expect.soft(unsupportedWebviewShot).toBeUndefined();
    expect.soft(from).toMatchObject({ ok: true });
    expect.soft(f.counts()).toEqual({ A: 3, B: 1 });
    expect.soft(businesses.map(event => event.object)).toEqual(['B', 'A', 'A', 'A']);
    expect.soft(f.trace.filter(event => event.operation === 'evaluate' && event.detail?.includes('(document.title)')).map(event => event.object)).toEqual(['B']);
  });

  it('DOC-03 an operation retains its object through external observation, expect, polling and failure capture', async () => {
    const f = await fixture();
    const actionGate = gate(); f.clickGate = actionGate;
    const action = f.session.playback(script({ ...click('postcondition', 'A'), expect: { kind: 'titleIs', value: 'A' } }));
    await bounded(actionGate.entered, 'action dispatched');
    try { await f.observe('B'); } finally { actionGate.release(); }
    const actionResult = await action;
    const actionShot = decodeShot(f.shots().postcondition);

    f.a.window.ready = false;
    const pollGate = gate(); f.readExpressionGate = pollGate;
    const polling = f.session.playback(script({ id: 'polling', type: 'waitUntil', target: 'A', source: 'agent', params: { timeoutMs: 1000, assertion: { kind: 'expr', value: 'window.ready' } } }));
    await bounded(pollGate.entered, 'first condition read');
    try { await f.observe('B'); f.a.window.ready = true; } finally { pollGate.release(); }
    const pollingResult = await polling;
    const pollingShot = decodeShot(f.shots().polling);

    await f.observe('A');
    const failureGate = gate(); f.clickGate = failureGate;
    const failing = f.session.playback(script({ ...click('failed-expect'), expect: { kind: 'titleIs', value: 'Never this title' } }));
    await bounded(failureGate.entered, 'failing action dispatched');
    try { await f.observe('B'); } finally { failureGate.release(); }
    const failureResult = await failing;
    const failureShot = decodeShot(f.session.state.run?.failure?.pngBase64);
    const conditionReads = f.trace.filter(event => event.operation === 'evaluate' && (event.detail?.includes('(document.title)') || event.detail?.includes('window.ready')));
    const guardedReads = f.trace.filter(event => event.operation === 'read-expression' && event.detail?.includes('window.ready'));
    evidence('DOC-03', { actionResult, actionShot, pollingResult, pollingShot, failureResult, failureShot, counts: f.counts(), conditionReads, trace: f.trace });
    expect.soft(actionResult).toMatchObject({ ok: true });
    expect.soft(actionShot).toBe('capture:A:count=0');
    expect.soft(pollingResult).toMatchObject({ ok: true });
    expect.soft(pollingShot).toBe('capture:A:count=1');
    expect.soft(failureResult).toMatchObject({ ok: false, failedStepId: 'failed-expect' });
    expect.soft(failureShot).toBe('capture:A:count=2');
    expect.soft(f.counts()).toEqual({ A: 2, B: 0 });
    expect.soft(conditionReads.every(event => event.object === 'A')).toBe(true);
    expect.soft(guardedReads.length).toBeGreaterThanOrEqual(2);
    expect.soft(guardedReads.map(event => event.detail)).toEqual(conditionReads.filter(event => event.detail?.includes('window.ready')).map(event => event.detail));
  });

  it('DOC-04 a missing explicit target fails before dispatch and does not borrow main evidence', async () => {
    const f = await fixture();
    const result = await f.session.playback(script(click('missing', 'gone')));
    evidence('DOC-04', { result, counts: f.counts(), failure: f.session.state.run?.failure, trace: f.trace });
    expect(result).toMatchObject({ ok: false, failedStepId: 'missing' });
    expect(f.counts()).toEqual({ A: 0, B: 0 });
    expect(f.trace.some(event => event.operation === 'screenshot')).toBe(false);
    expect(f.session.state.run?.failure?.pngBase64).toBeUndefined();
  });

  it('DOC-05 the root lease excludes a second CLI run until failure evidence completes', async () => {
    const f = await fixture();
    const captureGate = gate();
    const capture = f.adapter.captureRunScene.bind(f.adapter);
    vi.spyOn(f.adapter, 'captureRunScene').mockImplementation(async options => {
      // Stall the failure observation after the action, independently of the pre-click photo.
      if (f.counts().A === 1) f.captureGate = captureGate;
      return capture(options);
    });
    const pending = f.session.playback(script({ ...click('first', 'A'), expect: { kind: 'titleIs', value: 'impossible' } }));
    await bounded(captureGate.entered, 'failure screenshot entered');
    let second: unknown;
    try { second = await runCli({ adapter: f.adapter, script: script(click('second', 'A')) }); }
    catch (error) { second = { code: (error as { code?: string }).code, message: String(error) }; }
    const countsWhileCapturePending = f.counts();
    captureGate.release();
    const first = await pending;
    const third = await runCli({ adapter: f.adapter, script: script(click('third', 'A')) });
    evidence('DOC-05', { first, second, countsWhileCapturePending, third, counts: f.counts(), trace: f.trace });
    expect.soft(second).toMatchObject({ code: 'SESSION_BUSY' });
    expect.soft(countsWhileCapturePending).toEqual({ A: 1, B: 0 });
    expect.soft(first).toMatchObject({ ok: false, failedStepId: 'first' });
    expect.soft(third).toMatchObject({ ok: true });
    expect.soft(f.counts()).toEqual({ A: 2, B: 0 });
  });

  it('DOC-06 explicit-only scripts and pure timers need no default, but omitted business actions do', async () => {
    const f = await fixture({ noMain: true });
    const screenshots = vi.spyOn(f.adapter, 'screenshot');
    // Count target requests at both image boundaries; a pure timer must call neither.
    const clickScenes = vi.spyOn(f.adapter, 'captureClickScene');
    const loaded = script(click('explicit-one', 'B'), { id: 'timer', type: 'wait', source: 'agent', params: { durationMs: 1 } }, click('explicit-two', 'B'));
    const explicit = await f.session.playback(loaded);
    const explicitCounts = f.counts();
    const explicitRun = structuredClone(f.session.state.run);
    const timerShot = f.shots().timer;
    const explicitScreenshotRequests = [
      ...screenshots.mock.calls.map(call => call[0]?.target),
      ...clickScenes.mock.calls.map(call => call[1]),
    ];
    const timerStart = f.trace.findIndex(event => event.operation === 'step-progress' && event.detail === 'timer:running');
    const timerPass = f.trace.findIndex(event => event.operation === 'step-progress' && event.detail === 'timer:pass');
    const timerRendererReads = f.trace.slice(timerStart + 1, timerPass).filter(event => event.operation === 'evaluate');
    screenshots.mockClear();
    clickScenes.mockClear();
    const onlyTimer = await f.session.playback(script({ id: 'only-timer', type: 'wait', source: 'agent', params: { durationMs: 1 } }));
    const onlyTimerCaptureRequests = screenshots.mock.calls.length + clickScenes.mock.calls.length;
    const onlyTimerRun = structuredClone(f.session.state.run);
    const omitted = await f.session.playback(script(click('needs-default')));
    evidence('DOC-06', { explicit, explicitCounts, explicitRun, timerShot, explicitScreenshotRequests, timerRendererReads, onlyTimer, onlyTimerCaptureRequests, onlyTimerRun, omitted, counts: f.counts(), failure: f.session.state.run?.failure, trace: f.trace });
    expect.soft(explicit).toMatchObject({ ok: true });
    expect.soft(explicitCounts).toEqual({ A: 0, B: 2 });
    expect.soft(timerShot).toBeUndefined();
    expect.soft(explicitRun?.error ?? '').not.toMatch(/timer/);
    expect.soft(explicitScreenshotRequests).toEqual(['B', 'B']);
    expect.soft(timerStart).toBeGreaterThanOrEqual(0);
    expect.soft(timerPass).toBeGreaterThan(timerStart);
    expect.soft(timerRendererReads).toEqual([]);
    expect.soft(onlyTimer).toMatchObject({ ok: true });
    expect.soft(onlyTimerCaptureRequests).toBe(0);
    expect.soft(onlyTimerRun?.error).toBeUndefined();
    expect.soft(omitted).toMatchObject({ ok: false, failedStepId: 'needs-default' });
    expect.soft(f.counts()).toEqual({ A: 0, B: 2 });
    expect.soft(f.session.state.run?.failure?.pngBase64).toBeUndefined();
  });
});
