import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Step } from '../src/types/step';
import { contractDom, contractReports, fullLocator, scriptOf } from './helpers/independent-ui-contract';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function importedEditor(step: Step) {
  const app = await contractDom(); cleanups.push(app.close);
  await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
  app.import(scriptOf(step));
  await vi.waitFor(() => expect(app.document.querySelector(`[data-cfg-node="${step.id}"]`)).toBeTruthy());
  const node = () => app.document.querySelector(`[data-cfg-node="${step.id}"]`) as HTMLElement;
  node().click(); app.click('edit');
  for (const summary of app.document.querySelectorAll('details:not([open]) > summary')) (summary as HTMLElement).click();
  const area = app.document.querySelector('[data-edit-area]') as HTMLElement;
  expect(area).toBeTruthy();
  const detail = { text: area.textContent, values: [...area.querySelectorAll<HTMLInputElement>('input,textarea')].map(field => ({ field: field.getAttribute('data-edit-field'), value: field.value })) };
  writeFileSync(join(contractReports, `${step.id}-detail.json`), JSON.stringify(detail, null, 2));
  return { ...app, node, area, detail };
}

describe('independent app.boot public condition edit/save/export contracts', () => {
  it('retains whole-page text scope, exact spaces and explicit timeout through import/select/edit/save/export', async () => {
    const step: Step = { id: 'whole-page', type: 'waitUntil', source: 'agent', target: 'nested', params: { timeoutMs: 7250, assertion: { kind: 'textContains', value: ' 业务 成功 ' } } };
    const app = await importedEditor(step);
    expect.soft(app.node().textContent).toMatch(/整页/);
    expect.soft(app.node().textContent).toContain('业务 成功');
    expect.soft(app.node().textContent).toContain('7250');
    expect.soft(app.area.textContent).toMatch(/整页/);
    expect((app.area.querySelector('[data-edit-field="assertion.value"]') as HTMLInputElement).value).toBe(' 业务 成功 ');
    expect((app.area.querySelector('[data-edit-field="params.timeoutMs"]') as HTMLInputElement).value).toBe('7250');
    app.set('assertion.value', ' 更新 后成功 '); app.set('params.timeoutMs', '9137'); app.click('save-edit');
    expect.soft(app.node().textContent).toMatch(/整页/);
    expect.soft(app.node().textContent).toContain('更新 后成功'); expect.soft(app.node().textContent).toContain('9137');
    const exported = await app.exported();
    expect(exported.steps[0]).toMatchObject({ target: 'nested', params: { timeoutMs: 9137, assertion: { kind: 'textContains', value: ' 更新 后成功 ' } } });
    expect(exported.steps[0].params.assertion.locator).toBeUndefined();
    writeFileSync(join(contractReports, 'whole-page-export.json'), JSON.stringify(exported, null, 2));
  });

  it('shows element scope and full CSS+XPath, then saves an empty string without dropping any locator fields', async () => {
    const step: Step = { id: 'element-text', type: 'waitUntil', source: 'agent', target: 'nested', params: { timeoutMs: 3210, assertion: { kind: 'textContains', value: ' 完成 ', locator: fullLocator } } };
    const app = await importedEditor(step);
    expect.soft(app.node().textContent).toContain('付款状态'); expect.soft(app.node().textContent).toMatch(/元素|节点|目标内/);
    expect.soft(app.node().textContent).not.toContain(fullLocator.css); expect.soft(app.node().textContent).not.toContain(fullLocator.xpath);
    expect.soft(app.detail.text?.includes(fullLocator.css) || app.detail.values.some(field => field.value === fullLocator.css)).toBe(true);
    expect.soft(app.detail.text?.includes(fullLocator.xpath) || app.detail.values.some(field => field.value === fullLocator.xpath)).toBe(true);
    expect((app.area.querySelector('[data-edit-field="assertion.value"]') as HTMLInputElement).value).toBe(' 完成 ');
    app.set('assertion.value', ''); app.set('params.timeoutMs', '6543'); app.click('save-edit');
    expect.soft(app.node().textContent).toContain('6543'); expect.soft(app.node().textContent).toContain('付款状态');
    const exported = await app.exported();
    expect(exported.steps[0]).toMatchObject({ target: 'nested', params: { timeoutMs: 6543, assertion: { kind: 'textContains', value: '', locator: fullLocator } } });
    expect(exported.steps[0].params.assertion.locator).toEqual(fullLocator);
    writeFileSync(join(contractReports, 'element-text-export.json'), JSON.stringify(exported, null, 2));
  });

  it.each([
    { timeout: {}, initial: 10_000 },
    { timeout: { timeoutMs: 5000 }, initial: 5000 },
  ])('replaces the effective $initial ms timeout and preserves the full locator', async ({ timeout, initial }) => {
    const step: Step = { id: 'visible-wait', type: 'waitUntil', source: 'agent', params: { ...timeout, assertion: { kind: 'visible', locator: fullLocator } } };
    const app = await importedEditor(step);
    expect.soft(app.node().textContent).toContain(`${initial}ms`); expect.soft(app.node().textContent).toMatch(/可见|显示/);
    expect.soft((app.area.querySelector('[data-edit-field="params.timeoutMs"]') as HTMLInputElement).value).toBe(String(initial));
    app.set('params.timeoutMs', '8787'); app.click('save-edit');
    expect.soft(app.node().textContent).toContain('8787');
    const exported = await app.exported(); expect(exported.steps[0].params).toEqual({ timeoutMs: 8787, assertion: { kind: 'visible', locator: fullLocator } });
  });

  it.each([
    { title: 'omitted, untouched form', timeout: {}, effective: 10_000, value: '草稿' },
    { title: 'omitted, edited condition', timeout: {}, effective: 10_000, value: '已审核' },
    { title: 'explicit five seconds, edited condition', timeout: { timeoutMs: 5000 }, effective: 5000, value: '已审核' },
  ])('shows the effective timeout and preserves its representation on save ($title)', async ({ timeout, effective, value }) => {
    const params = { assertion: { kind: 'textContains' as const, value: '草稿' }, ...timeout };
    const step: Step = { id: 'approval-wait', type: 'waitUntil', source: 'agent', params };
    const app = await importedEditor(step);
    expect.soft(app.node().textContent).toContain(`${effective}ms`);
    const field = app.area.querySelector<HTMLInputElement>('[data-edit-field="params.timeoutMs"]');
    expect.soft(field?.value).toBe(String(effective));
    if (value !== params.assertion.value) app.set('assertion.value', value);
    expect((await app.exported()).steps[0].params).toEqual(params);
    app.click('save-edit');
    expect.soft((await app.exported()).steps[0].params).toEqual({ ...timeout, assertion: { kind: 'textContains', value } });
  });

  it('inserts a new manual wait with its explicit five-second preset', async () => {
    const app = await contractDom(); cleanups.push(app.close);
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
    app.click('insert');
    const item = app.document.querySelector<HTMLButtonElement>('[data-insert-type="waitUntil"]');
    expect(item?.disabled).toBe(false);
    item!.click();
    const saved = await app.exported();
    expect(saved.steps).toHaveLength(1);
    expect(saved.steps[0]).toMatchObject({ type: 'waitUntil', source: 'manual', params: { timeoutMs: 5000 } });
  });

  it('edits an imported assert.expect condition through the public form without leaving a stale competing assertion', async () => {
    const step: Step = { id: 'expect-condition', type: 'assert', source: 'agent', expect: { kind: 'textContains', locator: fullLocator, value: '旧结果' } };
    const app = await importedEditor(step);
    expect.soft(app.node().textContent).toContain('旧结果'); expect.soft(app.node().textContent).toContain('付款状态');
    app.set('assertion.value', ' 新期望 '); app.click('save-edit');
    expect.soft(app.node().textContent).toContain('新期望');
    const saved = (await app.exported()).steps[0];
    // The executor prioritizes expect; saving a second lower-priority condition would change nothing.
    expect(saved.expect).toEqual({ kind: 'textContains', locator: fullLocator, value: ' 新期望 ' });
    expect(saved.params?.assertion).toBeUndefined();
  });

  it('edits a group condition while preserving both full paths and actual branch structure', async () => {
    const step: Step = { id: 'group-condition', type: 'repeat', source: 'agent', control: { kind: 'if', name: '付款结果分支', condition: { kind: 'textContains', locator: fullLocator, value: '旧判断' } }, children: [{ id: 'true-empty', type: 'repeat', source: 'agent', control: { kind: 'sequence', name: 'True' }, children: [] }, { id: 'false-empty', type: 'repeat', source: 'agent', control: { kind: 'sequence', name: 'False' }, children: [] }] };
    const app = await importedEditor(step);
    expect.soft(app.node().textContent).toContain('旧判断'); expect.soft(app.node().textContent).toContain('付款状态');
    expect.soft(app.detail.text?.includes(fullLocator.xpath) || app.detail.values.some(field => field.value === fullLocator.xpath)).toBe(true);
    app.set('condition.value', '新分支条件'); app.click('save-edit');
    expect.soft(app.node().textContent).toContain('新分支条件');
    const saved = (await app.exported()).steps[0];
    expect(saved.control.condition).toEqual({ kind: 'textContains', locator: fullLocator, value: '新分支条件' });
    expect(saved.children).toEqual(step.children);
  });

  it('preserves imported screenshotMatches kind, baseline name and full locator after public save/export', async () => {
    const step: Step = { id: 'screenshot-condition', type: 'assert', source: 'agent', params: { assertion: { kind: 'screenshotMatches', value: 'approved/payment-final', locator: fullLocator } } };
    const app = await importedEditor(step);
    expect.soft(app.node().textContent).toMatch(/截图/); expect.soft(app.node().textContent).toContain('approved/payment-final');
    app.click('save-edit');
    const saved = (await app.exported()).steps[0];
    expect(saved.params.assertion).toEqual(step.params!.assertion);
  });
});
