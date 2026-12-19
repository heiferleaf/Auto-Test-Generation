import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contractDom, contractReports, fullLocator, scriptOf } from './helpers/independent-ui-contract';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function prepared() {
  const app = await contractDom(); cleanups.push(app.close);
  await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
  return app;
}

describe('independent Agent action postcondition and picked-locator draft semantics', () => {
  it('shows and edits click.expect while preserving the separate action and postcondition locators', async () => {
    const app = await prepared();
    const actionLocator = { role: 'button', name: '发送', css: '#send-action', xpath: '//*[@id="send-action"]' };
    const step = { id: 'send-and-expect', type: 'click' as const, source: 'agent' as const, target: 'nested', locator: actionLocator, expect: { kind: 'textContains' as const, locator: fullLocator, value: '旧后置条件' } };
    app.import(scriptOf(step)); await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="send-and-expect"]')).toBeTruthy());
    const node = app.document.querySelector('[data-cfg-node="send-and-expect"]') as HTMLElement;
    expect.soft(node.textContent).toContain('发送'); expect.soft(node.textContent).toContain('旧后置条件');
    node.click(); app.click('edit');
    for (const summary of app.document.querySelectorAll('details:not([open]) > summary')) (summary as HTMLElement).click();
    const fields = [...app.document.querySelectorAll<HTMLInputElement>('[data-edit-area] input, [data-edit-area] textarea')];
    const postValue = fields.find(field => field.value === '旧后置条件');
    expect(postValue, 'postcondition value must have a public editable field').toBeTruthy();
    if (!postValue) return;
    postValue.value = ' 更新后的后置条件 '; postValue.dispatchEvent(new app.dom.window.Event('input', { bubbles: true })); app.click('save-edit');
    const exported = await app.exported();
    expect(exported.steps[0].locator).toEqual(actionLocator);
    expect(exported.steps[0].expect).toEqual({ kind: 'textContains', locator: fullLocator, value: ' 更新后的后置条件 ' });
    expect(exported.steps[0].params?.assertion).toBeUndefined();
    writeFileSync(join(contractReports, 'action-postcondition.json'), JSON.stringify(exported, null, 2));
  });

  it('returns a pick to the editor draft, cancels it on X, and commits locator+target only on explicit save', async () => {
    const app = await prepared();
    const step = { id: 'pick-draft', type: 'assert' as const, source: 'agent' as const, target: 'main', params: { assertion: { kind: 'visible' as const, locator: fullLocator } } };
    const picked = { role: 'button', name: '新目标', css: '#picked-target', xpath: '//*[@id="picked-target"]' };
    app.import(scriptOf(step)); await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="pick-draft"]')).toBeTruthy());
    const open = () => { (app.document.querySelector('[data-cfg-node="pick-draft"]') as HTMLElement).click(); app.click('edit'); };
    const pick = async (count: number) => {
      app.click('pick'); await vi.waitFor(() => expect(app.requests.filter(request => request.method === 'startPick')).toHaveLength(count));
      app.emit('pick', { locator: picked, targetId: 'nested' });
      await vi.waitFor(() => expect(app.document.querySelector('[data-pick-mode]')).toBeNull());
      expect(app.document.querySelector('[data-edit-area]')?.textContent).toContain('新目标');
    };
    open(); await pick(1); app.click('close-inspector');
    const cancelled = await app.exported(); expect.soft(cancelled.steps[0]).toEqual(step);
    open(); await pick(2); app.click('save-edit');
    const committed = await app.exported();
    expect(committed.steps[0]).toMatchObject({ target: 'nested', params: { assertion: { kind: 'visible', locator: picked } } });
    writeFileSync(join(contractReports, 'pick-draft.json'), JSON.stringify({ cancelled, committed }, null, 2));
  });
});
