import { expect, it, vi } from 'vitest';
import { ScreenshotQueue } from '../src/cdp/screenshot-queue';
import { pollObservation } from '../src/util/observation';

// Observe both the caller's deadline and the underlying queue request. A caller
// can time out even while the queue still intends to paint its abandoned frame.
function observe(request: Promise<unknown>) {
  const settled = vi.fn();
  void request.then(value => settled('returned', value), error => settled('rejected', error));
  return settled;
}

function expectStopped(settled: ReturnType<typeof observe>) {
  expect(settled).toHaveBeenCalledTimes(1);
  expect(settled).toHaveBeenCalledWith('rejected', expect.any(Error));
  expect(String(settled.mock.calls[0][1])).toMatch(
    /超时|时限|过期|未完成|未结束|未返回|未回复|未释放|清理|占用|仍在|忙|timeout|timed out|deadline|expired|pending|busy|in flight|unanswered/i,
  );
}

it.each([true, false])('a timed-out preview retains its physical screen until cleanup (next read-only=%s)', async readOnly => {
  const queue = new ScreenshotQueue();
  const history: string[] = [];
  let clear!: () => void;
  const cleaning = new Promise<void>(resolve => { clear = resolve; });
  let screen = 'plain';
  const capture = (label: string) => async () => {
    history.push(label + ':' + screen);
    return screen;
  };
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    const owner = observe(pollObservation(5000, () => queue.run(async () => {
      history.push('entered');
      screen = 'outlined';
      try { return { passed: true }; }
      finally {
        history.push('cleaning');
        await cleaning;
        screen = 'plain';
        history.push('released');
      }
    }, false), () => new Error('Preview timed out')));
    await tick(0);
    expect(history).toEqual(['entered', 'cleaning']);

    let queued!: ReturnType<typeof observe>;
    const abandoned = observe(pollObservation(1000, async () => {
      const request = queue.run(capture('expired highlight'), false);
      queued = observe(request);
      await request;
      return { passed: true };
    }, () => new Error('Queued highlight timed out')));
    await tick(1000);
    expectStopped(abandoned);
    expectStopped(queued);
    await tick(3999);
    expect(owner).not.toHaveBeenCalled();
    await tick(1);
    expectStopped(owner);
    expect(history).toEqual(['entered', 'cleaning']);

    // A later independent caller has no inherited polling signal. It must not
    // wait forever or capture the first preview's still-visible outline.
    const later = observe(queue.run(capture('later'), readOnly));
    await tick(5000);
    expectStopped(later);
    expect(history).toEqual(['entered', 'cleaning']);
    clear();
    await tick(0);
    const restored = observe(queue.run(capture('restored'), readOnly));
    await tick(0);
    expect(restored).toHaveBeenCalledWith('returned', 'plain');
    await tick(10_001);
    expect(history).toEqual(['entered', 'cleaning', 'released', 'restored:plain']);
    for (const result of [owner, abandoned, queued, later]) expectStopped(result);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    clear();
    try { await tick(0); } finally { vi.useRealTimers(); }
  }
});
