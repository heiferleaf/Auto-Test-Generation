import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contractDom, contractReports, fullLocator, scriptOf } from './helpers/independent-ui-contract';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('independent native editor draft cancellation and explicit commit', () => {
  it.each(['X', 'Escape'])('discards changed kind/value on %s, then commits only after the explicit save control', async method => {
    const app = await contractDom(); cleanups.push(app.close);
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
    const original = { id: 'draft-step', type: 'assert' as const, source: 'agent' as const, params: { assertion: { kind: 'textContains' as const, value: '原条件', locator: fullLocator } } };
    app.import(scriptOf(original)); await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="draft-step"]')).toBeTruthy());
    const open = () => { (app.document.querySelector('[data-cfg-node="draft-step"]') as HTMLElement).click(); app.click('edit'); };
    const select = (kind: string) => {
      const field = app.document.querySelector('[data-edit-field="assertion.kind"]') as HTMLSelectElement;
      field.value = kind; field.dispatchEvent(new app.dom.window.Event('change', { bubbles: true }));
    };
    open(); app.set('assertion.value', '未保存临时文本'); select('visible');
    if (method === 'X') app.click('close-inspector');
    else app.document.querySelector('#app')!.dispatchEvent(new app.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(app.document.querySelector('[data-detail-open="true"]')).toBeNull();
    const afterCancel = await app.exported();
    expect.soft(afterCancel.steps[0]).toEqual(original);
    open(); select('textContains'); app.set('assertion.value', ' 已保存的新期望 '); app.click('save-edit');
    const afterSave = await app.exported();
    expect(afterSave.steps[0].params.assertion).toEqual({ kind: 'textContains', locator: fullLocator, value: ' 已保存的新期望 ' });
    writeFileSync(join(contractReports, `draft-${method}.json`), JSON.stringify({ original, afterCancel, afterSave }, null, 2));
  });
});
