import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { SNAPSHOT_COLLECT } from '../src/cdp/dom-query';
import { invokeAction } from '../src/executor/actions';
import { runAssertion } from '../src/executor/assert';
import type { Locator } from '../src/types/step';
import { independentDom } from './helpers/independent-dom';

const locator = { role: 'button', name: '确认订单', textExact: true };
const archived = '<section style="opacity:0"><button id="old" aria-label="确认订单">已作废</button></section>';
const current = '<button id="live" aria-label="确认订单">待支付</button>';

// Supply layout and a renderer transport only. Observe the overlay while the adapter captures the scene.
function fixture(html: string) {
  const { window } = independentDom(html);
  const document: Document = window.document;
  const live = document.getElementById('live');
  if (live) Object.defineProperty(live, 'getBoundingClientRect', { value: () => new window.DOMRect(300, 60, 120, 40) });
  const clicks = vi.fn();
  document.addEventListener('click', clicks);
  const target = {
    evaluate: async (source: string) => window.eval(source),
    snapshot: async () => window.eval(SNAPSHOT_COLLECT),
  };
  const page = {
    screenshot: async () => {
      const frame = document.querySelector<HTMLElement>('[data-atg-highlight="true"]');
      return Buffer.from(frame ? [frame.style.left, frame.style.top].join(',') : 'no frame');
    },
  };
  const adapter = new PlaywrightCdpAdapter();
  const main = { info: { id: 'main', type: 'page' }, page, target };
  Object.assign(adapter, { browser: {}, targets: [main], current: main });
  const capture = async (highlight: Locator) => {
    const result = await adapter.captureRunScene({ highlight });
    expect(document.querySelector('[data-atg-highlight], [data-atg-hl-hit]')).toBeNull();
    return result.toString();
  };
  return { window, document, adapter, capture, clicks, close: () => window.close() };
}

afterEach(() => { vi.useRealTimers(); });

describe('同一文档内按角色和名称观察业务按钮', () => {
  it.each([
    ['隐藏副本在前', archived + current],
    ['可见按钮在前', current + archived],
  ])('%s时断言、正文和配图应指向同一个可见按钮', async (_, html) => {
    const view = fixture(html);
    try {
      const { adapter } = view;
      expect.soft(await runAssertion(adapter, { kind: 'visible', locator })).toEqual({ passed: true });
      expect.soft(await runAssertion(adapter, { kind: 'textContains', locator, value: '待支付' })).toEqual({ passed: true });
      expect.soft(await runAssertion(adapter, { kind: 'textContains', locator, value: '已作废' })).toEqual({ passed: false });
      expect.soft(await adapter.locateVisual(locator)).toMatchObject({ visible: true, x: 300, y: 60 });
      expect.soft(await view.capture(locator)).toBe('300px,60px');
      expect(view.clicks).not.toHaveBeenCalled();
    } finally { view.close(); }
  });

  it('只有隐藏副本时仍存在，但不可见、没有正文且不能画框', async () => {
    const view = fixture(archived);
    try {
      expect(await runAssertion(view.adapter, { kind: 'exists', locator })).toEqual({ passed: true });
      expect(await runAssertion(view.adapter, { kind: 'visible', locator })).toEqual({ passed: false });
      expect(await runAssertion(view.adapter, { kind: 'textContains', locator, value: '已作废' })).toEqual({ passed: false });
      expect(await view.capture(locator)).toBe('no frame');
    } finally { view.close(); }
  });

  it('等待期间保留隐藏副本，直到同名按钮出现才继续', async () => {
    const view = fixture(archived);
    vi.useFakeTimers({
      toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    try {
      let done = false;
      const waiting = invokeAction(view.adapter, {
        id: 'wait-order', type: 'waitUntil', source: 'agent',
        params: { timeoutMs: 1000, assertion: { kind: 'visible', locator } },
      }).then(() => { done = true; }, error => error);
      await vi.advanceTimersByTimeAsync(300);
      expect(done).toBe(false);
      view.document.body.insertAdjacentHTML('beforeend', current);
      await vi.runAllTimersAsync();
      expect(await waiting).toBeUndefined();
      expect(done).toBe(true);
      expect(view.clicks).not.toHaveBeenCalled();
    } finally { view.close(); }
  });

  it('多个独立可见按钮不任选其一画框', async () => {
    const view = fixture(current + '<button aria-label="确认订单">另一笔</button>');
    try {
      expect(await view.capture(locator)).toBe('no frame');
      expect(view.adapter.lastHighlightStatus()).toMatchObject({ ok: false, reason: 'ambiguous' });
    } finally { view.close(); }
  });

  it('隐藏副本共用深层容器，观察开销随节点数近似线性增长', async () => {
    async function measure(size: number) {
      const copies = '<button aria-label="确认订单">已作废</button>'.repeat(size);
      const view = fixture('<section style="opacity:0">' + '<div>'.repeat(size) + copies +
        '</div>'.repeat(size) + '</section>' + current);
      const styles = vi.spyOn(view.window as Window, 'getComputedStyle');
      try {
        expect(await runAssertion(view.adapter, { kind: 'visible', locator })).toEqual({ passed: true });
        const visible = styles.mock.calls.length;
        styles.mockClear();
        expect(await runAssertion(view.adapter, { kind: 'textContains', locator, value: '待支付' })).toEqual({ passed: true });
        const text = styles.mock.calls.length;
        styles.mockClear();
        expect(await view.capture(locator)).toBe('300px,60px');
        expect(view.clicks).not.toHaveBeenCalled();
        return { visible, text, capture: styles.mock.calls.length };
      } finally {
        styles.mockRestore();
        view.close();
      }
    }
    // Four times the controls and depth produce four times as many nodes. Allow twice that growth.
    const small = await measure(8);
    const large = await measure(32);
    for (const key of ['visible', 'text', 'capture'] as const) {
      expect(small[key]).toBeGreaterThan(0);
      expect.soft(large[key], key + ' style reads ' + small[key] + ' → ' + large[key]).toBeLessThan(8 * small[key]);
    }
  }, 15_000);

  it.each([{ css: 'button' }, { xpath: '//button' }])('结构范围有多个匹配仍拒绝画框 %j', async structural => {
    const view = fixture(archived + current);
    try {
      expect(await view.capture(structural)).toBe('no frame');
      expect(view.adapter.lastHighlightStatus()).toMatchObject({ ok: false, reason: 'ambiguous' });
    } finally { view.close(); }
  });
});
