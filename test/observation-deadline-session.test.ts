import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { runCli } from '../src/cli';
import type { Script, Step } from '../src/types/step';
import { bounded, ContextFixture, gate } from './helpers/independent-default-operation-context';

const script = (...steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: '账务' }, steps });
const post = (id: string): Step => ({ id, source: 'agent', type: 'eval', params: { code: 'document.querySelector("#manage").click()' } });
const exists = (css: string): Step => ({
  id: 'receipt', source: 'agent', type: 'waitUntil',
  params: { assertion: { kind: 'exists', locator: { css } }, timeoutMs: 100 },
});
const text: Step = { id: 'receipt', source: 'agent', type: 'wait', params: { key: 'idle', durationMs: 100 } };
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function fixture() {
  const f = new ContextFixture();
  const read = gate(), freshRead = gate(), image = gate(), write = gate();
  onTestFinished(async () => {
    read.release(); freshRead.release(); image.release(); write.release();
    try {
      if (vi.isFakeTimers()) await tick(10_001);
    } finally {
      vi.useRealTimers();
      try { await f.stop(); }
      finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
    }
  });
  await f.start();
  vi.useFakeTimers({ now: 0, toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  function run(...steps: Step[]) {
    const work = f.session.playback(script(...steps));
    const returned = vi.fn();
    void work.then(value => returned(value), error => returned(error));
    return {
      pending() { expect(returned).not.toHaveBeenCalled(); },
      result() { expect(returned, '共享会话没有结束本次运行').toHaveBeenCalledOnce(); return work; },
    };
  }
  return { f, read, freshRead, image, write, run };
}

describe.each([text, exists('#manage')])('共享会话 $type', wait => {
  it('同一页及时返回后只登记一次', async () => {
    const { f, run } = await fixture();
    const work = run(wait, post('fresh'));
    await tick(1000);
    expect(await work.result()).toMatchObject({ ok: true });
    expect(f.session.state.run?.steps).toEqual({ receipt: 'pass', fresh: 'pass' });
    expect(f.counts()).toEqual({ A: 1, B: 0 });
    expect(f.a.window.document.querySelector('#status').textContent).toBe('completed:A:1');
    await tick(10_001);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { late: '成功', when: '等待中' }, { late: '拒绝', when: '等待中' },
    { late: '成功', when: '已结束' }, { late: '拒绝', when: '已结束' },
  ])('读取失联时不再找高亮或取图，新一轮$when时收到旧的$late', async ({ late, when }) => {
    const { f, read, freshRead, image, run } = await fixture();
    // Delay the renderer's actual answer. Failure evidence from this same page would also hang.
    const page = f.a.window as { eval(source: string): unknown };
    const evaluate = page.eval.bind(page);
    const entered = vi.fn();
    void read.entered.then(entered);
    const renderer = vi.spyOn(page, 'eval').mockImplementationOnce(async source => {
      const value = evaluate(source);
      await read.wait();
      if (late === '拒绝') throw new Error('late renderer rejection');
      return value;
    });
    f.captureGate = image;
    const capture = vi.spyOn(f.adapter, 'captureRunScene');
    const locate = vi.spyOn(f.adapter, 'locateVisual');
    const first = run(wait, post('forbidden'));
    await tick(99);
    first.pending();
    expect(entered).toHaveBeenCalledOnce();
    expect(f.trace.filter(event => event.operation === 'evaluate')).toHaveLength(1);
    expect(f.counts()).toEqual({ A: 0, B: 0 });
    await tick(1);
    expect(capture).not.toHaveBeenCalled();
    expect(locate).not.toHaveBeenCalled();
    expect(f.trace.some(event => event.operation === 'screenshot')).toBe(false);
    const failed = await first.result();
    expect(failed).toMatchObject({ ok: false, failedStepId: 'receipt', error: expect.stringMatching(/超时|时限|期限|timed?\s*out|deadline/i) });
    const previous = f.session.state.run!;
    expect(previous.steps).toEqual({ receipt: 'fail' });
    expect(previous.failure?.stepId).toBe('receipt');
    expect(previous.failure?.pngBase64).toBeUndefined();
    expect(previous.failure?.rect).toBeUndefined();
    expect(f.counts()).toEqual({ A: 0, B: 0 });

    // Restore the target for an independent run while the first response is still outstanding.
    f.captureGate = undefined;
    renderer.mockImplementationOnce(async source => {
      const value = evaluate(source);
      await freshRead.wait();
      return value;
    });
    const next = run(wait, post('fresh'));
    await tick(1);
    next.pending();
    const active = structuredClone(f.session.state.run!);
    expect(active.id).not.toBe(previous.id);
    expect(active.steps).toEqual({ receipt: 'running' });
    if (when === '等待中') {
      read.release();
      await tick(1);
      next.pending();
      expect(f.session.state.run).toEqual(active);
      expect(f.counts()).toEqual({ A: 0, B: 0 });
    }
    freshRead.release();
    await tick(1000);
    expect(await next.result()).toMatchObject({ ok: true });
    const current = structuredClone(f.session.state.run!);
    expect(current.id).toBe(active.id);
    expect(current.steps).toEqual({ receipt: 'pass', fresh: 'pass' });
    expect(f.counts()).toEqual({ A: 1, B: 0 });
    const reads = renderer.mock.calls.length;
    if (when === '已结束') read.release();
    await tick(10_001);
    expect(renderer).toHaveBeenCalledTimes(reads);
    expect(f.session.state.run).toEqual(current);
    expect(f.counts()).toEqual({ A: 1, B: 0 });
    expect(f.a.window.document.querySelector('#status').textContent).toBe('completed:A:1');
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('读取正常但未找到时保留原失败原因和现场，不能执行后续动作', async () => {
  const { f, run } = await fixture();
  const query = vi.spyOn(f.adapter, 'query');
  const work = run(exists('#absent'), post('forbidden'));
  await tick(99);
  work.pending();
  expect(query).toHaveBeenCalledWith({ css: '#absent' });
  await tick(1);
  expect(await work.result()).toMatchObject({
    ok: false, failedStepId: 'receipt', error: expect.stringMatching(/未找到|未出现|不存在|未匹配|未命中|not found|missing|no match/i),
  });
  expect(f.session.state.run?.failure?.pngBase64).toBe(Buffer.from('capture:A:count=0').toString('base64'));
  expect(f.counts()).toEqual({ A: 0, B: 0 });
  await tick(10_001);
  expect(vi.getTimerCount()).toBe(0);
});

it('条件及时满足后点击已生效但未回执，原等待期限不能解锁或重复点击', async () => {
  const { f, write } = await fixture();
  vi.useRealTimers();
  f.clickGate = write;
  const click: Step = { id: 'post', source: 'agent', type: 'click', locator: { css: '#manage' } };
  const first = f.session.playback(script(exists('#manage'), click));
  try {
    await bounded(write.entered, 'actual mouse release');
    await new Promise(resolve => setTimeout(resolve, 110));
    expect(f.counts()).toEqual({ A: 1, B: 0 });
    expect(f.session.state.run?.steps).toEqual({ receipt: 'pass', post: 'running' });
    await expect(runCli({ adapter: f.adapter, script: script(post('duplicate')) })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    expect(f.counts()).toEqual({ A: 1, B: 0 });
  } finally {
    write.release();
    await bounded(first, 'write receipt');
  }
  expect(await first).toMatchObject({ ok: true });
  expect(f.session.state.run?.steps).toEqual({ receipt: 'pass', post: 'pass' });
  expect(f.counts()).toEqual({ A: 1, B: 0 });
});
