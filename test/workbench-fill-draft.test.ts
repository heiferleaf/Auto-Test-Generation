import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runScript } from '../src/executor/executor';
import type { Script } from '../src/types/step';
import { contractDom } from './helpers/independent-ui-contract';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('工作台保存导入的 fill 草稿', () => {
  it.each([
    { title: '只打开并保存', rename: false, initial: undefined, edits: [] },
    { title: '只修改定位名称', rename: true, initial: undefined, edits: [] },
    { title: '为未配置的普通输入填写文字', rename: false, initial: undefined, edits: ['New memo'] },
    { title: '在缺值草稿的同次编辑中先输入再删空', rename: false, initial: undefined, edits: ['Temporary memo', ''] },
    { title: '把已填写的普通输入明确删空', rename: false, initial: 'Old memo', edits: [''] },
  ])('$title', async ({ rename, initial, edits }) => {
    const app = await contractDom(1);
    try {
      const effects: string[] = [];
      const target = app.document.createElement('input');
      target.value = 'keep this text';
      const observedInputs: string[] = [];
      target.addEventListener('input', () => observedInputs.push(target.value));
      const unexpected = () => { throw new Error('Unexpected adapter call in fill draft test'); };
      const adapter: CdpAdapter = {
        async click() { effects.push('click'); },
        async fill(_locator, value) {
          effects.push('fill');
          target.value = value;
          target.dispatchEvent(new app.dom.window.Event('input', { bubbles: true }));
        },
        connect: unexpected, disconnect: unexpected, listTargets: unexpected, selectTarget: unexpected,
        select: unexpected, hover: unexpected, wait: unexpected, eval: unexpected, snapshot: unexpected, query: unexpected,
      };
      app.setPlaybackHandler(async (submitted, from) => {
        await runScript(adapter, submitted, undefined, from);
        return { ok: true };
      });
      const draft: Script = {
        schema: 'electron-auto-test/step/v2', app: { name: 'Fill draft' }, steps: [
          { id: 'first', type: 'click', source: 'agent', locator: { testId: 'focus' } },
          { id: 'text', type: 'fill', source: 'manual', locator: { role: 'textbox', name: 'Memo' },
            ...(initial === undefined ? {} : { params: { value: initial } }),
          },
        ],
      };
      await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
      app.import(draft);
      const node = () => app.document.querySelector<HTMLElement>('[data-cfg-node="text"]');
      await vi.waitFor(() => expect(node()).toBeTruthy());
      node()!.click();
      app.click('edit');
      if (rename) app.set('locator.name', 'Renamed');
      for (const value of edits) app.set('params.value', value);
      app.click('save-edit');

      const exported = await app.exported() as Script;
      const saved = exported.steps[1];
      expect(saved.locator?.name).toBe(rename ? 'Renamed' : 'Memo');
      const expected = edits.at(-1) ?? initial;
      expect.soft(Object.prototype.hasOwnProperty.call(saved.params ?? {}, 'value')).toBe(expected !== undefined);
      expect.soft(saved.params?.value).toBe(expected);
      app.click('run-all');
      await vi.waitFor(() => {
        const notice = app.document.querySelector('[data-run-notice]')?.textContent;
        expect(effects.length > 0 || Boolean(notice)).toBe(true);
        expect(app.document.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(false);
      });
      expect.soft(effects).toEqual(expected === undefined ? [] : ['click', 'fill']);
      expect.soft(target.value).toBe(expected ?? 'keep this text');
      expect.soft(observedInputs).toEqual(expected === undefined ? [] : [expected]);
      if (expected === undefined) expect(app.document.querySelector('[data-run-notice]')?.textContent).toMatch(/params\.value|输入值/);
    } finally {
      await app.close();
    }
  });
});
