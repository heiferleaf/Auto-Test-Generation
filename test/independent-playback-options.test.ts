import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { expect, it, onTestFinished } from 'vitest';
import { runCli } from '../src/cli';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import type { Locator, Script, StepProgressEvent } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { WsKernel } from '../src/ui/ws-kernel';

const submit = { css: '#submit' };
const receipt = { css: '#receipt' };
const target = 'invoices';
const rect = { x: 14, y: 37, width: 60, height: 20, visible: true, inViewport: true };

// Both IDs are ordinary business keys. A condition step may carry an unrelated legacy action locator.
function invoice(): Script {
  return {
    schema: 'electron-auto-test/step/v2', app: { name: 'Invoices' },
    steps: [
      { id: 'kind', type: 'click', source: 'agent', target, locator: submit },
      { id: 'includeProgress', type: 'assert', source: 'agent', target, locator: submit,
        expect: { kind: 'exists', locator: receipt } },
    ],
  };
}

async function openWorkbench(moveDuringFailureCapture = false) {
  const actions: string[] = [];
  const located: Array<{ locator: Locator; at: string[]; frameCount: number; x: number }> = [];
  const frames: Array<{ png: string; at: string[]; highlight?: Locator; target?: string }> = [];
  let current: string | undefined;
  let rejectionX = rect.x;
  const unexpected = () => { throw new Error('Unexpected adapter call'); };
  // Each image identifies the state of the application when it was taken, independently of reported progress.
  function capture(options?: { target?: string; highlight?: Locator }) {
    const image = Buffer.from('image-' + frames.length);
    frames.push({
      png: image.toString('base64'), at: [...actions], target: options?.target ?? current,
      highlight: options?.highlight,
    });
    // Move only at the failure image boundary, independently of the number of
    // location requests. Two reads on the same side cannot detect this change.
    if (moveDuringFailureCapture && actions.at(-1) === rejected) rejectionX = rect.x + 80;
    return Promise.resolve(image);
  }
  const adapter: BridgeAdapter = {
    connect: async () => {}, disconnect: async () => {},
    listTargets: () => [{ id: target, type: 'page', title: 'Invoices' }],
    selectTarget(id) { current = id; },
    click: async locator => { actions.push(current + ' click ' + locator.css); },
    query: async locator => {
      actions.push(current + ' read ' + locator.css);
      return locator.css === receipt.css && actions.includes(target + ' click #submit') ? {} : null;
    },
    captureClickScene: (highlight, target) => capture({ highlight, target }),
    captureRunScene: capture,
    screenshot: async options => capture(options as Parameters<typeof capture>[0]),
    locateVisual: async locator => {
      const x = locator.css === submit.css ? 200 : locator.css === '#rejected' ? rejectionX : rect.x;
      located.push({ locator: structuredClone(locator), at: [...actions], frameCount: frames.length, x });
      return { ...rect, x };
    },
    playback: (script, onStep, fromStepId) => runCli({ adapter, script, onStep, fromStepId }),
    fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected, snapshot: unexpected, eval: unexpected,
    startRecording: unexpected, stopRecording: unexpected, startPick: unexpected, cancelPick: unexpected,
  };
  const http = createServer();
  const bridge = attachKernelBridge(http, undefined, adapter);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const host = '127.0.0.1:' + (http.address() as AddressInfo).port;
  const kernel = new WsKernel('ws://' + host + '/kernel-ws', { createSocket: url => new WebSocket(url) });
  const session = createLiveSession(undefined, { workbenchUrl: 'http://' + host });
  const progress: (StepProgressEvent & { runId: string })[] = [];
  kernel.on('step-progress', event => progress.push(event as typeof progress[number]));
  onTestFinished(async () => {
    kernel.close();
    await session.dispose();
    await bridge.close();
    await new Promise<void>(resolve => http.close(() => resolve()));
  });
  await kernel.connect();
  return { kernel, session, state: bridge.getState, actions, located, frames, progress };
}

const sent = 'invoices click #submit';
const checked = 'invoices read #receipt';
const rejected = 'invoices read #rejected';

it('treats kind and includeProgress as screenshot plan keys for an older WsKernel caller', async () => {
  const { kernel, state, actions, frames, progress } = await openWorkbench();
  const plan = {
    kind: { target, highlight: submit },
    includeProgress: { target, highlight: receipt },
  };
  const result = await kernel.playback(invoice(), undefined, plan);
  expect(result).toEqual({ ok: true });
  expect(actions).toEqual([sent, checked]);
  const run = state().run!;
  expect(run).toMatchObject({ kind: 'script', status: 'passed', steps: { kind: 'pass', includeProgress: 'pass' } });
  expect(progress.map(p => [p.runId, p.stepId, p.status])).toEqual([
    [run.id, 'kind', 'running'], [run.id, 'kind', 'pass'],
    [run.id, 'includeProgress', 'running'], [run.id, 'includeProgress', 'pass'],
  ]);
  // Explicit plan images travel with running, before dispatch, even for a condition.
  const frameOf = (stepId: string) => frames.find(frame =>
    frame.png === progress.find(p => p.stepId === stepId && p.status === 'running')?.shot);
  expect(frameOf('kind')).toMatchObject({ at: [], target, highlight: submit });
  expect(frameOf('includeProgress')).toMatchObject({ at: [sent], target, highlight: receipt });
  // The condition's running image must not replace evidence of the later successful read.
  const saved = state().script?.shots?.includeProgress?.replace(/^data:image\/png;base64,/, '');
  expect(frames.find(f => f.png === saved)).toMatchObject({ at: [sent, checked], target, highlight: receipt });
});

it('keeps automatic click and condition images at their respective times without a requested plan', async () => {
  const { kernel, state, actions, frames, progress } = await openWorkbench();
  expect(await kernel.playback(invoice())).toEqual({ ok: true });
  expect(actions).toEqual([sent, checked]);
  const shots = state().script!.shots!;
  const saved = (stepId: string) => frames.find(frame => frame.png === shots[stepId]?.replace(/^data:image\/png;base64,/, ''));
  expect(saved('kind')).toMatchObject({ at: [], target, highlight: submit });
  expect(saved('includeProgress')).toMatchObject({ at: [sent, checked], target, highlight: receipt });
  expect(progress.filter(p => p.status === 'running' && p.shot)).toEqual([]);
});

it.each([false, true])('returns requested MCP progress and checks the failed postcondition around its fresh capture (moved=%s)', async moved => {
  const { session, state, actions, frames, located } = await openWorkbench(moved);
  const script = invoice();
  const first = await dispatchTool('actions.execute_steps', { script }, session);
  expect(first).toEqual({ ok: true, data: { ok: true } });
  expect(actions).toEqual([sent, checked]);
  const firstRun = state().run!.id;
  const oldFrameCount = frames.length;
  actions.length = 0;
  located.length = 0;
  script.steps[0].expect = { kind: 'exists', locator: { css: '#rejected' } };
  const second = await dispatchTool('actions.execute_steps', { script, includeProgress: true }, session);
  const run = state().run!;
  expect(run.id).not.toBe(firstRun);
  expect(second).toMatchObject({
    ok: true, data: { ok: false, failedStepId: 'kind', runId: run.id, progress: { kind: 'fail' } },
  });
  expect(second).not.toHaveProperty('data.progress.includeProgress');
  expect(run.steps).toEqual({ kind: 'fail' });
  expect(actions).toEqual([sent, rejected]);
  expect(run.failure).toMatchObject({ stepId: 'kind', target });
  const index = frames.findIndex(frame => frame.png === run.failure?.pngBase64);
  expect(index).toBeGreaterThanOrEqual(oldFrameCount);
  expect(frames[index]).toMatchObject({ at: [sent, rejected], target });
  expect(located).toEqual([
    { locator: { css: '#rejected' }, at: [sent, rejected], frameCount: index, x: rect.x },
    { locator: { css: '#rejected' }, at: [sent, rejected], frameCount: index + 1, x: moved ? rect.x + 80 : rect.x },
  ]);
  if (moved) expect(run.failure?.rect).toBeUndefined();
  else expect(run.failure?.rect).toMatchObject(rect);
});
