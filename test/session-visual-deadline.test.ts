import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import { KernelSession } from '../src/session/kernel-session';
import type { Locator, Script, StepProgressEvent } from '../src/types/step';

const png = (name: string) => readFileSync('test/fixtures/independent-png/' + name + '.png');
const previous = png('red-1x2-stored'), late = png('red-half-alpha-2x1');
const preview = ['red-2x1-stored', 'red-palette-2x1', 'red-rgb-2x1'].map(png);
const fresh = ['red-2x1-deflated', 'red-2x1-metadata', 'blue-2x1-stored'].map(png);
const image = (bytes: Buffer) => 'data:image/png;base64,' + bytes.toString('base64');
const target = 'invoices';
const locator = { testId: 'queue' };
const draft = (): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: 'Invoices' }, shots: { scan: image(previous) },
  steps: [
    { id: 'scan', type: 'snapshot', source: 'agent', target, locator: { ...locator } },
    { id: 'next', type: 'click', source: 'agent', target, locator: { testId: 'submit' } },
  ],
});

type Stage = 'preview' | 'read' | 'success' | 'failure';
const unavailable = 'Invoice queue is no longer visible';

it.each(['preview', 'success', 'failure', 'read'] as const)(
  'releases the run with a stalled %s, bounds outstanding work and discards late evidence', async fault => {
    const actions: string[] = [];
    const progress: (StepProgressEvent & { runId: string })[] = [];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let blocked = true, requests = 0, current = target, round = -1;
    let stage: Stage = 'preview';
    async function stall(operation: Stage) {
      if (!blocked || fault !== operation) return false;
      requests++;
      await pending;
      return true;
    }
    // Classify the image by actual device state, independent of which camera
    // method the session uses. A preview can never stand in for the saved shot.
    async function capture(options?: { highlight?: Locator }) {
      const at = stage;
      // A refused repeat read can still produce a plain failure image without
      // entering snapshotRegion. Only the requested preview carries a highlight.
      const frame = at === 'preview' && options?.highlight ? preview[round] : fresh[round];
      if (at !== 'read' && await stall(at)) return late;
      return frame;
    }
    const unexpected = (): never => { actions.push('unexpected'); throw new Error('Unexpected operation'); };
    const adapter: KernelAdapter = {
      async connect() {}, async disconnect() {}, getConnectionState: () => ({ connected: true, connectedPort: 9234 }),
      listTargets: () => [{ id: target, title: 'Invoices', type: 'page', isMain: true }],
      selectTarget(id) { current = id; },
      async snapshotRegion(id, clue) {
        actions.push('read ' + (id ?? current) + '/' + clue.testId);
        stage = 'read';
        await stall('read');
        if (blocked && fault === 'failure') { stage = 'failure'; throw new Error(unavailable); }
        stage = 'success';
        return [{ testId: 'invoice-417' }];
      },
      async click(clue) { actions.push('click ' + current + '/' + clue.testId); },
      screenshot: capture, captureRunScene: capture, captureClickScene: async () => preview[round],
      locateVisual: async () => ({ x: 0, y: 0, width: 1, height: 1, visible: true, inViewport: true }),
      playback: (script, onStep, fromStepId) => runCli({ adapter, script, onStep, fromStepId }),
      snapshot: unexpected, query: unexpected, eval: unexpected, fill: unexpected, select: unexpected,
      hover: unexpected, wait: unexpected, startRecording: unexpected, stopRecording: unexpected,
      startPick: unexpected, cancelPick: unexpected,
    };
    const session = new KernelSession(adapter, (event, data) => {
      if (event === 'step-progress') progress.push(structuredClone(data as typeof progress[number]));
    });
    const read = 'read invoices/queue', submit = 'click invoices/submit';
    const start = () => {
      round++;
      stage = 'preview';
      const settled = vi.fn();
      const plan = new Map([['scan', { target, highlight: { ...locator } }]]);
      void session.playback(draft(), undefined, 'script', false, plan)
        .then(settled, error => settled({ rejected: String(error) }));
      return settled;
    };
    const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      const passed = fault === 'preview' || fault === 'success';
      const expected: string[] = [];
      const runs = new Set<string>();
      for (let attempt = 0; attempt < 2; attempt++) {
        const done = start();
        if (!attempt) {
          await tick(4999);
          expect(requests).toBe(1);
          expect(done).not.toHaveBeenCalled();
          await tick(1);
        } else await tick(5000);
        expect(done).toHaveBeenCalledTimes(1);
        expect(requests).toBe(1);
        const { run, mode, script } = session.state;
        expect(mode).toBe('idle');
        expect(run?.id).toMatch(/\S/);
        runs.add(run!.id);
        expect(runs.size).toBe(attempt + 1);
        if (!attempt || fault !== 'read') expected.push(read);
        if (passed) expected.push(submit);
        expect(actions).toEqual(expected);
        if (passed) {
          expect(done).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
          expect(run).toMatchObject({ status: 'passed', steps: { scan: 'pass', next: 'pass' } });
          if (fault === 'success' || !script?.shots?.scan) {
            expect(script?.shots?.scan).toBeUndefined();
            expect(run?.error).toContain('scan');
            expect(run?.error).toMatch(/配图|截图|缺图|image|shot/i);
          } else expect(script.shots.scan).toBe(image(fresh[attempt]));
        } else {
          const cause = fault === 'failure' ? expect.stringContaining(unavailable)
            : expect.stringMatching(/超时|时限|未回复|未返回|未结束|未完成|等待|仍在|timeout|timed out|pending|deadline/i);
          expect(done).toHaveBeenCalledWith(expect.objectContaining({ ok: false, failedStepId: 'scan', error: cause }));
          expect(run).toMatchObject({ status: 'failed', steps: { scan: 'fail' } });
          if (fault === 'failure') {
            expect(script?.shots?.scan).toBeUndefined();
            expect(run?.failure?.pngBase64).toBeFalsy();
            const notice = [run?.error, run?.failure?.error].join(' ');
            expect(notice).toMatch(/截图|配图|取像|图像|画面|缺图|image|shot|capture/i);
            expect(notice).toMatch(/超时|时限|失败|无法|未能|未取得|未完成|不可用|未返回|未回复|未结束|仍在|timeout|timed out|deadline|failed|pending|unavailable/i);
          } else {
            const scene = run?.failure?.pngBase64;
            if (scene) expect(scene).toBe(fresh[attempt].toString('base64'));
            if (script?.shots?.scan !== undefined) {
              expect(script.shots.scan).toBe(image(fresh[attempt]));
              expect(scene).toBe(fresh[attempt].toString('base64'));
            }
          }
        }
      }
      const before = structuredClone([session.state, progress]);
      blocked = false;
      release();
      await tick(10_001);
      expect([session.state, progress]).toEqual(before);
      expect(actions).toEqual(expected);
      const restored = start();
      await tick(0);
      expect(restored).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
      expect(actions).toEqual([...expected, read, submit]);
      expect(session.state).toMatchObject({
        mode: 'idle', run: { status: 'passed', steps: { scan: 'pass', next: 'pass' } },
        script: { shots: { scan: image(fresh[2]) } },
      });
      const restoredId = session.state.run!.id;
      expect(restoredId).toMatch(/\S/);
      expect(runs.has(restoredId)).toBe(false);
      const restoredPreviews = progress.filter(p => p.runId === restoredId && p.stepId === 'scan' && p.status === 'running');
      expect(restoredPreviews.map(event => event.shot)).toEqual([preview[2].toString('base64')]);
      const recovered = structuredClone([session.state, progress]);
      await tick(10_001);
      expect([session.state, progress]).toEqual(recovered);
      expect(actions).toEqual([...expected, read, submit]);
    } finally {
      release();
      try { await tick(0); } finally { session.dispose(); vi.useRealTimers(); }
    }
  },
);
