import { expect, it, vi } from 'vitest';
import { REC_ACTIVE_OFF, REC_ACTIVE_ON, RECORD_DRAIN, RECORD_INJECT } from '../src/recorder/inject';
import { JSDOM } from './helpers/dom';

it('UC-05 停录后流式更新不再触发整页扫描或保留探测定时器，重启仍发现动态控件', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const { window } = new JSDOM('<main></main><button data-testid="idle">Idle</button>', { runScripts: 'outside-only' });
  const { document } = window;
  const feed = document.querySelector('main')!;
  const idle = document.querySelector('button')!;
  // The target itself has both a periodic task and a DOM observer. Neither belongs to the recorder.
  let ticks = 0;
  let changes = 0;
  const timer = window.setInterval(() => { ticks++; }, 250);
  const observer = new window.MutationObserver(() => { changes++; document.querySelectorAll('main'); });
  observer.observe(feed, { childList: true });
  const scans = [document, document.documentElement, document.body].map(root => vi.spyOn(root, 'querySelectorAll'));
  const stream = async () => {
    const initialTicks = ticks;
    const initialChanges = changes;
    scans.forEach(scan => scan.mockClear());
    for (let i = 0; i < 12; i++) {
      const fragment = document.createElement('span');
      fragment.textContent = 'line ' + i;
      feed.append(fragment);
      await vi.advanceTimersByTimeAsync(250);
    }
    return {
      changes: changes - initialChanges,
      ticks: ticks - initialTicks,
      scans: scans.reduce((total, scan) => total + scan.mock.calls.length, 0),
      timers: vi.getTimerCount(),
    };
  };
  try {
    const baseline = await stream();
    expect(baseline).toMatchObject({ changes: 12, ticks: 12, scans: 12 });
    const buttons: HTMLButtonElement[] = [];
    const nested = document.createElement('button');
    nested.dataset.testid = 'created-while-idle';
    nested.textContent = 'Review';
    const crossed: EventTarget[] = [];
    document.addEventListener('click', event => {
      if (event.composed) crossed.push(event.composedPath()[0]);
    });
    for (let session = 1; session <= 2; session++) {
      window.eval(RECORD_INJECT);
      window.eval(REC_ACTIVE_ON);
      if (session === 2) {
        // No new top-level mutation may be needed to rediscover a subtree added while stopped.
        await vi.advanceTimersByTimeAsync(1000);
        nested.dispatchEvent(new window.MouseEvent('click', { bubbles: true, composed: false }));
        expect(window.eval(RECORD_DRAIN)).toMatchObject([
          { type: 'click', locator: { testId: 'created-while-idle' } },
        ]);
      }
      const host = document.createElement('section');
      const button = document.createElement('button');
      button.dataset.testid = 'shadow-' + session;
      button.textContent = 'Save';
      host.attachShadow({ mode: 'open' }).append(button);
      document.body.append(host);
      buttons.push(button);
      await vi.advanceTimersByTimeAsync(1000);
      const expected = buttons.map(control => ({ type: 'click', locator: { testId: control.dataset.testid } }));
      // A document listener alone cannot receive these events. Both the old and new roots must work.
      for (const control of buttons) {
        control.dispatchEvent(new window.MouseEvent('click', { bubbles: true, composed: false }));
      }
      expect(window.eval(RECORD_DRAIN)).toMatchObject(expected);
      // Native click travels from the root to the document, but represents only one action.
      crossed.length = 0;
      for (const control of buttons) control.click();
      expect(crossed).toHaveLength(buttons.length);
      buttons.forEach((control, index) => expect(crossed[index]).toBe(control));
      expect(window.eval(RECORD_DRAIN)).toMatchObject(expected);
      window.eval(REC_ACTIVE_OFF);
      if (session === 1) {
        const nestedHost = document.createElement('div');
        nestedHost.attachShadow({ mode: 'open' }).append(nested);
        host.shadowRoot!.append(nestedHost);
        buttons.push(nested);
      }
      idle.click();
      for (const control of buttons) {
        control.click();
        control.dispatchEvent(new window.MouseEvent('click', { bubbles: true, composed: false }));
      }
      // Allow pending one-off callbacks to settle before measuring steady-state work.
      await vi.advanceTimersByTimeAsync(3000);
      expect.soft(await stream(), 'idle after recording ' + session).toEqual(baseline);
      expect(window.eval(RECORD_DRAIN)).toEqual([]);
    }
  } finally {
    observer.disconnect();
    window.clearInterval(timer);
    window.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
