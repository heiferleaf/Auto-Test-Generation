import './helpers/isolated-vision';
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';
import { failureSubjectOf } from '../src/executor/failure-context';
import { dispatchTool, type McpAdapter } from '../src/mcp/dispatch';
import type { Assertion, Script, Step } from '../src/types/step';
import { setHostJudge } from '../src/vision/host';
import type { VisionJudge } from '../src/vision/judge';
import { createOpenAICompatibleJudge } from '../src/vision/openai-compatible';

const image = readFileSync(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url));
const condition: Assertion = { kind: 'visionPrompt', value: 'Is the receipt visible?' };
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const draft = (step: Step): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: 'Receipt' }, steps: [step],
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
