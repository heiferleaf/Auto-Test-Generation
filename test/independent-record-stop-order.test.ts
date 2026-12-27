import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Browser } from 'playwright';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { REC_BUF, RECORD_DRAIN } from '../src/recorder/inject';
import type { InteractionEvent } from '../src/recorder/recorder';
import { JSDOM, type TestDom } from './helpers/dom';

afterEach(() => { vi.restoreAllMocks(); });

async function recordWindows(
  onDrain: (id: string) => Promise<void>,
  onEvent?: (event: InteractionEvent) => void,
  evaluate?: (id: string, read: (renderer?: TestDom['window']) => unknown, source: string, renderer: TestDom['window']) => Promise<unknown>,
  ids = ['open', 'submit'],
) {
  // Run actual DOM listeners. The transport can delay either renderer execution or delivery of its response.
  const windows = ids.map(id => new JSDOM(
    '<input id="note" aria-label="Note"><button id="' + id + '">' + id + '</button>', { runScripts: 'outside-only' },
  ).window);
  const clickReplies: string[] = [];
  const pages: Array<{
    url(): string; title(): Promise<string>; isClosed(): boolean; context(): unknown; evaluate(expression: string): Promise<unknown>;
  }> = ids.map((id, index) => ({
    url: () => 'https://fixture.invalid/' + id,
    title: async () => id,
    isClosed: () => false,
    context: () => context,
    evaluate: async (expression: string) => {
      const read = (renderer = windows[index]) => renderer.eval(expression);
      const result = evaluate ? await evaluate(id, read, expression, windows[index]) : read();
      if (Array.isArray(result) && result.length) await onDrain(id);
      if (Array.isArray(result) && result.some(event => event?.type === 'click')) clickReplies.push(id);
      return result;
    },
  }));
  const context = {
    pages: () => pages,
    newCDPSession: async (candidate: typeof pages[number]) => ({
      send: async () => ({ targetInfo: { targetId: ids[pages.indexOf(candidate)], type: 'page' } }),
      detach: async () => {},
    }),
  };
  let connected = true;
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context], isConnected: () => connected, close: async () => {},
  });
  vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => new Response(JSON.stringify(
    String(input).endsWith('/json') ? ids.map((id, i) => ({ id, type: 'page', title: id, url: pages[i].url() })) : {},
  )));
  const adapter = new PlaywrightCdpAdapter();
  onTestFinished(async () => {
    await adapter.disconnect();
    for (const win of windows) win.close();
  });
  await adapter.connect({ port: 9222 });
  expect(adapter.listTargets().map(t => t.id)).toEqual(ids);
  await adapter.startRecording(onEvent);
  await vi.waitFor(() => expect(windows.every(w => w.eval('window.__recActive === true'))).toBe(true));
  return {
    adapter, windows, clickReplies,
    click(id: string) { windows[ids.indexOf(id)].document.querySelector('button')!.click(); },
    typeNote(id: string, value: string, blur = true) {
      const window = windows[ids.indexOf(id)];
      const input = window.document.querySelector('input')!;
      input.focus();
      input.value = value;
      input.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
      if (blur) input.blur();
    },
    disconnect() { connected = false; browser.emit('disconnected'); },
  };
}

const disconnectDeadlineMs = 5000; // UC-05 明确给出的失联后采集上限。

it('录制中断线，五秒内停止读值并丢弃未交付的操作', async () => {
  vi.useFakeTimers();
  try {
    let connected = true;
    const { windows: [page], typeNote, disconnect } = await recordWindows(
      async () => {}, undefined, async (_, read) => {
        if (!connected) throw new Error('Controlled transport closed');
        return read();
      }, ['main'],
    );
    // JSDOM 有独立时钟。让页面和控制端从断线起经过相同的时间。
    if (page.Date !== Date) vi.spyOn(page.Date, 'now').mockImplementation(() => Date.now());
    const reads = vi.spyOn(page.document.querySelector('input')!, 'value', 'get');
    typeNote('main', '未交付');
    expect(reads).toHaveBeenCalled();
    expect(Reflect.get(page, REC_BUF)).toMatchObject([{ type: 'fill', params: { value: '未交付' } }]);
    connected = false;
    disconnect();
    await vi.advanceTimersByTimeAsync(disconnectDeadlineMs);
    expect(page.eval('Boolean(window.__recActive)')).toBe(false);
    expect(Reflect.get(page, REC_BUF) ?? []).toEqual([]);
    reads.mockClear();
    typeNote('main', '断线后');
    expect(reads).not.toHaveBeenCalled();
    expect(Reflect.get(page, REC_BUF) ?? []).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it('断线五秒后才在新页面执行的录制初始化不能读取输入或留下事件', async () => {
  const { window: late } = new JSDOM('<input id="note" aria-label="Note">', { runScripts: 'outside-only' });
  onTestFinished(() => late.close());
  const pending: Array<() => unknown> = [];
  const { adapter, windows: [original], typeNote, disconnect } = await recordWindows(
    async () => {}, undefined, async (_, run) => {
      pending.push(() => run(late));
      return run();
    }, ['fresh'],
  );
  typeNote('fresh', 'on time');
  const startup = pending.slice();
  expect(await adapter.stopRecording()).toMatchObject([{ type: 'fill', params: { value: 'on time' } }]);
  // 正常录完的文档确实装过采集器，尾批交付后可以确认空读。新文档没有这份凭据。
  expect(original.eval('window.__recInstalled')).toBe(true);
  expect(original.eval(RECORD_DRAIN)).toEqual([]);
  const disconnectedAt = Date.now();
  disconnect();
  const input = late.document.querySelector('input')!;
  const reads = vi.spyOn(input, 'value', 'get');
  expect(Reflect.get(late, REC_BUF)).toBeUndefined();
  expect(late.eval(RECORD_DRAIN)).toBeNull();
  // Replay only the startup traffic to a delayed renderer. Any prefix could be the last delivery.
  vi.spyOn(late.Date, 'now').mockReturnValue(disconnectedAt + disconnectDeadlineMs);
  expect(startup.length).toBeGreaterThan(0);
  for (const deliver of startup) {
    await deliver();
    expect(late.eval('Boolean(window.__recActive)')).toBe(false);
    input.focus();
    input.value = 'after expiry';
    input.dispatchEvent(new late.InputEvent('input', { bubbles: true }));
    input.blur();
    expect(late.eval('Boolean(window.__recActive)')).toBe(false);
    // 先检查尚未排空的原缓冲，避免排空本身掩盖了过期请求留下的事件。
    const installed = late.eval('window.__recInstalled === true');
    expect(Reflect.get(late, REC_BUF)).toEqual(installed ? [] : undefined);
    expect(late.eval(RECORD_DRAIN)).toEqual(installed ? [] : null);
    expect.soft(reads).toHaveBeenCalledTimes(0);
  }
});

async function returnLast(id: string, slower: string) {
  if (id === slower) await new Promise<void>(resolve => setImmediate(resolve));
}

it.each(['open', 'submit'])('keeps window order on stop when the %s window replies last', async slower => {
  const faster = slower === 'open' ? 'submit' : 'open';
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const { adapter, click, clickReplies } = await recordWindows(async id => { if (id === slower) await held; });
  click('open');
  click('submit');
  const stopping = adapter.stopRecording();
  void stopping.catch(() => {});
  try {
    await vi.waitFor(() => expect(clickReplies).toEqual([faster]));
  } finally { release(); }
  const events = await stopping;
  expect(clickReplies).toEqual([faster, slower]);
  expect(events.map(e => [e.target, e.type, e.locator?.name])).toEqual([
    ['open', 'click', 'open'], ['submit', 'click', 'submit'],
  ]);
});

it.each([
  { order: ['submit', 'open'] },
  { order: ['submit', 'open', 'submit'] },
])('retains the actual click sequence $order independently of window enumeration', async ({ order }) => {
  const { adapter, click } = await recordWindows(id => returnLast(id, 'submit'));
  for (const id of order) {
    await delay(6);
    click(id);
  }
  const events = await adapter.stopRecording();
  expect(events.map(e => [e.target, e.type, e.locator?.name])).toEqual(order.map(id => [id, 'click', id]));
});

it('publishes the same interleaved sequence in live updates and the completed history', async () => {
  const live: string[] = [];
  const { adapter, click } = await recordWindows(id => returnLast(id, 'open'), e => live.push(e.target!));
  const order = ['submit', 'open', 'submit'];
  for (const id of order) {
    await delay(6);
    click(id);
  }
  await vi.waitFor(() => expect(live).toHaveLength(3), { timeout: 2500 });
  const history = await adapter.stopRecording();
  expect(live).toEqual(order);
  expect(history.map(e => e.target)).toEqual(order);
});

it('collapses continued typing across drains but preserves edits separated by another window', async () => {
  const live: InteractionEvent[] = [];
  const { adapter, typeNote, click } = await recordWindows(id => returnLast(id, 'submit'), event => live.push(event));
  typeNote('open', 'dra', false);
  await vi.waitFor(() => expect(live[0]?.params?.value).toBe('dra'), { timeout: 2500 });
  typeNote('open', 'draft');
  await delay(6);
  click('submit');
  await delay(6);
  typeNote('open', 'revised');
  await delay(6);
  typeNote('submit', 'other note');
  // The second window has the same field identity. Both its click and its own edit must survive.
  const history = await adapter.stopRecording();
  expect(history.map(e => [e.target, e.type, e.params?.value ?? e.locator?.name])).toEqual([
    ['open', 'fill', 'draft'], ['submit', 'click', 'submit'],
    ['open', 'fill', 'revised'], ['submit', 'fill', 'other note'],
  ]);
});

it('retains a returned window batch when the connection drops during stop', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const replied: string[] = [];
  const { adapter, click, disconnect } = await recordWindows(async id => {
    if (id === 'submit') await pending;
    replied.push(id);
  });
  try {
    click('open');
    click('submit');
    const stopping = adapter.stopRecording();
    await vi.waitFor(() => expect(replied).toEqual(['open']));
    await new Promise<void>(resolve => setImmediate(resolve));
    disconnect();
    const received = await stopping;
    // This is the adapter's local draft. A higher-level client must still flag the incomplete recording.
    expect(received.map(e => e.target)).toEqual(['open']);
    release();
    await vi.waitFor(() => expect(replied).toEqual(['open', 'submit']));
    expect(received.map(e => e.target)).toEqual(['open']);
  } finally {
    release();
  }
});

it('窗口增量读取超时后不叠加在途请求，其他窗口仍可交付，停录报告缺口并释放占用', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let polling = false, pending = 0, peak = 0;
  let firstBatch: unknown;
  const live: InteractionEvent[] = [];
  try {
    const { adapter, click, typeNote, windows } = await recordWindows(async () => {}, event => live.push(event),
      async (id, read, source, renderer) => {
        const active = polling && id === 'submit' && renderer.eval('window.__recActive === true');
        const result = read();
        // 停录请求发出后仍需检查增量读取，直到该页实际停用。停用后的末批排空不算轮询。
        if (active && source.includes('/*atg-record-drain*/')) {
          // 截止时间与点击同毫秒时可能先收到空批。扣住首次点击后，后续空批也计入在途请求。
          if (firstBatch === undefined) {
            if (!Array.isArray(result) || !result.some(event => event?.type === 'click')) return result;
            firstBatch = structuredClone(result);
          }
          peak = Math.max(peak, ++pending);
          try { await held; } finally { pending--; }
        }
        return result;
      });
    polling = true;
    click('submit');
    await vi.advanceTimersByTimeAsync(1000);
    expect(pending).toBe(1);
    expect(firstBatch).toMatchObject([{ type: 'click', locator: { name: 'submit' } }]);
    // 跨过多轮读取期限后才在正常窗口点击，防止只交付最早一轮就通过。
    await vi.advanceTimersByTimeAsync(7000);
    click('open');
    await vi.advanceTimersByTimeAsync(5000);
    expect.soft(peak).toBe(1);
    const delivered = [{ type: 'click', target: 'open', locator: { name: 'open' } }];
    expect.soft(live).toMatchObject(delivered);

    let history: InteractionEvent[] | undefined;
    const stopped = adapter.stopRecording().then(events => { history = events; });
    void stopped.catch(() => {});
    await vi.advanceTimersByTimeAsync(8000);
    expect(history, '停录不应无限等待无法返回的增量回执').toMatchObject(delivered);
    await stopped;
    expect(peak).toBe(1);
    expect(windows[1].eval('window.__recActive === true')).toBe(false);
    polling = false;
    expect(adapter.recordingIssue()).toMatch(/\S/);
    const original = structuredClone(history);
    await adapter.startRecording();
    typeNote('submit', 'retry');
    // 旧回执晚于新一轮输入，不能混入新稿或补写已经返回的历史。
    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(pending).toBe(0);
    expect(live).toMatchObject(delivered);
    expect(history).toMatchObject(delivered);
    expect(await adapter.stopRecording()).toMatchObject([
      { type: 'fill', target: 'submit', params: { value: 'retry' } },
    ]);
    expect(history).toEqual(original);
    expect(adapter.recordingIssue()).toBeUndefined();
  } finally {
    release();
    vi.useRealTimers();
  }
}, 15_000);

it.each(['stop', 'live'])('keeps click order across staggered window reads during %s', async mode => {
  let armed = false;
  let openReadEmpty = false;
  let submitWaiting = false;
  let release!: () => void;
  const busy = new Promise<void>(resolve => { release = resolve; });
  const live: InteractionEvent[] = [];
  const { adapter, click } = await recordWindows(async () => {}, event => live.push(event), async (id, read) => {
    if (!armed) return read();
    if (id === 'submit') {
      submitWaiting = true;
      await busy;
      return read();
    }
    const batch = read();
    if (Array.isArray(batch) && batch.length === 0) openReadEmpty = true;
    return batch;
  });
  armed = true;
  try {
    await vi.waitFor(() => expect(openReadEmpty && submitWaiting).toBe(true), { timeout: 2500 });
    // Only submit can still see its click in this poll. The earlier open click must wait for the next poll.
    click('open');
    await delay(8);
    click('submit');
  } finally {
    armed = false;
    release();
  }
  if (mode === 'live') await vi.waitFor(() => expect(live).toHaveLength(2), { timeout: 2500 });
  else await delay(30);
  const history = await adapter.stopRecording();
  const actions = (events: InteractionEvent[]) => events.map(e => [e.target, e.type, e.locator?.name]);
  const expected = [['open', 'click', 'open'], ['submit', 'click', 'submit']];
  if (mode === 'live') expect(actions(live)).toEqual(expected);
  expect(actions(history)).toEqual(expected);
});

it('counts one final fill for slow typing in a single window without a live listener', async () => {
  const { adapter, typeNote } = await recordWindows(async () => {}, undefined, undefined, ['open']);
  const note = 'invoice';
  // Let the renderer flush between keystrokes while the same input remains focused.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    for (let i = 1; i <= note.length; i++) {
      typeNote('open', note.slice(0, i), false);
      await vi.advanceTimersByTimeAsync(450);
    }
  } finally {
    vi.useRealTimers();
  }
  const history = await adapter.stopRecording();
  expect(history).toMatchObject([{ target: 'open', type: 'fill', params: { value: note } }]);
  const coverage = adapter.lastRecordingCoverage();
  expect(coverage).toMatchObject({
    total: 1, emitted: 1, dropped: 0,
    targets: [{ id: 'open', stats: { emitted: 1, dropped: 0 } }],
  });
});
