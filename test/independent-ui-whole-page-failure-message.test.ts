import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { contractDom, identity, scriptOf, testRoot } from './helpers/independent-ui-contract';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe('independent shared whole-page failure explanation in the public screenshot stage', () => {
  it('preserves the server explanation that whole-page conditions have no element highlight', async () => {
    const app = await contractDom(); cleanups.push(app.close);
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
    const script = scriptOf({ id: 'whole-page-failed', type: 'waitUntil', source: 'agent', target: 'nested', params: { timeoutMs: 1, assertion: { kind: 'textContains', value: '尚未完成' } } });
    const pngBase64 = readFileSync(join(testRoot, 'test/fixtures/independent-png/red-2x1-stored.png')).toString('base64');
    app.emit('session-state', { sessionId: 'owned-ui-contract', revision: 10, connected: true, mode: 'idle', targets: [{ id: 'nested', type: 'webview', title: identity }], script, run: { id: 'failed-run', kind: 'script', status: 'failed', steps: { 'whole-page-failed': 'fail' }, result: { ok: false, failedStepId: 'whole-page-failed' }, failure: { stepId: 'whole-page-failed', target: 'nested', pngBase64, error: '整页条件高亮不适用' } } });
    await vi.waitFor(() => expect(app.document.querySelector('[data-stage][data-failure-capture="ready"]')).toBeTruthy());
    const text = app.document.querySelector('[data-scene-notice]')?.textContent ?? '';
    expect(text).toMatch(/整页|不适用/); expect(text).not.toMatch(/找不到元素|元素当前不可定位|定位失败/);
    expect(app.document.querySelector('.ui-shell-highlight.is-fail')).toBeNull();
  });
});
