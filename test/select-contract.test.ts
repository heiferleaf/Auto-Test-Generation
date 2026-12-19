import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from './helpers/dom';
import type { Script } from '../src/types/step';
import { sourceModule } from './helpers/independent-default-operation-context';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ sourceModule('src/cdp/adapter.ts')) as typeof import('../src/cdp/adapter');
const { runScript } = await import(/* @vite-ignore */ sourceModule('src/executor/executor.ts')) as typeof import('../src/executor/executor');
afterEach(() => { vi.restoreAllMocks(); });

function script(params: { value?: string; optionText?: string }): Script {
  return { schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps: [{ id: 'select-theme', type: 'select', source: 'agent', locator: { testId: 'theme' }, params }] };
}
describe('selection mode survives the script-to-adapter boundary', () => {
  it('a control in the first legend of a disabled fieldset remains selectable', async () => {
    const dom = new JSDOM('<fieldset disabled><legend><select data-testid="theme"><option value="a">A</option><option value="b">B</option></select></legend></fieldset>', { runScripts: 'outside-only' });
    try {
      dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 120, bottom: 40, width: 120, height: 40, toJSON() {} });
      const adapter = new PlaywrightCdpAdapter();
      prepareTransportConnection(async (code: string) => dom.window.eval(code));
      await adapter.connect({ port: 9222 });
      await adapter.select({ testId: 'theme' }, 'b');
      expect(dom.window.document.querySelector('select')!.value).toBe('b');
    } finally { dom.window.close(); }
  });
  it('an explicit value wins over an optional display label', async () => {
    const adapter = new PlaywrightCdpAdapter(); const select = vi.spyOn(adapter, 'select').mockResolvedValue();
    prepareTransportConnection(); await adapter.connect({ port: 9222 });
    await runScript(adapter, script({ value: '', optionText: 'Empty label' }));
    expect(select).toHaveBeenCalledWith({ testId: 'theme' }, '');
  });
  it('optionText-only steps request selection by exact label', async () => {
    const adapter = new PlaywrightCdpAdapter(); const select = vi.spyOn(adapter, 'select').mockResolvedValue();
    prepareTransportConnection(); await adapter.connect({ port: 9222 });
    await runScript(adapter, script({ optionText: 'Dark label' }));
    expect(select).toHaveBeenCalledWith({ testId: 'theme' }, 'Dark label', { by: 'label' });
  });
  it('a renderer select uses the shared semantic locator and emits one input/change pair', async () => {
    const dom = new JSDOM('<select data-testid="theme" aria-label="Theme"><option value="light">Light</option><option value="dark-value">Dark label</option><option value="">Empty</option></select>', { runScripts: 'outside-only' });
    try {
      dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 120, bottom: 40, width: 120, height: 40, toJSON() {} });
      const select = dom.window.document.querySelector('select')!; const events: string[] = [];
      select.addEventListener('input', () => events.push('input')); select.addEventListener('change', () => events.push('change'));
      const adapter = new PlaywrightCdpAdapter();
      prepareTransportConnection(async (source: string) => dom.window.eval(source));
      await adapter.connect({ port: 9222 });
      await adapter.select({ role: 'combobox', name: 'Theme' }, 'dark-value');
      expect(select.value).toBe('dark-value'); expect(events).toEqual(['input', 'change']);
      events.length = 0;
      await adapter.select({ testId: 'theme' }, '');
      expect(select.value).toBe(''); expect(events).toEqual(['input', 'change']);
      events.length = 0;
      await runScript(adapter, script({ optionText: 'Dark label' }));
      expect(select.value).toBe('dark-value'); expect(events).toEqual(['input', 'change']);
      events.length = 0;
      await expect(adapter.select({ testId: 'theme' }, 'missing')).rejects.toThrow(/选项|option/i);
      expect(select.value).toBe('dark-value'); expect(events).toEqual([]);
      select.multiple = true;
      await expect(adapter.select({ testId: 'theme' }, 'light')).rejects.toThrow(/多选|multiple/i);
      expect(events).toEqual([]); select.multiple = false;
      select.disabled = true;
      await expect(adapter.select({ testId: 'theme' }, 'light')).rejects.toThrow(/禁用|disabled/i);
      expect(events).toEqual([]); select.disabled = false;
      select.style.display = 'none';
      await expect(adapter.select({ testId: 'theme' }, 'light')).rejects.toThrow(/可见|visible/i);
      expect(events).toEqual([]);
    } finally { dom.window.close(); }
  });
});
