// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { elementOperationSource } from '../src/cdp/dom-query';
import { RECORD_DRAIN, RECORD_INJECT, REC_ACTIVE_OFF, REC_ACTIVE_ON } from '../src/recorder/inject';
import type { InteractionEvent } from '../src/recorder/recorder';

it('open Shadow 内先后点击 Run、Run、Stop，每次录制只指向实际点击的按钮', () => {
  const host = document.createElement('div');
  const root = host.attachShadow({ mode: 'open' });
  const run = document.createElement('button');
  run.textContent = 'Run';
  const stop = document.createElement('button');
  stop.textContent = 'Stop';
  root.append(run, stop);
  document.body.append(host);
  try {
    new Function(RECORD_INJECT)();
    new Function(REC_ACTIVE_ON)();
    run.click();
    run.click();
    stop.click();
    const events = new Function(`return (${RECORD_DRAIN})`)() as InteractionEvent[];
    expect(events.map(event => event.type)).toEqual(['click', 'click', 'click']);
    const buttons = [run, run, stop];
    events.forEach((event, index) => {
      // Resolve the returned locator with the product's Shadow-aware query and compare actual node identity.
      expect(event.locator).toBeDefined();
      const source = elementOperationSource(event.locator!, 'return el;', { requireUnique: true });
      expect(new Function(`return ${source}`)()).toBe(buttons[index]);
    });
  } finally {
    new Function(REC_ACTIVE_OFF)();
    host.remove();
  }
});
