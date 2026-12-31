// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';
import type { CdpAdapter } from '../src/cdp/adapter';
import type { StepProgress } from '../src/executor/executor';
import { KernelSession } from '../src/session/kernel-session';
import type { RunResult } from '../src/types/run';
import type { Script, Step } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { testId: id } });
const draft = (steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: '工单演练' }, steps });

function memoryAdapter() {
  return {
    async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget() {},
    click: vi.fn(async () => {}), async fill() {}, async select() {}, async hover() {},
    async wait() {}, async eval() {}, async snapshot() { return []; }, async query() { return null; },
  } satisfies CdpAdapter;
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('restoring a completed shared run in a fresh workbench', () => {
  const failures: RunResult = { ok: false, failedStepId: 'last' };
  const input = draft(['first', 'picked', 'middle', 'last'].map(click));
  it.each([
    { title: 'summary success', result: { ok: true }, partial: false, expected: ['pending', 'pass', 'pass', 'pass'] },
    { title: 'summary failure', result: failures, partial: false, expected: ['pending', 'pass', 'pass', 'fail'] },
    { title: 'partial events and failure', result: failures, partial: true, expected: ['pending', 'pass', 'pending', 'fail'] }
  ])('displays $title from the saved start without dispatching playback', async ({ result, partial, expected }) => {
    const app = await bootAppFixture();
    const playback = vi.fn(async (_script: Script, progress?: StepProgress, from?: string) => {
      expect(from).toBe('picked');
      if (partial) {
        await progress?.('picked', 'running');
        await progress?.('picked', 'pass');
      }
      return result;
    });
    const kernel = new KernelSession({
      ...memoryAdapter(), startPick() {}, cancelPick() {}, startRecording() {}, async stopRecording() { return []; }, playback,
      async screenshot() { return Buffer.alloc(0); },
      async locateVisual() { return { x: 0, y: 0, width: 0, height: 0, visible: false, inViewport: false }; },
      getConnectionState: () => ({ connected: true })
    }, () => {});
    try {
      await kernel.playback(input, 'picked');
      expect(kernel.state.run?.fromStepId).toBe('picked');
      app.session(kernel.state);
      const statuses = input.steps.map(step => document.querySelector(`[data-cfg-node="${step.id}"]`)?.getAttribute('data-cfg-status'));
      expect(statuses).toEqual(expected);
      expect(playback).toHaveBeenCalledTimes(1);
      expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
    } finally { kernel.dispose(); }
  });
});

describe('the configured wait deadline guards the following business action', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      now: 0,
      toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
  });

  function runWait(timeoutMs: number, observe: () => Promise<unknown>) {
    const adapter = { ...memoryAdapter(), query: vi.fn(observe) };
    const script = draft([
      { id: 'receipt', type: 'waitUntil', source: 'agent', params: { timeoutMs, assertion: { kind: 'exists', locator: { testId: 'receipt' } } } },
      click('continue')
    ]);
    return { adapter, result: runCli({ adapter, script }) };
  }

  it.each([
    { title: 'receipt arrived inside the short window', appearsAt: 25, expectedPass: true },
    { title: 'receipt first appeared after the window closed', appearsAt: 120, expectedPass: false }
  ])('$title', async ({ appearsAt, expectedPass }) => {
    const run = runWait(50, async () => Date.now() >= appearsAt ? {} : null);
    await vi.advanceTimersByTimeAsync(50);
    if (expectedPass) expect(run.adapter.click).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(await run.result).toMatchObject(expectedPass ? { ok: true } : { ok: false, failedStepId: 'receipt' });
    expect(run.adapter.click).toHaveBeenCalledTimes(expectedPass ? 1 : 0);
  });

  it('a positive observation which returns after its deadline cannot release the next action', async () => {
    const run = runWait(50, async () => { await new Promise(resolve => setTimeout(resolve, 80)); return {}; });
    await vi.advanceTimersByTimeAsync(100);
    expect(await run.result).toMatchObject({ ok: false, failedStepId: 'receipt' });
    expect(run.adapter.click).not.toHaveBeenCalled();
  });

  it('a short wait still sees a stable receipt when timer callbacks wake seven milliseconds late', async () => {
    const schedule = globalThis.setTimeout;
    // Reproduce a normal delayed timer callback without depending on the host timer resolution.
    vi.stubGlobal('setTimeout', (callback: () => void, delay = 0) => schedule(callback, delay + 7));
    try {
      const run = runWait(50, async () => Date.now() >= 20 ? {} : null);
      await vi.advanceTimersByTimeAsync(100);
      expect(await run.result).toMatchObject({ ok: true });
      expect(run.adapter.click).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([true, false])('zero milliseconds permits one immediate observation (present=%s)', async present => {
    const run = runWait(0, async () => present ? {} : null);
    expect(await run.result).toMatchObject(present ? { ok: true } : { ok: false, failedStepId: 'receipt' });
    expect(run.adapter.query).toHaveBeenCalledTimes(1);
    expect(run.adapter.click).toHaveBeenCalledTimes(present ? 1 : 0);
  });
});
