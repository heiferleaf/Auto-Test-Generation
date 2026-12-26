import { beforeEach, describe, expect, it } from 'vitest';
import type { RunResultWithTrace } from '../src/types/run';
import type { Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const expression = (value: string) => ({ kind: 'expr' as const, value });
const draft = (...steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: 'Orders' }, steps });
const click = (id: string, target: string): Step => ({ id, target, type: 'click', source: 'agent', locator: { css: '#' + id } });
const timeout = /超时|timed? ?out/i;
const readFailure = /副作用|只读|禁止|无法(?:读取|求值|执行)|求值(?:失败|异常)|读取(?:失败|异常)|异步|promise|side.effect|read.only|TypeError|undefined|exception/i;
const reject = [
  { label: 'direct assignment', value: '(window.order.submitted = 1)' },
  { label: 'business function', value: 'window.submitOrder()' },
  { label: 'getter invoking that function', value: 'window.order.approve' },
  { label: 'form edit', value: '(document.querySelector("input").value = "changed")' },
  { label: 'receipt rewrite', value: '(document.querySelector("output").textContent = "accepted")' },
  { label: 'button click', value: '(document.querySelector("#submit").click(), true)' },
  { label: 'queued callback', value: '(setTimeout(window.submitOrder, 0), true)' },
  { label: 'microtask', value: '(queueMicrotask(window.submitOrder), true)' },
  { label: 'already resolved true promise', value: 'window.approval' },
  { label: 'already resolved false promise', value: 'window.denial' },
  { label: 'failed read', value: 'window.order.missing.status' },
];

function orderPage(detail: boolean) {
  const name = detail ? 'detail' : 'desk';
  return `<!doctype html><meta charset="utf-8"><title>${name}</title>
    <p>${detail ? 'Detail A17' : 'Desk B21'}</p><input value="draft"><output>pending</output>
    <button id="submit">Submit</button><button id="accept">Accept</button>
    <button id="reject">Reject</button><button id="finish">Finish</button>
    ${detail ? '' : '<iframe src="/detail" width="530" height="150"></iframe>'}
    <script>
      window.order = { name: '${name}', submitted: 0, ready: false, get approve() { return window.submitOrder() } }
      window.approval = Promise.resolve(true)
      window.denial = Promise.resolve(false)
      window.submitOrder = () => {
        const serial = ++order.submitted
        console.log('order:${name}:send:' + serial)
        setTimeout(() => {
          document.querySelector('output').textContent = 'accepted ' + serial
          order.ready = true
          console.log('order:${name}:receipt:' + serial)
        }, 350)
        return true
      }
      document.addEventListener('click', e => {
        if (e.target.tagName !== 'BUTTON') return
        console.log('order:${name}:' + e.target.id + ':' + e.isTrusted + ':' + order.ready)
        if (e.target.id === 'submit') window.submitOrder()
      })
    </script>`;
}

// EXPRESSION_OBSERVATION_LIVE=1 exercises the real stdio MCP and workbench on an isolated fixture.
describe.runIf(process.env.EXPRESSION_OBSERVATION_LIVE === '1')('UC-06 同步只读表达式', () => {
  const session = useOrderSession();
  const { call } = session;
  const events: string[] = [];
  let desk: string;
  let detail: string;

  let serving: Promise<void> | undefined;
  async function serve() {
    session.page.on('console', message => {
      if (message.text().startsWith('order:')) events.push(message.text());
    });
    await session.page.route('https://orders.test/**', route => route.fulfill({
      contentType: 'text/html; charset=utf-8', body: orderPage(new URL(route.request().url()).pathname === '/detail'),
    }));
  }

  function state() {
    return session.page.evaluate(() => {
      function read(frame: Window) {
        const { order } = frame as Window & { order: { name: string; submitted: number; ready: boolean } };
        // Never enumerate the page object. One of its getters intentionally submits an order.
        return { name: order.name, submitted: order.submitted, ready: order.ready,
          note: frame.document.querySelector('input')!.value, receipt: frame.document.querySelector('output')!.textContent };
      }
      return [read(window), read(document.querySelector('iframe')!.contentWindow!)];
    });
  }
  const initial = ['desk', 'detail'].map(name => ({ name, submitted: 0, ready: false, note: 'draft', receipt: 'pending' }));
  beforeEach(async () => {
    await (serving ??= serve());
    await session.page.goto('https://orders.test/desk');
    events.length = 0;
    const targets = await call<{ id: string; title: string }[]>('app.list_targets');
    desk = targets.find(target => target.title === 'desk')!.id;
    detail = targets.find(target => target.title === 'detail')!.id;
    expect(detail).not.toBe(desk);
    expect(await state()).toEqual(initial);
  });

  async function unchanged() {
    // Drain the task queue in both documents, including any forbidden zero-delay timer.
    await session.page.evaluate(() => Promise.all([window, document.querySelector('iframe')!.contentWindow!]
      .map(frame => new Promise<void>(resolve => frame.setTimeout(resolve, 20)))));
    expect.soft(await state()).toEqual(initial);
    expect.soft(events).toEqual([]);
  }

  it.each(reject)('assert.run refuses $label without changing either order', async ({ value }) => {
    const result = await session.client.callTool({ name: 'assert.run', arguments: expression(value) });
    await unchanged();
    const block = (result.content as Array<{ type: string; text?: string }>).find(item => item.type === 'text');
    expect(block?.text).toBeTruthy();
    const data = result.isError ? { passed: false, reason: block!.text } : JSON.parse(block!.text!);
    expect(data).toMatchObject({ passed: false, reason: expect.stringMatching(readFailure) });
    expect(data.reason).not.toMatch(/超时|timed? ?out|为假|为 false/i);
  }, 10_000);

  for (const scope of ['desk', 'detail']) {
    it.each(reject)(scope + ' refuses $label before either branch or the next step', async ({ value }) => {
      const target = scope === 'desk' ? desk : detail;
      const script = draft({
        id: 'check', type: 'assert', source: 'agent', target, control: { kind: 'if', condition: expression(value) },
        children: [click('accept', target), click('reject', target)],
      }, click('finish', desk));
      const result = await call<RunResultWithTrace>('actions.execute_steps', { script, includeTrace: true });
      await unchanged();
      expect(result).toMatchObject({ ok: false, failedStepId: 'check', error: expect.stringMatching(readFailure) });
      expect(result.error).not.toMatch(/超时|timed? ?out/i);
      expect(result.progress).toEqual({ check: 'fail' });
      expect(result.trace.events).toEqual([{ stepId: 'check', status: 'fail' }]);
    }, 10_000);
  }

  it('distinguishes true, false and valid DOM reads on the connected page', async () => {
    expect(await call('assert.run', expression('window.order.name === "desk"'))).toMatchObject({ passed: true });
    const negative = await call<{ passed: boolean; reason?: string }>('assert.run', expression('window.order.name === "detail"'));
    expect(negative.passed).toBe(false);
    expect(negative.reason ?? '').not.toMatch(readFailure);
    expect(negative.reason ?? '').not.toMatch(timeout);
    expect(await call('assert.run', expression('document.querySelector("output").textContent === "pending"')))
      .toMatchObject({ passed: true });
    await unchanged();
  });

  it('page.waitUntil distinguishes a real false result, failed reads and forbidden submissions', async () => {
    const wait = (value: string) => call('page.waitUntil', { targetId: detail, ...expression(value), timeoutMs: 400 });
    expect(await wait('window.order.name === "detail"')).toMatchObject({ ok: true });
    await expect(wait('window.order.name === "desk"')).rejects.toThrow(timeout);
    for (const value of ['window.order.missing.status', 'window.submitOrder()', 'window.denial']) {
      const result = await session.client.callTool({ name: 'page.waitUntil',
        arguments: { targetId: detail, ...expression(value), timeoutMs: 400 } });
      const message = (result.content as { text: string }[])[0].text;
      expect.soft(result.isError, message).toBe(true);
      expect.soft(message).toMatch(readFailure);
      expect.soft(message).not.toMatch(timeout);
      await unchanged();
    }
  }, 15_000);

  it.each(['waitUntil', 'while.readError', 'while.write', 'action.expect', 'group.expect'] as const)(
    'blocks %s after one real submission without retrying or finishing', async path => {
      const submit = click('submit', detail);
      const check = { id: 'check', target: detail, source: 'agent' } as const;
      const write = expression('window.submitOrder()');
      const invalidRead = expression('window.order.missing.status');
      const steps: Step[] = path === 'waitUntil'
        ? [submit, { ...check, type: 'waitUntil', params: { assertion: write, timeoutMs: 500 } }]
        : path === 'while.readError' || path === 'while.write'
          ? [submit, { ...check, type: 'repeat', control: { kind: 'while',
            condition: path === 'while.write' ? write : invalidRead, loopCount: 2 },
            children: [click('accept', detail)] }]
          : path === 'action.expect' ? [{ ...submit, expect: write }]
          : [{ ...check, type: 'repeat', control: { kind: 'sequence' }, children: [submit], expect: write }];
      const script = draft(...steps, click('finish', desk));
      const result = await call<RunResultWithTrace>('actions.execute_steps', { script, includeTrace: true });
      const failedStepId = path === 'action.expect' ? 'submit' : 'check';
      expect.soft(result).toMatchObject({ ok: false, failedStepId, error: expect.stringMatching(readFailure) });
      expect.soft(result.error ?? '').not.toMatch(timeout);
      expect.soft(result.trace.events).toEqual([
        ...(failedStepId === 'submit' ? [] : [{ stepId: 'submit', status: 'pass' }]),
        { stepId: failedStepId, status: 'fail' },
      ]);
      expect.soft(result.progress).toEqual(failedStepId === 'submit' ? { submit: 'fail' } : { submit: 'pass', check: 'fail' });
      await session.page.frameLocator('iframe').locator('output').filter({ hasText: /^accepted / }).waitFor({ timeout: 3000 });
      expect(await state()).toEqual([initial[0], { ...initial[1], submitted: 1, ready: true, receipt: 'accepted 1' }]);
      expect(events).toEqual(['order:detail:submit:true:false', 'order:detail:send:1', 'order:detail:receipt:1']);
    }, 15_000);

  it('routes the same synchronous condition to opposite real branches on the two pages', async () => {
    const choose = (target: string, id: string): Step => ({
      id, type: 'assert', source: 'agent', target, control: { kind: 'if', condition: expression('window.order.name === "detail"') },
      children: [{ ...click('accept', target), id: id + '-yes' }, { ...click('reject', target), id: id + '-no' }],
    });
    const script = draft(choose(detail, 'child'), choose(desk, 'main'));
    const result = await call<RunResultWithTrace>('actions.execute_steps', { script, includeTrace: true });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(result.trace.events).toEqual([
      { stepId: 'child', status: 'pass', decision: true }, { stepId: 'child-yes', status: 'pass' },
      { stepId: 'main', status: 'pass', decision: false }, { stepId: 'main-no', status: 'pass' },
    ]);
    expect(events).toEqual(['order:detail:accept:true:false', 'order:desk:reject:true:false']);
    expect(await state()).toEqual(initial);
  }, 15_000);

  it('dispatches explicit eval once and waits for an independent delayed receipt in the intended frame', async () => {
    const target = { frameText: 'Detail A17', timeoutMs: 2000 };
    const script = draft(
      { id: 'send', type: 'eval', source: 'agent', target, params: { code: 'window.submitOrder()' } },
      { id: 'receipt', type: 'waitUntil', source: 'agent', target,
        params: { assertion: expression('window.order.ready'), timeoutMs: 3000 } },
      click('finish', detail),
      { id: 'untouched', type: 'assert', source: 'agent', target: desk, expect: expression('window.order.submitted === 0') },
    );
    const read = (targetId: string) => call('page.read_text', { targetId, locator: { css: 'output' } });
    expect(await read(detail)).toMatchObject({ text: 'pending' });
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    await unchanged();
    const result = await call<RunResultWithTrace>('actions.execute_steps', { script, includeTrace: true });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(result.trace.events).toEqual(script.steps.map(({ id }) => ({ stepId: id, status: 'pass' })));
    expect(events).toEqual(['order:detail:send:1', 'order:detail:receipt:1', 'order:detail:finish:true:true']);
    expect(await state()).toEqual([initial[0], { ...initial[1], submitted: 1, ready: true, receipt: 'accepted 1' }]);
    expect(await read(detail)).toMatchObject({ text: 'accepted 1' });
    expect(await read(desk)).toMatchObject({ text: 'pending' });
  }, 15_000);
});
