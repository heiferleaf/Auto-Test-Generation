import { describe, expect, it, onTestFinished } from 'vitest';
import type { Page } from 'playwright';
import { clickOnPage } from '../src/cdp/targets';
import { independentDom } from './helpers/independent-dom';

function controlledPage(loseReply = false) {
  const { window } = independentDom(
    '<button id="submit" data-testid="submit" style="border:0px solid" type="button">Submit</button>',
  ) as { window: Window & typeof globalThis };
  onTestFinished(() => window.close());
  const { document } = window;
  const button = document.querySelector('button')!;
  const events: string[] = [];
  const dispatches: string[] = [];
  for (const type of ['mousedown', 'mouseup', 'click']) button.addEventListener(type, () => events.push(type));
  button.scrollIntoView = () => {};
  document.elementFromPoint = (x, y) => {
    const r = button.getBoundingClientRect();
    return button.isConnected && x >= r.left && x < r.right && y >= r.top && y < r.bottom ? button : null;
  };
  let x = 0, y = 0, pressed: Element | null = null;
  function send(type: string) {
    const hit = document.elementFromPoint(x, y);
    hit?.dispatchEvent(new window.MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
    return hit;
  }
  const move = async (left: number, top: number) => { x = left; y = top; send('mousemove'); };
  const down = async () => {
    dispatches.push('down');
    pressed = send('mousedown');
  };
  const up = async () => {
    dispatches.push('up');
    const released = send('mouseup');
    if (released && pressed === released) send('click');
    pressed = null;
    // Lose the transport reply only after the renderer has processed the release.
    if (loseReply) throw new Error('socket closed');
  };
  const mouseClick = async (left: number, top: number) => {
    await move(left, top);
    await down();
    await up();
  };
  async function clickElement(el: Element) {
    const box = el.getBoundingClientRect();
    await move(box.left + box.width / 2, box.top + box.height / 2);
    await down();
    await up();
  }

  // Run both page and element expressions in the same isolated DOM. A handle can also represent null.
  const handles = new WeakMap<object, unknown>();
  function unwrap(value: unknown): unknown {
    if (!value || typeof value !== 'object') return value;
    if (handles.has(value)) return handles.get(value);
    if (Array.isArray(value)) return value.map(unwrap);
    if (Object.getPrototypeOf(value) !== Object.prototype) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unwrap(item)]));
  }
  async function run(expression: unknown, ...args: unknown[]) {
    const fn = window.eval(typeof expression === 'function' ? '(' + String(expression) + ')' : String(expression));
    return typeof fn === 'function' ? fn(...args) : fn;
  }
  function pin(value: unknown) {
    const el = value instanceof window.Element ? value : null;
    const evaluate = async (fn: unknown, arg?: unknown) => {
      if (!handles.has(handle)) throw new Error('Disposed handle');
      return run(fn, value, unwrap(arg));
    };
    const handle = {
      asElement: (): object | null => el && handle,
      evaluate,
      evaluateHandle: async (fn: unknown, arg?: unknown): Promise<object> => pin(await evaluate(fn, arg)),
      waitForElementState: async () => {
        if (!el?.isConnected || el.matches(':disabled')) throw new Error('Unavailable element');
      },
      scrollIntoViewIfNeeded: async () => el!.scrollIntoView(),
      click: async () => clickElement(el!),
      dispose: async () => { handles.delete(handle); },
    };
    handles.set(handle, value);
    return handle;
  }
  function locator(selector: string, index?: number) {
    const matches = () => {
      const all = Array.from(document.querySelectorAll(selector));
      if (index === undefined) return all;
      const el = all.at(index);
      return el ? [el] : [];
    };
    const one = () => {
      const found = matches();
      if (found.length !== 1) throw new Error('Expected one element for ' + selector);
      return found[0];
    };
    const evaluate = (fn: unknown, arg?: unknown) => run(fn, one(), unwrap(arg));
    return {
      count: async () => matches().length,
      first: (): object => locator(selector, 0),
      nth: (n: number): object => locator(selector, n),
      isVisible: async () => matches().some(el => el.getClientRects().length > 0),
      evaluate,
      evaluateAll: (fn: unknown, arg?: unknown) => run(fn, matches(), unwrap(arg)),
      evaluateHandle: async (fn: unknown, arg?: unknown) => pin(await evaluate(fn, arg)),
      click: () => clickElement(one()),
    };
  }
  const evaluate = (fn: unknown, arg?: unknown) => run(fn, unwrap(arg));
  const page = {
    evaluate,
    evaluateHandle: async (fn: unknown, arg?: unknown) => pin(await evaluate(fn, arg)),
    locator, getByTestId: (id: string) => locator('[data-testid="' + id + '"]'),
    mouse: { move, click: mouseClick, down, up },
  };
  return { page: page as unknown as Page, events, dispatches };
}

describe('non-idempotent native click dispatch', () => {
  it('never sends a second press after losing the reply to a submitted click', async () => {
    const f = controlledPage(true);
    const uncertain = /(?:结果|回执)尚?(?:未确认|不确定|未知|丢失)|(?:outcome|result|receipt).{0,16}(?:unknown|uncertain|unconfirmed|lost)|(?:unknown|uncertain|unconfirmed) (?:outcome|result)/i;
    await expect(clickOnPage(f.page, { css: '#submit', testId: 'submit' })).rejects.toThrow(uncertain);
    expect(f.events).toEqual(['mousedown', 'mouseup', 'click']);
    // Count attempted presses even when a retry would miss the button.
    expect(f.dispatches).toEqual(['down', 'up']);
  });

  it('can choose another locator before any action was dispatched', async () => {
    const f = controlledPage();
    await clickOnPage(f.page, { css: '#old-selector', testId: 'submit' });
    expect(f.events).toEqual(['mousedown', 'mouseup', 'click']);
    expect(f.dispatches).toEqual(['down', 'up']);
  });
});
