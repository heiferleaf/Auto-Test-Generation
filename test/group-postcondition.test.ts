// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli';
import { failureSubjectOf } from '../src/executor/failure-context';
import { dispatchTool, type McpAdapter } from '../src/mcp/dispatch';
import type { RunResultWithTrace } from '../src/types/run';
import type { Assertion, Script, Step } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

const exists = (css: string): Assertion => ({ kind: 'exists', locator: { css } });
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const group = (id: string, control: Step['control'], css: string, ...children: Step[]): Step => ({
  id, type: control?.kind === 'if' ? 'assert' : 'repeat', source: 'agent', control, children, expect: exists(css),
});
const sequence = { kind: 'sequence' } as const;
const draft = (...steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps });
const pass = (stepId: string) => ({ stepId, status: 'pass' });
const decide = (id: string, decision: boolean) => ({ ...pass(id), decision });

// Only the button consumes an order. The detail page has a stale receipt even when the desk rejects it.
function fixture() {
  const desk = document.implementation.createHTMLDocument();
  const detail = document.implementation.createHTMLDocument();
  desk.body.innerHTML = '<ol><li>A</li><li>B</li></ol><button id="submit"></button><button id="finish"></button>';
  detail.body.innerHTML = '<button id="submit"></button><output id="receipt"></output>';
  const events: string[] = [];
  let current = 'desk';
  const page = () => current === 'desk' ? desk : detail;
  for (const doc of [desk, detail]) {
    for (const button of doc.querySelectorAll('button')) {
      button.onclick = () => {
        events.push(current + '/' + button.id);
        if (button.id === 'submit') {
          desk.querySelector('li')?.remove();
          desk.querySelector('ol')!.className = desk.querySelector('li') ? 'accepted' : 'closed';
        }
      };
    }
  }
  const unexpected = () => { throw new Error('Unexpected adapter operation'); };
  const adapter: McpAdapter = {
    connect: async () => {}, disconnect: async () => {}, listTargets: () => [],
    selectTarget(id) {
      if (id === 'desk' && !desk.querySelector('ol')) throw new Error('Desk closed');
      current = id;
    },
    async query(locator) {
      events.push(current + '?' + locator.css);
      if (locator.css === '#offline') throw new Error('Queue offline');
      return page().querySelector(locator.css!);
    },
    async click(locator) { page().querySelector<HTMLButtonElement>(locator.css!)!.click(); },
    fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected, snapshot: unexpected, eval: unexpected,
  };
  async function run(script: Script, fromStepId?: string) {
    const reply = await dispatchTool('actions.execute_steps', { script, fromStepId, includeTrace: true }, {
      adapter, launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn(), loadScript: vi.fn(),
    });
    if (!reply.ok) throw new Error(reply.error);
    return reply.data as RunResultWithTrace;
  }
  return { desk, detail, events, adapter, run };
}

it('checks the selected groups inside out on each visit, then the loop once after its false decision', async () => {
  const { desk, events, run } = fixture();
  const choose = group('choose', { kind: 'if', condition: exists('li:last-child') }, 'ol',
    group('batch', sequence, 'ol:is(.accepted,.closed)', click('submit')),
    group('skipped', sequence, '#never', { ...click('finish'), id: 'unused' }));
  const loop = group('queue', { kind: 'while', loopCount: 4, condition: exists('li') }, '.closed', choose);
  const result = await run(draft(loop, click('finish')));
  const visit = ['desk?li', 'desk?li:last-child', 'desk/submit', 'desk?ol:is(.accepted,.closed)', 'desk?ol'];
  expect(events).toEqual([...visit, ...visit, 'desk?li', 'desk?.closed', 'desk/finish']);
  expect(desk.querySelectorAll('li')).toHaveLength(0);
  const trace = [decide('queue', true), decide('choose', true), pass('submit'), pass('batch'), pass('choose')];
  expect(result).toMatchObject({ ok: true });
  expect(result.trace).toEqual({
    counts: { queue: 4, choose: 4, batch: 2, submit: 2, finish: 1 }, omitted: 0,
    events: [...trace, ...trace, decide('queue', false), pass('queue'), pass('finish')],
  });
  expect(result.progress).toEqual({ queue: 'pass', choose: 'pass', batch: 'pass', submit: 'pass', finish: 'pass' });
});

it('checks empty, unselected, zero-bound and initially false groups exactly once', async () => {
  const { run, events } = fixture();
  const result = await run(draft(
    group('empty', sequence, 'ol'),
    group('if', { kind: 'if', condition: exists('#missing') }, 'li', click('submit')),
    group('zero', { kind: 'while', condition: exists('#offline'), loopCount: 0 }, '#submit', click('zero-body')),
    group('loop', { kind: 'while', condition: exists('.closed'), loopCount: 2 }, 'li:first-child', click('loop-body')),
    click('finish'),
  ));
  expect(events).toEqual(['desk?ol', 'desk?#missing', 'desk?li', 'desk?#submit', 'desk?.closed', 'desk?li:first-child', 'desk/finish']);
  expect(result.ok).toBe(true);
  expect(result.trace).toEqual({
    counts: { empty: 1, if: 2, zero: 1, loop: 2, finish: 1 }, omitted: 0,
    events: [pass('empty'), decide('if', false), pass('if'), pass('zero'), decide('loop', false), pass('loop'), pass('finish')],
  });
});

it.each([
  { guarded: false, accepted: true }, { guarded: false, accepted: false },
  { guarded: true, accepted: true }, { guarded: true, accepted: false },
])('checks exactly once at the positive bound (guarded=$guarded, accepted=$accepted)', async ({ guarded, accepted }) => {
  const { run, events, desk } = fixture();
  // The queue element remains present past the bound. A third decision is observable even without a third click.
  const limit = group('limit', { kind: 'while', loopCount: 2, ...(guarded && { condition: exists('ol') }) },
    accepted ? '.closed' : '.accepted', click('submit'));
  const result = await run(draft(limit, click('finish')));
  const visit = [...(guarded ? ['desk?ol'] : []), 'desk/submit'];
  expect(events).toEqual([...visit, ...visit, accepted ? 'desk?.closed' : 'desk?.accepted', ...(accepted ? ['desk/finish'] : [])]);
  expect(desk.querySelectorAll('li')).toHaveLength(0);
  expect(result.ok).toBe(accepted);
  if (!accepted) expect(result).toMatchObject({ failedStepId: 'limit', error: expect.stringMatching(/\S/) });
  const status = accepted ? 'pass' : 'fail';
  expect(result.progress).toEqual({ submit: 'pass', limit: status, ...(accepted && { finish: 'pass' }) });
  const iteration = [...(guarded ? [decide('limit', true)] : []), pass('submit')];
  expect(result.trace).toEqual({
    counts: { limit: guarded ? 3 : 1, submit: 2, ...(accepted && { finish: 1 }) }, omitted: 0,
    events: [...iteration, ...iteration, { stepId: 'limit', status }, ...(accepted ? [pass('finish')] : [])],
  });
});

it('adds no completion for groups that declare no expectation', async () => {
  const { run, events } = fixture();
  const sequenceStep: Step = { id: 'batch', type: 'wait', source: 'agent', control: sequence, children: [click('submit')] };
  const route: Step = { id: 'route', type: 'assert', source: 'agent', children: [sequenceStep],
    control: { kind: 'if', condition: exists('li') } };
  const result = await run(draft({ id: 'loop', type: 'repeat', source: 'agent',
    control: { kind: 'while', loopCount: 1, condition: exists('ol') }, children: [route] }));
  expect(events).toEqual(['desk?ol', 'desk?li', 'desk/submit']);
  expect(result.ok).toBe(true);
  expect(result.progress).toEqual({ loop: 'pass', route: 'pass', submit: 'pass' });
  expect(result.trace).toEqual({ counts: { loop: 1, route: 1, submit: 1 }, omitted: 0,
    events: [decide('loop', true), decide('route', true), pass('submit')] });
});

it('stops at the second failed inner receipt without a third submission or an enclosing check', async () => {
  const { run, events, desk } = fixture();
  const inner = group('chosen', { kind: 'if', condition: exists('#priority') }, '.accepted', click('finish'), click('submit'));
  const result = await run(draft(group('repeat', { kind: 'while', loopCount: 3 }, 'ol', inner), { ...click('finish'), id: 'after' }));
  const visit = ['desk?#priority', 'desk/submit', 'desk?.accepted'];
  expect(events).toEqual([...visit, ...visit]);
  expect(desk.querySelector('ol')?.className).toBe('closed');
  expect(result).toMatchObject({ ok: false, failedStepId: 'chosen', error: expect.stringMatching(/\S/) });
  expect(result.progress).toEqual({ chosen: 'fail', submit: 'pass' });
  const start = [decide('chosen', false), pass('submit')];
  expect(result.trace).toEqual({
    counts: { chosen: 4, submit: 2 }, omitted: 0,
    events: [...start, pass('chosen'), ...start, { stepId: 'chosen', status: 'fail' }],
  });
});

it.each([true, false])('evaluates only reached ancestors when the requested start is reachable=%s', async reachable => {
  const { run, events } = fixture();
  const route = group('route', { kind: 'if', condition: exists(reachable ? 'li' : '#missing') }, '.accepted',
    group('inside', sequence, 'ol', click('earlier'), click('submit')), group('other', sequence, '#offline', click('wrong')));
  const result = await run(draft(group('prior', sequence, '#offline'), group('outer', sequence, 'li', route), click('finish')), 'submit');
  expect(events).toEqual(reachable
    ? ['desk?li', 'desk/submit', 'desk?ol', 'desk?.accepted', 'desk?li', 'desk/finish']
    : ['desk?#missing']);
  expect(result.ok).toBe(reachable);
});

it.each(['target', 'postcondition'] as const)('rebinds the group after leaving its detail and reports %s failure', async phase => {
  const { adapter, events, desk, detail } = fixture();
  if (phase === 'target') detail.querySelector('button')!.addEventListener('click', () => desk.querySelector('ol')!.remove());
  const gate = group('gate', { kind: 'if', condition: exists('li') }, '#receipt', { ...click('submit'), target: 'detail' });
  const result = await runCli({ adapter, script: draft({ ...gate, target: 'desk' }, { ...click('finish'), target: 'desk' }) });
  expect(events).toEqual(['desk?li', 'detail/submit', ...(phase === 'target' ? [] : ['desk?#receipt'])]);
  expect(result).toMatchObject({ ok: false, failedStepId: 'gate', error: expect.stringMatching(phase === 'target' ? /Desk closed/ : /\S/) });
  expect(failureSubjectOf(result)).toMatchObject({ stepId: 'gate', phase, target: 'desk',
    ...(phase === 'postcondition' && { locator: { css: '#receipt' } }) });
});

it('refuses a stale child receipt when an unscoped group cannot recover the default target', async () => {
  const { adapter, events, desk, detail } = fixture();
  expect(detail.querySelector('#receipt')).not.toBeNull();
  expect(desk.querySelector('#receipt')).toBeNull();
  const order = group('order', sequence, '#receipt', { ...click('submit'), target: 'detail' });
  const result = await runCli({ adapter, script: draft(order, { ...click('finish'), target: 'desk' }) });
  expect(events).toEqual(['detail/submit']);
  expect(desk.querySelectorAll('li')).toHaveLength(1);
  expect(result).toMatchObject({ ok: false, failedStepId: 'order', error: expect.stringMatching(/默认|目标|default|target/i) });
  expect(failureSubjectOf(result)).toMatchObject({ stepId: 'order', phase: 'target' });
});

it.each(['decision', 'child', 'group'] as const)('preserves the original %s read error and skips all unfinished groups', async source => {
  const { adapter, events } = fixture();
  const child = { ...click('submit'), expect: exists(source === 'child' ? '#offline' : '.accepted') };
  const gate = group('gate', { kind: 'if', condition: exists(source === 'decision' ? '#offline' : 'li') },
    source === 'group' ? '#offline' : 'ol', child);
  const result = await runCli({ adapter, script: draft(group('parent', sequence, '#receipt', gate), click('finish')) });
  expect(events).toEqual(source === 'decision' ? ['desk?#offline']
    : ['desk?li', 'desk/submit', ...(source === 'group' ? ['desk?.accepted'] : []), 'desk?#offline']);
  const stepId = source === 'child' ? 'submit' : 'gate';
  const phase = source === 'decision' ? 'branch-condition' : 'postcondition';
  expect(result).toMatchObject({ ok: false, failedStepId: stepId, error: expect.stringContaining('Queue offline') });
  expect(failureSubjectOf(result)).toMatchObject({ stepId, phase, locator: { css: '#offline' } });
});

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren(); });

function usable(control: HTMLElement) {
  if (control.matches(':disabled, [readonly], input[type="hidden"]') ||
      control.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"], details:not([open])')) return false;
  for (let node: HTMLElement | null = control; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  }
  return true;
}

function fields() {
  for (const summary of document.querySelectorAll<HTMLElement>('[data-edit-area] details:not([open]) > summary')) summary.click();
  return Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    '[data-edit-area] input, [data-edit-area] textarea',
  )).filter(usable);
}

async function pickRegion(app: Awaited<ReturnType<typeof bootAppFixture>>, decision: boolean, css: string, targetId: string) {
  const picks = () => app.requests.filter(r => r.method === 'startPick');
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-edit-area] [data-action="pick"]'))
    .filter(button => usable(button) && (button.dataset.pickField === 'condition-locator') === decision);
  expect(buttons, decision ? 'pick the entry condition' : 'pick the expected outcome').toHaveLength(1);
  const count = picks().length;
  buttons[0].click();
  await vi.waitFor(() => expect(picks()).toHaveLength(count + 1));
  app.pick({ locator: { css }, targetId });
  await vi.waitFor(() => expect(document.querySelector('[data-pick-mode]')).toBeNull());
}

function visiblePickNotices() {
  // Compare individual visible messages, so a rerender cannot turn a static hint into a new warning.
  const messages = new Set<string>();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const parent = walker.currentNode.parentElement;
    const text = walker.currentNode.textContent?.trim();
    if (!text || !parent?.closest(
      '[role="alert"], [role="status"], [aria-live], [data-banner], [data-run-notice], [data-save-notice], [data-edit-area]',
    )) continue;
    if (!parent.closest('style, script, select, textarea') && usable(parent)) messages.add(text);
  }
  return messages;
}

it.each([
  { decision: true, save: true }, { decision: false, save: true },
  { decision: true, save: false }, { decision: false, save: false },
])('rejects a cross-target pick without losing the draft (decision=$decision, save=$save)', async ({ decision, save }) => {
  const png = readFileSync('test/fixtures/independent-png/red-2x1-stored.png').toString('base64');
  const app = await bootAppFixture({
    targets: [{ id: 'desk', title: '订单台', type: 'page', isMain: true }, { id: 'detail', title: '明细', type: 'page' }],
    screenshot: () => png, locate: () => ({ x: 0, y: 0, width: 1, height: 1, visible: true, inViewport: true }),
  });
  const original: Step = {
    id: 'check', source: 'agent', type: 'assert', target: 'desk',
    control: { kind: 'if', condition: { kind: 'textContains', locator: { css: '#ready' }, value: '待处理' } },
    expect: { kind: 'textContains', locator: { css: '#receipt' }, value: '已受理' },
    children: [{ ...click('submit'), target: 'detail' }],
  };
  await app.load(draft(structuredClone(original)));
  document.querySelector<HTMLElement>('[data-cfg-node="check"]')!.click();
  app.click('edit');
  const edited = structuredClone(original);
  edited.control!.condition!.value = '等待确认';
  edited.expect!.value = '提交完成';
  for (const [before, after] of [['待处理', '等待确认'], ['已受理', '提交完成']]) {
    const input = fields().find(field => field.value === before)!;
    input.value = after;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const beforePick = visiblePickNotices();
  await pickRegion(app, decision, '#wrong-detail', 'detail');
  const notices = [...visiblePickNotices()].filter(message => !beforePick.has(message)).join(' ');
  expect.soft(notices).toMatch(/(?:不同|同一|共用|共享|其他|其它|另一|跨).{0,8}(?:界面|窗口|目标|页面)/);
  expect.soft(notices).toMatch(/(?:独立|单独|另.{0,4}(?:插入|添加|建)).{0,15}(?:校验|断言|验证|检查)/);
  const values = fields().map(field => field.value);
  expect.soft(values).toEqual(expect.arrayContaining(['等待确认', '提交完成', '#ready', '#receipt']));
  expect.soft(values).not.toContain('#wrong-detail');
  const playbacks = () => app.requests.filter(r => r.method === 'playback');
  expect(playbacks()).toHaveLength(0);
  app.click(save ? 'save-edit' : 'close-inspector');
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  expect(playbacks()).toHaveLength(0);
  expect((await app.runPayload()).steps).toEqual([save ? edited : original]);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  expect(playbacks()).toHaveLength(1);
});

it('edits the group expectation and retains the inactive waitUntil fields and the entry condition', async () => {
  const app = await bootAppFixture();
  const condition: Assertion = { kind: 'textContains', value: '可以派发', locator: { css: '#ready' } };
  const inactive: Assertion = { kind: 'textContains', value: '旧等待字段', locator: { css: '#unused' }, waitMs: 19 };
  const outcome: Assertion = { kind: 'textContains', value: '旧回执', locator: { css: '#receipt' }, waitMs: 17 };
  const step: Step = {
    id: 'gate', type: 'waitUntil', source: 'agent', target: 'main', params: { assertion: inactive, timeoutMs: 7801 },
    control: { kind: 'if', condition }, children: [click('submit')], expect: outcome,
  };
  const original = structuredClone(step);
  await app.load(draft(step));
  const card = () => document.querySelector<HTMLElement>('[data-cfg-node="gate"]')!;
  expect.soft(card().textContent).toMatch(/可以派发.*(?:期望|后置).*旧回执/);
  expect.soft(card().textContent).not.toContain(inactive.value);
  card().click();
  app.click('edit');
  const editable = fields();
  expect.soft(editable.map(field => field.value)).not.toContain(inactive.value);
  expect.soft(editable.map(field => field.value)).toEqual(expect.arrayContaining(['可以派发', '#ready', '#receipt']));
  const outcomes = editable.filter(field => field.value === outcome.value);
  expect(outcomes, 'one editable field for the group receipt').toHaveLength(1);
  outcomes[0].focus();
  expect(document.activeElement).toBe(outcomes[0]);
  outcomes[0].value = '本次受理';
  outcomes[0].dispatchEvent(new Event('input', { bubbles: true }));
  outcomes[0].dispatchEvent(new Event('change', { bubbles: true }));
  await pickRegion(app, true, '#pending', 'main');
  expect(fields().map(field => field.value)).toEqual(expect.arrayContaining(['可以派发', '#pending', '本次受理', '#receipt']));
  await pickRegion(app, false, '#confirmed', 'main');
  expect(fields().map(field => field.value)).toEqual(expect.arrayContaining(['可以派发', '#pending', '本次受理', '#confirmed']));
  app.click('save-edit');
  expect(card().textContent).toMatch(/可以派发.*(?:期望|后置).*本次受理/);
  expect(card().textContent).not.toMatch(/旧等待字段|旧回执/);
  expect(app.requests.some(request => request.method === 'playback')).toBe(false);
  const payload = await app.runPayload();
  expect(payload.steps).toEqual([{
    ...original,
    control: { ...original.control, condition: { ...original.control?.condition, locator: { css: '#pending' } } },
    expect: { ...original.expect, value: '本次受理', locator: { css: '#confirmed' } },
  }]);
});

it('keeps each group outcome visible and distinct from the decision through a workbench edit and run', async () => {
  const app = await bootAppFixture();
  const text = (value: string): Assertion => ({ kind: 'textContains', value });
  const order = group('order', sequence, '#receipt', click('submit'));
  const choice = group('route', { kind: 'if', condition: text('可受理') }, '#saved', order);
  const loop = group('queue', { kind: 'while', condition: text('待处理'), loopCount: 2 }, '#done', choice);
  await app.load(draft(loop));
  const card = (id: string) => document.querySelector<HTMLElement>('[data-cfg-node="' + id + '"]')!;
  const summary = (id: string) => {
    const node = card(id).cloneNode(true) as HTMLElement;
    node.querySelectorAll('[data-cfg-node]').forEach(child => child.remove());
    return node.textContent?.replace(/\s+/g, ' ');
  };
  expect.soft(summary('order')).toMatch(/(?:期望|后置).*receipt/);
  expect.soft(summary('route')).toMatch(/(?:选择|判断|条件).*可受理.*(?:期望|后置).*saved/);
  expect.soft(summary('queue')).toMatch(/(?:循环|判断|条件).*待处理.*(?:期望|后置).*done/);
  card('queue').click();
  app.click('edit');
  const field = document.querySelector<HTMLInputElement>('[data-edit-field="control.loopCount"]')!;
  field.value = '3';
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
  app.click('save-edit');
  expect(app.requests.some(request => request.method === 'playback')).toBe(false);
  const payload = await app.runPayload();
  expect(payload.steps).toEqual([{ ...loop, control: { ...loop.control, loopCount: 3 } }]);
});
