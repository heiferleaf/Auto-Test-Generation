import './helpers/isolated-vision';
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';
import { failureSubjectOf } from '../src/executor/failure-context';
import { dispatchTool, type McpAdapter } from '../src/mcp/dispatch';
import type { RunResultWithProgress } from '../src/types/run';
import type { Assertion, Script, Step } from '../src/types/step';
import { getHostJudge, setHostJudge } from '../src/vision/host';
import type { VisionJudge } from '../src/vision/judge';
import { createOpenAICompatibleJudge } from '../src/vision/openai-compatible';
import { JSDOM } from './helpers/dom';

const image = readFileSync(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url));
const condition: Assertion = { kind: 'visionPrompt', value: 'Is the receipt visible?' };
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const draft = (...steps: Step[]): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: 'Receipt' }, steps,
});
const gate = draft({
  id: 'gate', type: 'assert', source: 'agent', control: { kind: 'if', condition },
  children: [click('then'), click('else')],
});

type Camera = 'available' | 'empty' | 'absent' | 'error';
function fixture(camera: Camera = 'available') {
  const clicks: string[] = [], progress: string[] = [];
  const unexpected = () => { throw new Error('Unexpected adapter operation'); };
  const adapter: McpAdapter = {
    async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget() {},
    async click(loc) { clicks.push(loc.css!); },
    screenshot: camera === 'absent' ? undefined : async () => {
      if (camera === 'error') throw new Error('Camera disconnected');
      return camera === 'empty' ? Buffer.alloc(0) : image;
    },
    fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected,
    snapshot: unexpected, query: unexpected, eval: unexpected,
  };
  const run = (judge: VisionJudge | null, script = gate) => runCli({
    adapter, script, ctx: { judge }, onStep: (id, status) => { progress.push(id + ':' + status); },
  });
  return { adapter, clicks, progress, run };
}

async function expectBlocked(judge: VisionJudge | null, camera?: Camera) {
  const { run, clicks, progress } = fixture(camera);
  const result = await run(judge);
  expect(clicks).toEqual([]);
  expect(progress).toEqual(['gate:running', 'gate:fail']);
  expect(result).toMatchObject({ ok: false, failedStepId: 'gate', error: expect.stringMatching(/\S/) });
  expect(failureSubjectOf(result)).toMatchObject({ stepId: 'gate', phase: 'branch-condition' });
}

it.each(['empty', 'absent', 'error'] as const)('does not choose a branch when the screenshot is %s', async camera => {
  const judge = vi.fn(async () => ({ passed: true }));
  await expectBlocked({ judge }, camera);
  expect(judge).not.toHaveBeenCalled();
});

it('does not choose a branch without a configured judge', async () => {
  await expectBlocked(null);
});

it.each([
  { name: 'rejected', judge: async () => { throw new Error('Model unavailable'); } },
  { name: 'missing response', judge: async () => null },
  { name: 'missing decision', judge: async () => ({ reason: 'Unknown' }) },
  { name: 'string decision', judge: async () => ({ passed: 'false' }) },
])('blocks both actions on a $name judge response', async item => {
  const judge = vi.fn(item.judge as unknown as VisionJudge['judge']);
  await expectBlocked({ judge });
  expect(judge).toHaveBeenCalledTimes(1);
});

function provider(content: string) {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content } }] })));
  const judge = createOpenAICompatibleJudge({ config: { apiKey: 'offline' }, fetchImpl });
  return { judge, fetchImpl };
}

it.each(['not JSON', '{}', '{"passed":"true"}', '{"passed":1}'])('blocks both actions on malformed model content %s', async content => {
  const { judge, fetchImpl } = provider(content);
  await expectBlocked(judge);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it.each([true, false])('executes the single selected branch for an explicit %s even without a reason', async passed => {
  const expected = passed ? 'then' : 'else';
  const { judge, fetchImpl } = provider(JSON.stringify({ passed }));
  for (const source of [{ judge: async () => ({ passed }) }, judge]) {
    const { run, clicks, progress } = fixture();
    expect(await run(source)).toEqual({ ok: true });
    expect(clicks).toEqual(['#' + expected]);
    expect(progress).toEqual(['gate:running', 'gate:pass', expected + ':running', expected + ':pass']);
  }
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

const receiptLoop = draft({
  id: 'receipts', type: 'repeat', source: 'agent', control: { kind: 'while', condition, loopCount: 3 },
  children: [click('submit')],
}, click('finish'));
const afterSubmit = readFileSync(new URL('./fixtures/independent-png/blue-2x1-stored.png', import.meta.url));

async function runReceiptLoop(decide: VisionJudge['judge'], firstPassed: boolean) {
  const { adapter } = fixture();
  const { window } = new JSDOM('<button id="submit">Submit</button><button id="finish">Finish</button>', { runScripts: 'outside-only' });
  // Count application events independently of the step receipt. Only a real button click changes the next screenshot.
  const events: string[] = [];
  for (const button of window.document.querySelectorAll('button')) {
    button.onclick = () => { events.push(button.id); };
  }
  adapter.click = async loc => window.document.querySelector<HTMLButtonElement>(loc.css!)!.click();
  adapter.screenshot = async () => events.includes('submit') ? afterSubmit : image;
  const judge = vi.fn(decide);
  if (firstPassed) judge.mockResolvedValueOnce({ passed: true });
  const previous = getHostJudge();
  setHostJudge({ judge });
  try {
    const response = await dispatchTool('actions.execute_steps', { script: receiptLoop, includeProgress: true }, {
      adapter, launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn(), loadScript: vi.fn(),
    });
    if (!response.ok) throw new Error(response.error);
    expect(judge).toHaveBeenCalledTimes(firstPassed ? 2 : 1);
    expect(judge).toHaveBeenNthCalledWith(1, expect.objectContaining({ prompt: condition.value, image }));
    if (firstPassed) expect(judge).toHaveBeenNthCalledWith(2, expect.objectContaining({ prompt: condition.value, image: afterSubmit }));
    return { events, result: response.data as RunResultWithProgress };
  } finally {
    setHostJudge(previous);
    window.close();
  }
}

it.each([false, true])('halts at an unavailable while condition after a prior submission = %s', async firstPassed => {
  const { events, result } = await runReceiptLoop(async () => { throw new Error('Receipt service offline'); }, firstPassed);
  expect(events).toEqual(firstPassed ? ['submit'] : []);
  expect(result).toMatchObject({ ok: false, failedStepId: 'receipts', error: expect.stringContaining('Receipt service offline') });
  expect(result.progress).toEqual(firstPassed ? { receipts: 'fail', submit: 'pass' } : { receipts: 'fail' });
});

it('never completes the workflow when the model returns a string instead of a boolean while decision', async () => {
  const { judge, fetchImpl } = provider('{"passed":"false"}');
  const { events, result } = await runReceiptLoop(request => judge.judge(request), true);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(events).toEqual(['submit']);
  expect(result).toMatchObject({ ok: false, failedStepId: 'receipts', error: expect.stringMatching(/布尔|boolean/i) });
  expect(result.progress).toEqual({ receipts: 'fail', submit: 'pass' });
});

it.each([false, true])('continues exactly once on explicit false after a prior submission = %s', async firstPassed => {
  const { events, result } = await runReceiptLoop(async () => ({ passed: false }), firstPassed);
  expect(events).toEqual(firstPassed ? ['submit', 'finish'] : ['finish']);
  expect(result.ok).toBe(true);
  expect(result.progress).toEqual(firstPassed
    ? { receipts: 'pass', submit: 'pass', finish: 'pass' }
    : { receipts: 'pass', finish: 'pass' });
});

it('keeps malformed output diagnostic for assert.run and a single observation waitUntil', async () => {
  const { adapter, clicks, run } = fixture();
  const { judge, fetchImpl } = provider('not JSON');
  setHostJudge(judge);
  try {
    const response = await dispatchTool('assert.run', { assertion: condition }, {
      adapter, launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn(), loadScript: vi.fn(),
    });
    expect(JSON.parse(JSON.stringify(response))).toEqual({ ok: true, data: { passed: false, reason: expect.stringMatching(/JSON|解析/) } });
  } finally { setHostJudge(undefined); }
  const wait = draft({ id: 'wait', type: 'waitUntil', source: 'agent', params: { assertion: condition, timeoutMs: 0 } });
  expect(await run(judge, wait)).toMatchObject({ ok: false, failedStepId: 'wait', error: expect.stringMatching(/waitUntil 超时.*(?:JSON|解析)/) });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(clicks).toEqual([]);
});
