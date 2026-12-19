import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contractDom, contractReports, fullLocator, scriptOf } from './helpers/independent-ui-contract';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe('independent typed form preservation across pick-mode rendering', () => {
  it.each(['pick', 'cancel-pick'])('keeps unsaved text and timeout through %s, then commits them on Save', async outcome => {
    const app = await contractDom(); cleanups.push(app.close);
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
    app.import(scriptOf({ id: 'pick-preserve-fields', type: 'waitUntil', source: 'agent', target: 'main', params: { timeoutMs: 5000, assertion: { kind: 'textContains', locator: fullLocator, value: 'Original' } } }));
    await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="pick-preserve-fields"]')).toBeTruthy());
    (app.document.querySelector('[data-cfg-node="pick-preserve-fields"]') as HTMLElement).click(); app.click('edit');
    app.set('assertion.value', 'Typed before pick'); app.set('params.timeoutMs', '7777'); app.click('pick');
    await vi.waitFor(() => expect(app.requests.filter(request => request.method === 'startPick')).toHaveLength(1));
    const picked = { css: '#picked-later', xpath: '//*[@id="picked-later"]', name: 'Picked later', role: 'status' };
    if (outcome === 'pick') app.emit('pick', { locator: picked, targetId: 'nested' });
    else app.click('cancel-pick');
    await vi.waitFor(() => expect(app.document.querySelector('[data-pick-mode]')).toBeNull());
    const value = (app.document.querySelector('[data-edit-field="assertion.value"]') as HTMLInputElement).value;
    const timeout = (app.document.querySelector('[data-edit-field="params.timeoutMs"]') as HTMLInputElement).value;
    expect.soft(value).toBe('Typed before pick'); expect.soft(timeout).toBe('7777');
    app.click('save-edit'); const exported = await app.exported();
    expect.soft(exported.steps[0].params.assertion.value).toBe('Typed before pick'); expect.soft(exported.steps[0].params.timeoutMs).toBe(7777);
    expect(exported.steps[0].params.assertion.locator).toEqual(outcome === 'pick' ? picked : fullLocator);
    expect(exported.steps[0].target).toBe(outcome === 'pick' ? 'nested' : 'main');
    writeFileSync(join(contractReports, `pick-preserve-fields-${outcome}.json`), JSON.stringify({ form: { value, timeout }, exported }, null, 2));
  });
});
