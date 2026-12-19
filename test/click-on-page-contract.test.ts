// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { Page } from 'playwright';
import { clickOnPage } from '../src/cdp/targets';

function controlledPage(dispatched: () => Promise<void>, firstCount = 1) {
  document.body.innerHTML = '<button id="submit" data-testid="submit" style="border:0px solid" type="button">Submit</button>';
  const button = document.querySelector('button')!;
  button.getBoundingClientRect = () => ({ x: 10, y: 10, left: 10, top: 10, right: 40, bottom: 30, width: 30, height: 20, toJSON() {} });
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => button });
  const elements = new WeakMap<object, HTMLButtonElement>();
  const evaluate = vi.fn(async (read: (element: HTMLButtonElement, argument: unknown) => unknown, argument?: unknown) => {
    // Playwright unwraps an ElementHandle argument to its renderer element for the callback.
    const rendererArgument = argument && typeof argument === 'object' ? elements.get(argument) ?? argument : argument;
    return read(button, rendererArgument);
  });
  const pinned = {
    evaluate, waitForElementState: vi.fn(async () => {}), scrollIntoViewIfNeeded: vi.fn(async () => {}),
    hover: vi.fn(async () => {}), click: vi.fn(dispatched), dispose: vi.fn(async () => {}),
  };
  elements.set(pinned, button);
  const node = {
    count: vi.fn(async () => firstCount), nth: vi.fn(), isVisible: vi.fn(async () => true),
    evaluate, evaluateHandle: vi.fn(async () => pinned),
    click: vi.fn(dispatched),
  };
  node.nth.mockReturnValue(node);
  const fallback = { ...node, count: vi.fn(async () => 1) };
  fallback.nth = vi.fn(() => fallback);
  const mouseClick = vi.fn(async () => { await dispatched(); });
  const page = {
    locator: vi.fn(() => node), getByTestId: vi.fn(() => fallback),
    getByRole: vi.fn(() => fallback), getByText: vi.fn(() => fallback), getByLabel: vi.fn(() => fallback),
    mouse: { move: vi.fn(async () => {}), click: mouseClick, down: vi.fn(async () => {}), up: vi.fn(dispatched) },
  } as unknown as Page;
  return { page, node, fallback, mouseClick };
}

describe('non-idempotent native click dispatch', () => {
  it('does not dispatch a coordinate fallback after the first click may have succeeded', async () => {
    let effects = 0;
    const f = controlledPage(async () => { effects += 1; throw new Error('transport lost after submission'); });
    await expect(clickOnPage(f.page, { css: '#submit', testId: 'submit' })).rejects.toThrow('transport lost');
    expect(effects).toBe(1);
    expect(f.mouseClick).not.toHaveBeenCalled();
    expect(f.fallback.count).not.toHaveBeenCalled();
  });

  it('can choose another locator before any action was dispatched', async () => {
    let effects = 0;
    const f = controlledPage(async () => { effects += 1; }, 0);
    await clickOnPage(f.page, { css: '#old-selector', testId: 'submit' });
    expect(effects).toBe(1);
    expect(f.fallback.count).toHaveBeenCalledOnce();
    expect(f.mouseClick).not.toHaveBeenCalled();
  });
});
