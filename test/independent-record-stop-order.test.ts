import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Browser } from 'playwright';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { RECORD_DRAIN } from '../src/recorder/inject';
import type { InteractionEvent } from '../src/recorder/recorder';
import { JSDOM, type TestDom } from './helpers/dom';

afterEach(() => { vi.restoreAllMocks(); });

async function recordWindows(
  onDrain: (id: string) => Promise<void>,
  onEvent?: (event: InteractionEvent) => void,
  evaluate?: (id: string, read: (renderer?: TestDom['window']) => unknown) => Promise<unknown>,
  ids = ['open', 'submit'],
) {
  // Run actual DOM listeners. The transport can delay either renderer execution or delivery of its response.
  const windows = ids.map(id => new JSDOM(
    '<input id="note" aria-label="Note"><button id="' + id + '">' + id + '</button>', { runScripts: 'outside-only' },
  ).window);
  const pages: Array<{
    url(): string; title(): Promise<string>; isClosed(): boolean; context(): unknown; evaluate(expression: string): Promise<unknown>;
  }> = ids.map((id, index) => ({
    url: () => 'https://fixture.invalid/' + id,
    title: async () => id,
    isClosed: () => false,
    context: () => context,
    evaluate: async (expression: string) => {
      const read = (renderer = windows[index]) => renderer.eval(expression);
      const result = evaluate ? await evaluate(id, read) : read();
      if (Array.isArray(result) && result.length) await onDrain(id);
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
  adapter.startRecording(onEvent);
  await vi.waitFor(() => expect(windows.every(w => w.eval('window.__recActive === true'))).toBe(true));
  return {
    adapter,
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

it('断线十秒后才在新页面执行的录制初始化不能读取输入或留下事件', async () => {
  const { window: late } = new JSDOM('<input id="note" aria-label="Note">', { runScripts: 'outside-only' });
  onTestFinished(() => late.close());
  const pending: Array<() => unknown> = [];
  const { adapter, typeNote, disconnect } = await recordWindows(
    async () => {}, undefined, async (_, run) => {
      pending.push(() => run(late));
      return run();
    }, ['fresh'],
  );
  typeNote('fresh', 'on time');
  const startup = pending.slice();
  expect(await adapter.stopRecording()).toMatchObject([{ type: 'fill', params: { value: 'on time' } }]);
  disconnect();
  const input = late.document.querySelector('input')!;
  const reads = vi.spyOn(input, 'value', 'get');
  // Replay only the startup traffic to a delayed renderer. Any prefix could be the last delivery.
  vi.spyOn(late.Date, 'now').mockReturnValue(Date.now() + 10_000);
  expect(startup.length).toBeGreaterThan(0);
  for (const deliver of startup) {
    await deliver();
    input.focus();
    input.value = 'after expiry';
    input.dispatchEvent(new late.InputEvent('input', { bubbles: true }));
    input.blur();
    expect.soft(reads).not.toHaveBeenCalled();
    expect(late.eval(RECORD_DRAIN)).toEqual([]);
  }
});

async function returnLast(id: string, slower: string) {
  if (id === slower) await new Promise<void>(resolve => setImmediate(resolve));
}

it.each(['open', 'submit'])('keeps window order on stop when the %s window replies last', async slower => {
  const { adapter, click } = await recordWindows(id => returnLast(id, slower));
  click('open');
  click('submit');
  const events = await adapter.stopRecording();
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

it('retains a returned window batch when another window goes offline during stop', async () => {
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
