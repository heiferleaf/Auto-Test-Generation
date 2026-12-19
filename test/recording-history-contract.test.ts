import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { RECORD_DRAIN } from '../src/recorder/inject';
import type { InteractionEvent } from '../src/recorder/recorder';

afterEach(() => { vi.useRealTimers(); });

describe('adapter recording history handoff', () => {
  it('stop waits for a drain already in flight and preserves event order', async () => {
    vi.useFakeTimers();
    let drains = 0;
    let release!: (events: InteractionEvent[]) => void;
    const first = new Promise<InteractionEvent[]>(resolve => { release = resolve; });
    const click: InteractionEvent = { type: 'click', locator: { testId: 'first' } };
    const tail: InteractionEvent = { type: 'click', locator: { testId: 'second' } };
    const target = { evaluate: vi.fn(async (source: string) => {
      if (source !== RECORD_DRAIN) return true;
      drains += 1;
      if (drains === 1) return [];
      if (drains === 2) return first;
      return [tail];
    }) };
    const adapter = new PlaywrightCdpAdapter();
    const internal = adapter as any;
    internal.targets = [{ info: { id: 'main', type: 'page' }, target }];
    vi.spyOn(internal, 'startTargetWatch').mockImplementation(() => {});
    vi.spyOn(internal, 'injectRecorderIntoTargets').mockImplementation(() => {});
    adapter.startRecording(() => {});
    await vi.advanceTimersByTimeAsync(250);
    const stopping = adapter.stopRecording();
    await vi.advanceTimersByTimeAsync(1);
    release([click]);
    expect((await stopping).map(event => event.locator?.testId)).toEqual(['first', 'second']);
  });
  it('stop returns already pushed history plus the final undrained tail exactly once', async () => {
    vi.useFakeTimers();
    let buffer: InteractionEvent[] = [];
    const target = { evaluate: vi.fn(async (source: string) => {
      if (source !== RECORD_DRAIN) return true;
      const events = buffer; buffer = []; return events;
    }) };
    const adapter = new PlaywrightCdpAdapter();
    const internal = adapter as any;
    internal.targets = [{ info: { id: 'main', type: 'page' }, target }];
    // Keep this test on the real incremental-drain/stop path without opening a CDP connection.
    vi.spyOn(internal, 'startTargetWatch').mockImplementation(() => {});
    vi.spyOn(internal, 'injectRecorderIntoTargets').mockImplementation(() => {});
    const pushes: InteractionEvent[] = [];
    adapter.startRecording(event => pushes.push(event));
    await Promise.resolve();
    const click: InteractionEvent = { type: 'click', locator: { testId: 'submit' } };
    buffer = [click, click];
    await vi.advanceTimersByTimeAsync(250);
    expect(pushes).toHaveLength(2);
    buffer = [{ type: 'fill', locator: { testId: 'input' }, params: { value: 'final' } }];
    const history = await adapter.stopRecording();
    expect(history.map(event => event.type)).toEqual(['click', 'click', 'fill']);
    expect(history.every(event => event.target === 'main')).toBe(true);
    expect(pushes).toHaveLength(2);
  });
});
