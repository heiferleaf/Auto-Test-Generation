import './helpers/isolated-vision';
import { expect, it } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import { failureSubjectOf } from '../src/executor/failure-context';
import type { Assertion, Script, Step } from '../src/types/step';
import type { VisionJudge } from '../src/vision/judge';

const page = 'invoice';
const subject = { css: '#submit' };
const vision = (value: string): Assertion => ({ kind: 'visionPrompt', value });
const submit: Step = {
  id: 'send', type: 'click', locator: subject, target: page, source: 'agent', expect: vision('Receipt ready?'),
};
const script = (...steps: Step[]): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: 'Invoice queue' }, steps,
});

// Only the host judge can inspect this image. An element lookup cannot answer either visual question.
function host(rejectClick = false) {
  const events: string[] = [];
  let current: string | undefined;
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1sAAAAASUVORK5CYII=', 'base64');
  const unexpected = () => { throw new Error('Unexpected adapter call'); };
  const adapter: CdpAdapter & { screenshot(): Promise<Buffer> } = {
    connect: async () => {}, disconnect: async () => {},
    listTargets: () => [{ id: page, title: 'Invoices', type: 'page' }],
    selectTarget(id) { current = id; },
    click: async locator => {
      events.push(current + ' click ' + locator.css);
      if (rejectClick) throw new Error('Submit unavailable');
    },
    screenshot: async () => { events.push(current + ' screenshot'); return image; },
    query: unexpected, fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected,
    snapshot: unexpected, eval: unexpected,
  };
  const judge: VisionJudge = {
    async judge(request) {
      events.push('judge ' + request.prompt);
      if (!request.image.equals(image)) throw new Error('Image did not come from this application');
      return request.prompt === 'Form ready?' ? { passed: true } : { passed: false, reason: 'Receipt missing' };
    },
  };
  return { adapter, ctx: { judge }, events };
}

it('runs an injected judge in the branch, wait and postcondition and keeps the failing whole-screen subject', async () => {
  const { adapter, ctx, events } = host();
  const wait: Step = {
    id: 'ready', type: 'waitUntil', target: page, source: 'agent',
    params: { assertion: vision('Form ready?'), timeoutMs: 1000 },
  };
  const choose: Step = {
    id: 'choose', type: 'assert', target: page, source: 'agent',
    control: { kind: 'if', condition: vision('Receipt ready?') },
    children: [{ ...submit, id: 'duplicate' }, wait],
  };
  const result = await runCli({ adapter, ctx, script: script(choose, submit) });
  expect(events).toEqual([
    'invoice screenshot', 'judge Receipt ready?',
    'invoice screenshot', 'judge Form ready?',
    'invoice click #submit', 'invoice screenshot', 'judge Receipt ready?',
  ]);
  expect(JSON.parse(JSON.stringify(result))).toEqual({
    ok: false, failedStepId: 'send', error: expect.stringContaining('Receipt missing'),
  });
  const failure = failureSubjectOf(result);
  expect(failure).toMatchObject({ stepId: 'send', target: page, phase: 'postcondition' });
  expect(failure?.locator).toBeUndefined();
});

it('does not ask a judge about a receipt after the submit action itself failed', async () => {
  const { adapter, ctx, events } = host(true);
  const result = await runCli({ adapter, ctx, script: script(submit) });
  expect(events).toEqual(['invoice click #submit']);
  expect(result).toMatchObject({ ok: false, failedStepId: 'send', error: expect.stringContaining('Submit unavailable') });
  expect(failureSubjectOf(result)).toMatchObject({ stepId: 'send', target: page, phase: 'action', locator: subject });
});
