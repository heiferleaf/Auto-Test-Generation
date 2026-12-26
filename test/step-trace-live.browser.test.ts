import { beforeEach, describe, expect, it } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';
import { observeOrderReads, orderCondition } from './helpers/observe-order-reads';

type Target = { id: string; type: string; title: string };
type Step = Record<string, unknown>;
const pass = (stepId: string) => ({ stepId, status: 'pass' });
const decide = (stepId: string, decision: boolean) => ({ ...pass(stepId), decision });
const click = (id: string) => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const receipt = {
  id: 'receipt', type: 'waitUntil', source: 'agent',
  params: { assertion: { kind: 'textContains', locator: { css: '#receipt' }, value: '已受理' }, timeoutMs: 350 },
};
const batch = {
  id: 'batch', type: 'repeat', source: 'agent', control: { kind: 'while', loopCount: 3 },
  children: [click('submit'), receipt],
};
const route = {
  id: 'queue', type: 'repeat', source: 'agent',
  control: { kind: 'while', condition: orderCondition('readOrderQueue'), loopCount: 4 },
  children: [{
    id: 'choose', type: 'assert', source: 'agent',
    control: { kind: 'if', condition: orderCondition('readOrderPriority') },
    children: [click('rush'), click('normal')],
  }],
};

// STEP_TRACE_LIVE=1 with INDEPENDENT_CHROME_EXE runs stdio → workbench → isolated Chrome.
describe.runIf(process.env.STEP_TRACE_LIVE === '1')('UC-09 工作台回放的步骤记录与实际订单', () => {
  const session = useOrderSession();
  const { call } = session;
  const events: string[] = [];
  let targetId: string;

  beforeEach(() => {
    // Keep the click and read history outside the renderer so a reload cannot erase it.
    const capture = (message: { text(): string }) => {
      if (message.text().startsWith('order:')) events.push(message.text().slice(6));
    };
    session.page.on('console', capture);
    return () => { session.page.off('console', capture); };
  });

  const read = (id: string) => call('page.read_text', { targetId, locator: { css: '#' + id } });
  async function open(steps: Step[], mode: 'normal' | 'reverse' | 'offline' | 'reject' | 'resume' = 'normal') {
    events.length = 0;
    await session.page.setContent(`<!doctype html><title>订单中心</title>
      <button id="rush">加急</button><button id="normal">普通</button>
      <button id="submit">受理</button><button id="finish">结账</button>
      <p id="receipt">${mode === 'resume' ? '上批已受理' : '待受理'}</p>
      <p id="ledger">空账</p>
      <script>(() => {
        const mode = '${mode}'
        const queue = mode === 'reverse' ? ['B', 'A'] : ['A', 'B']
        const log = message => console.log('order:' + message)
        const booked = []
        let attempts = 0
        window.readOrderQueue = function readOrderQueue() {
          if (mode === 'offline' && queue.length === 1) throw new Error('订单队列离线')
          return queue.length > 0
        }
        window.readOrderPriority = function readOrderPriority() { return queue[0] === 'A' }
        window.observeOrderRead = name => {
          if (name === 'readOrderQueue') log('queue/' + (queue[0] || 'empty'))
          else if (name === 'readOrderPriority') log('choose/' + queue[0])
        }
        for (const button of document.querySelectorAll('button')) button.onclick = event => {
          log(button.id + '/' + event.isTrusted)
          if (button.id === 'submit') {
            attempts++
            const rejected = mode === 'reject' && attempts === 2
            document.querySelector('#receipt').textContent = rejected ? '拒绝 2' : '已受理 ' + attempts
            if (!rejected) booked.push('受理' + attempts)
          } else if (button.id !== 'finish') booked.push(queue.shift() + '/' + button.id)
          document.querySelector('#ledger').textContent = booked.join(' ')
        }
      })()</script>`);
    const targets = await call<Target[]>('app.list_targets');
    targetId = targets.find(t => t.type === 'page' && t.title === '订单中心')!.id;
    const nodes = await call<{ name: string; visible: boolean }[]>('page.snapshot', { targetId });
    expect(nodes.filter(n => n.visible).map(n => n.name)).toEqual(expect.arrayContaining(['加急', '普通', '受理', '结账']));
    const json = JSON.stringify({ schema: 'electron-auto-test/step/v2', app: { name: '订单中心' }, steps });
    const script = await call('script.import', { json });
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    expect(await read('ledger')).toEqual({ text: '空账', truncated: false });
    expect(events).toEqual([]);
    return (options: Step) => call<{ runId: string }>('actions.execute_steps', { script, ...options });
  }

  async function checkLedger(text: string, history: string[]) {
    expect(await read('ledger')).toEqual({ text, truncated: false });
    expect(await session.page.locator('#ledger').innerText()).toBe(text);
    expect(events).toEqual(history);
  }

  function runRoute(mode: 'normal' | 'reverse' | 'offline', options: Step) {
    return observeOrderReads(session.page, async () => {
      const run = await open([route, click('finish')], mode);
      return run(options);
    });
  }

  it('相同进度和次数，按实际订单区分分支顺序，每次判断只读取一次', async () => {
    const progress = { queue: 'pass', choose: 'pass', rush: 'pass', normal: 'pass', finish: 'pass' };
    const counts = { queue: 3, choose: 2, rush: 1, normal: 1, finish: 1 };
    const a = [decide('queue', true), decide('choose', true), pass('rush')];
    const b = [decide('queue', true), decide('choose', false), pass('normal')];
    const first = await runRoute('normal', { includeTrace: true });
    await checkLedger('A/rush B/normal', [
      'queue/A', 'choose/A', 'rush/true', 'queue/B', 'choose/B', 'normal/true', 'queue/empty', 'finish/true',
    ]);
    const second = await runRoute('reverse', { includeTrace: true, includeProgress: false });
    await checkLedger('B/normal A/rush', [
      'queue/B', 'choose/B', 'normal/true', 'queue/A', 'choose/A', 'rush/true', 'queue/empty', 'finish/true',
    ]);
    for (const [result, order] of [[first, [...a, ...b]], [second, [...b, ...a]]] as const) {
      expect.soft(result).toEqual({
        ok: true, runId: expect.stringMatching(/\S/), progress,
        trace: { counts, events: [...order, decide('queue', false), pass('finish')], omitted: 0 },
      });
    }
    expect(second.runId).not.toBe(first.runId);
  }, 30_000);

  it('第二次读队列失败时无虚构判断，也不再处理订单或结账', async () => {
    const result = await runRoute('offline', { includeTrace: true, includeProgress: true });
    await checkLedger('A/rush', ['queue/A', 'choose/A', 'rush/true', 'queue/B']);
    expect(result).toEqual({
      ok: false, failedStepId: 'queue', error: expect.stringContaining('订单队列离线'),
      runId: expect.stringMatching(/\S/), progress: { queue: 'fail', choose: 'pass', rush: 'pass' },
      trace: { counts: { queue: 2, choose: 1, rush: 1 }, omitted: 0, events: [
        decide('queue', true), decide('choose', true), pass('rush'), { stepId: 'queue', status: 'fail' },
      ] },
    });
  }, 20_000);

  it('提交两次只受理一单，第二次回执等待超时只报一次失败，不补交', async () => {
    const run = await open([batch, click('finish')], 'reject');
    const result = await run({ includeTrace: true, includeProgress: true });
    expect(await read('receipt')).toEqual({ text: '拒绝 2', truncated: false });
    await checkLedger('受理1', ['submit/true', 'submit/true']);
    expect(result).toEqual({
      ok: false, failedStepId: 'receipt', error: expect.stringMatching(/超时|timed?\s*out/i),
      runId: expect.stringMatching(/\S/), progress: { submit: 'pass', receipt: 'fail' },
      trace: { counts: { submit: 2, receipt: 2 }, omitted: 0, events: [
        pass('submit'), pass('receipt'), pass('submit'), { stepId: 'receipt', status: 'fail' },
      ] },
    });
  }, 20_000);

  it.each([
    [{}, { ok: true }],
    [{ includeTrace: false, includeProgress: true }, {
      ok: true, runId: expect.stringMatching(/\S/), progress: { receipt: 'pass', submit: 'pass', finish: 'pass' },
    }],
    [{ includeTrace: true }, {
      ok: true, runId: expect.stringMatching(/\S/), progress: { receipt: 'pass', submit: 'pass', finish: 'pass' },
      trace: { counts: { receipt: 3, submit: 2, finish: 1 }, omitted: 0, events: [
        pass('receipt'), pass('submit'), pass('receipt'), pass('submit'), pass('receipt'), pass('finish'),
      ] },
    }],
  ] as const)('从回执起跑仅略过首次提交，后两轮仍整轮写入 %j', async (options, expected) => {
    const run = await open([batch, click('finish')], 'resume');
    expect(await read('receipt')).toEqual({ text: '上批已受理', truncated: false });
    expect(events).toEqual([]);
    const result = await run({ ...options, fromStepId: 'receipt' });
    expect(await read('receipt')).toEqual({ text: '已受理 2', truncated: false });
    await checkLedger('受理1 受理2', ['submit/true', 'submit/true', 'finish/true']);
    expect(result).toEqual(expected);
  }, 20_000);
});
