import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import type { Step } from '../src/types/step';
import type { runScript as RunScript } from '../src/executor/executor';
import { candidateRoot, contractDom, contractReports, scriptOf } from './helpers/independent-ui-contract';

const executorPath = join(candidateRoot, 'src/executor/executor.ts').replaceAll('\\', '/');
const { runScript } = await import(/* @vite-ignore */ executorPath) as { runScript: typeof RunScript };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe('independent insertion after a direct leaf branch, structure and executor side effects', () => {
  it('inherits nested execution scope instead of stamping the unrelated UI target onto an inserted wait', async () => {
    const app = await contractDom(); cleanups.push(app.close);
    await vi.waitFor(() => expect(app.document.querySelector('[data-target-select]')).toBeTruthy());
    const a: Step = { id: 'scope-A', type: 'click', source: 'agent', locator: { css: '#A' } }, b: Step = { id: 'scope-B', type: 'click', source: 'agent', locator: { css: '#B' } };
    const group: Step = { id: 'scope-if', type: 'repeat', source: 'agent', target: 'nested', control: { kind: 'if', condition: { kind: 'exists', locator: { css: '#ready' } } }, children: [{ id: 'scope-true', type: 'repeat', source: 'agent', control: { kind: 'sequence' }, children: [a, b] }, { id: 'scope-else', type: 'repeat', source: 'agent', control: { kind: 'sequence' }, children: [] }] };
    app.import(scriptOf(group)); await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="scope-A"]')).toBeTruthy());
    const select = app.document.querySelector('[data-target-select]') as HTMLSelectElement; select.value = 'main'; select.dispatchEvent(new app.dom.window.Event('change', { bubbles: true }));
    (app.document.querySelector('[data-cfg-node="scope-A"]') as HTMLElement).click(); app.click('insert'); (app.document.querySelector('[data-insert-type="wait"]') as HTMLButtonElement).click(); app.set('params.durationMs', '77'); app.click('save-edit');
    const exported = await app.exported(); const children = exported.steps[0].children[0].children;
    const inserted = children.find((step: Step) => !['scope-A', 'scope-B'].includes(step.id)); expect(inserted).toBeTruthy(); expect.soft(inserted.target).toBeUndefined();
    let current = 'main'; const effects: string[] = [];
    const adapter = { query: async () => ({ visible: true }), selectTarget: (id: string) => { current = id; }, click: async (locator: any) => { effects.push(`${current}:${locator.css}`); }, wait: async (options: any) => { effects.push(`${current}:wait${options.durationMs}`); } } as unknown as CdpAdapter;
    await runScript(adapter, exported); expect(effects).toEqual(['nested:#A', 'nested:wait77', 'nested:#B']);
    writeFileSync(join(contractReports, 'insert-inherited-scope.json'), JSON.stringify({ exported, effects }, null, 2));
  });

  it('keeps the direct action once, inserts after it inside the same branch and preserves Else', async () => {
    const app = await contractDom(); cleanups.push(app.close);
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
    const first: Step = { id: 'direct-A', type: 'click', source: 'agent', locator: { css: '#A' } };
    const otherwise: Step = { id: 'direct-B', type: 'click', source: 'agent', locator: { css: '#B' } };
    const group: Step = { id: 'direct-if', type: 'repeat', source: 'agent', control: { kind: 'if', condition: { kind: 'exists', locator: { css: '#ready' } } }, children: [first, otherwise] };
    app.import(scriptOf(group)); await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="direct-A"]')).toBeTruthy());
    (app.document.querySelector('[data-cfg-node="direct-A"]') as HTMLElement).click(); app.click('insert');
    (app.document.querySelector('[data-insert-type="wait"]') as HTMLButtonElement).click(); app.set('params.durationMs', '77'); app.click('save-edit');
    const exported = await app.exported();
    expect.soft(exported.steps).toHaveLength(1); expect(exported.steps[0].children).toHaveLength(2);
    const branch = exported.steps[0].children[0];
    expect(branch.control?.kind).toBe('sequence'); expect(branch.children).toHaveLength(2);
    expect(branch.children[0]).toMatchObject(first); expect(branch.children[1]).toMatchObject({ type: 'wait', params: { durationMs: 77 } });
    expect(exported.steps[0].children[1]).toEqual(otherwise);
    const effects: string[] = [];
    const adapter = { query: async () => ({ visible: true }), selectTarget: () => {}, click: async (locator: any) => { effects.push(locator.css); }, wait: async (options: any) => { effects.push(`wait:${options.durationMs}`); } } as unknown as CdpAdapter;
    await runScript(adapter, exported);
    expect(effects).toEqual(['#A', 'wait:77']);
    writeFileSync(join(contractReports, 'direct-branch-insert.json'), JSON.stringify({ exported, effects }, null, 2));
  });
});
