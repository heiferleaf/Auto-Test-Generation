// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter, type CdpAdapter } from '../src/cdp/adapter';
import type { Script } from '../src/types/step';
import { runAssertion } from '../src/executor/assert';
import { runScript } from '../src/executor/executor';
import { readElementSource, READ_PAGE_TEXT_SOURCE } from '../src/cdp/dom-query';

function domAdapter(): CdpAdapter {
  return {
    async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget() {},
    async click() { throw new Error('condition must not dispatch an action'); },
    async fill() { throw new Error('condition must not dispatch an action'); },
    async select() {}, async hover() {}, async wait() {}, async snapshot() { return []; },
    async query(locator) { return new Function(`return (${readElementSource(locator)})`)(); },
    async eval(code) { return new Function(`return (${code})`)(); },
  };
}

beforeEach(() => {
  document.body.innerHTML = '<button id="ready" aria-label="Continue">Continue</button><p>outside text</p><div id="scope"><span>pending</span></div>';
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, width: 80, height: 20, top: 0, left: 0, right: 80, bottom: 20, toJSON() {} });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('conditions read actual DOM state', () => {
  it('CSS visible and missing XPath have different results on the same DOM', async () => {
    expect(await runAssertion(domAdapter(), { kind: 'visible', locator: { css: '#ready' } })).toEqual({ passed: true });
    expect(await runAssertion(domAdapter(), { kind: 'visible', locator: { xpath: '//*[@id="missing"]' } })).toEqual({ passed: false });
  });

  it('infers native button role/name without requiring an explicit role attribute', async () => {
    const node = await domAdapter().query({ role: 'button', name: 'Continue' });
    expect(node).toMatchObject({ role: 'button', name: 'Continue', tag: 'button' });
  });

  it('a name-only locator does not match the body ancestor of a hidden named button', async () => {
    document.body.innerHTML = '<div hidden><button>Unique action</button></div>';
    expect(await runAssertion(domAdapter(), { kind: 'visible', locator: { name: 'Unique action' } })).toEqual({ passed: false });
  });

  it('visual location uses the recorded structural fallback when a synthetic name is not an accessible name', async () => {
    document.querySelector('#ready')!.setAttribute('data-testid', 'recorded-id');
    const page = { getByRole: () => ({ first: () => ({ boundingBox: async () => null }) }) };
    const target = { evaluate: async (source: string) => new Function(`return (${source})`)() };
    const main = { info: { id: 'main', type: 'page' }, page, target };
    const adapter = new PlaywrightCdpAdapter();
    Object.assign(adapter as any, { browser: {}, targets: [main], current: main });
    const rect = await adapter.locateVisual({ role: 'button', name: 'recorded-id', testId: 'recorded-id', css: '#ready' });
    expect(rect).toMatchObject({ visible: true, x: 0, y: 0, width: 80, height: 20 });
  });

  it('does not treat an element hidden by its ancestor as visible', async () => {
    document.querySelector('#scope')!.setAttribute('style', 'display:none');
    expect(await runAssertion(domAdapter(), { kind: 'visible', locator: { css: '#scope span' } })).toEqual({ passed: false });
  });

  it('finds ordinary page text even when it is not on an interactive snapshot node', async () => {
    expect(await runAssertion(domAdapter(), { kind: 'textContains', value: 'outside text' })).toEqual({ passed: true });
    expect(new Function(`return (${READ_PAGE_TEXT_SOURCE})`)()).toContain('outside text');
  });

  it('element text does not borrow matching text from outside the selected element', async () => {
    expect(await runAssertion(domAdapter(), { kind: 'textContains', locator: { css: '#scope' }, value: 'outside text' })).toEqual({ passed: false });
    document.querySelector('#scope span')!.textContent = 'outside text';
    expect(await runAssertion(domAdapter(), { kind: 'textContains', locator: { css: '#scope' }, value: 'outside text' })).toEqual({ passed: true });
  });

  it.each([
    { kind: 'exists' as const, locator: { css: '#later' }, value: undefined },
    { kind: 'textContains' as const, locator: undefined, value: 'new ordinary text' },
    { kind: 'textContains' as const, locator: { css: '#scope' }, value: 'new ordinary text' },
  ])('waits for a real DOM change: $kind / $locator', async (assertion) => {
    vi.useFakeTimers({
      toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const script: Script = {
      schema: 'electron-auto-test/step/v2', app: { name: 'dom-fixture' },
      steps: [{ id: 'observe', type: 'waitUntil', source: 'agent', params: { timeoutMs: 1000, assertion } }],
    };
    setTimeout(() => {
      const node = document.createElement('p'); node.id = 'later'; node.textContent = 'new ordinary text';
      document.querySelector('#scope')!.appendChild(node);
    }, 300);
    let finished = false;
    const done = runScript(domAdapter(), script).then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(299);
    expect(finished).toBe(false);
    await vi.runAllTimersAsync();
    await done;
    expect(finished).toBe(true);
  });
});
