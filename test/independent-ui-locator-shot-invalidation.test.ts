import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contractDom, contractReports, identity, scriptOf, testRoot } from './helpers/independent-ui-contract';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const oldPng = readFileSync(join(testRoot, 'test/fixtures/independent-png/red-2x1-stored.png'));
const newPng = readFileSync(join(testRoot, 'test/fixtures/independent-png/blue-2x1-stored.png'));
const oldLocator = { role: 'button', name: '旧对象', css: '#old-target' };
const newLocator = { role: 'button', name: '新对象', css: '#new-target', xpath: '//*[@id="new-target"]' };

describe('independent saved locator/target invalidates previous baked screenshot', () => {
  it('does not hydrate old same-draft snapshot pixels over a newly saved locator image', async () => {
    const app = await contractDom(2, async options => options.highlight?.css === newLocator.css ? newPng : oldPng); cleanups.push(app.close);
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
    const initial = { ...scriptOf({ id: 'snapshot-object', type: 'assert', source: 'agent', target: 'main', params: { assertion: { kind: 'visible', locator: oldLocator } } }), shots: { 'snapshot-object': `data:image/png;base64,${oldPng.toString('base64')}` } };
    const targets = (ack: string) => [{ id: 'main', type: 'page', title: ack }, { id: 'nested', type: 'webview', title: `${identity} ${ack}` }];
    app.emit('session-state', { sessionId: 'owned-ui-contract', revision: 2, connected: true, connectedPort: 9123, mode: 'idle', targets: targets('INITIAL'), script: initial });
    await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="snapshot-object"]')).toBeTruthy());
    (app.document.querySelector('[data-cfg-node="snapshot-object"]') as HTMLElement).click(); app.click('edit'); app.click('pick');
    await vi.waitFor(() => expect(app.requests.filter(request => request.method === 'startPick')).toHaveLength(1));
    app.emit('pick', { locator: newLocator, targetId: 'nested' }); await vi.waitFor(() => expect(app.document.querySelector('[data-edit-area]')?.textContent).toContain('新对象')); app.click('save-edit');
    const newUrl = `data:image/png;base64,${newPng.toString('base64')}`;
    await vi.waitFor(() => expect(app.document.querySelector('[data-stage] img')?.getAttribute('src')).toBe(newUrl));
    app.emit('session-state', { sessionId: 'owned-ui-contract', revision: 3, connected: true, connectedPort: 9123, mode: 'idle', targets: targets('STATE-ACK'), script: initial });
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.getAttribute('title')).toContain('STATE-ACK'));
    const exported = await app.exported();
    expect(exported.steps[0].params.assertion.locator).toEqual(newLocator); expect(exported.steps[0].target).toBe('nested');
    expect.soft(app.document.querySelector('[data-stage] img')?.getAttribute('src')).toBe(newUrl);
    expect(exported.shots['snapshot-object']).toBe(newUrl);
    writeFileSync(join(contractReports, 'snapshot-locator-identity.json'), JSON.stringify(exported, null, 2));
  });

  it.each([false, true])('does not reuse old object pixels after explicit save, disconnected=%s', async disconnected => {
    const observed: any[] = []; let releaseNew: ((data: Buffer) => void) | undefined;
    const app = await contractDom(2, async options => {
      observed.push(options);
      if (options.highlight?.css === newLocator.css) return new Promise<Buffer>(resolve => { releaseNew = resolve; });
      return oldPng;
    });
    cleanups.push(async () => { releaseNew?.(newPng); await app.close(); });
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
    // File import has no automatic capture. Supply the old object's saved image in the file.
    const oldUrl = `data:image/png;base64,${oldPng.toString('base64')}`;
    app.import({
      ...scriptOf({ id: 'changed-object', type: 'assert', source: 'agent', target: 'main', params: { assertion: { kind: 'visible', locator: oldLocator } } }),
      shots: { 'changed-object': oldUrl },
    });
    await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="changed-object"]')).toBeTruthy());
    (app.document.querySelector('[data-cfg-node="changed-object"]') as HTMLElement).click(); app.click('edit');
    await vi.waitFor(() => expect(app.document.querySelector('[data-stage] img')?.getAttribute('src')).toBe(oldUrl));
    expect(observed).toEqual([]);
    app.click('pick'); await vi.waitFor(() => expect(app.requests.filter(request => request.method === 'startPick')).toHaveLength(1));
    app.emit('pick', { locator: newLocator, targetId: 'nested' });
    await vi.waitFor(() => expect(app.document.querySelector('[data-edit-area]')?.textContent).toContain('新对象'));
    if (disconnected) {
      app.emit('session-state', { sessionId: 'owned-ui-contract', revision: 10000, connected: false, targets: [], mode: 'idle' });
      await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('未连接'));
    }
    app.click('save-edit');
    if (!disconnected) await vi.waitFor(() => expect(observed.some(options => options.highlight?.css === newLocator.css)).toBe(true));
    expect.soft(app.document.querySelector('[data-stage] img')?.getAttribute('src'), 'old baked border belongs to the previous saved locator').not.toBe(oldUrl);
    if (disconnected) {
      expect(observed.some(options => options.highlight?.css === newLocator.css)).toBe(false);
      expect.soft(app.document.querySelector('[data-stage]')?.textContent).toMatch(/无截图|失效|重新|不可用|未配图/);
    } else {
      expect(observed.find(options => options.highlight?.css === newLocator.css)).toEqual({ target: 'nested', highlight: newLocator });
      releaseNew!(newPng);
      await vi.waitFor(() => expect(app.document.querySelector('[data-stage] img')?.getAttribute('src')).toBe(`data:image/png;base64,${newPng.toString('base64')}`));
    }
    const exported = await app.exported(); expect(exported.steps[0]).toMatchObject({ target: 'nested', params: { assertion: { locator: newLocator } } });
    writeFileSync(join(contractReports, `locator-shot-invalidated-${disconnected}.json`), JSON.stringify({ observed, stage: app.document.querySelector('[data-stage]')?.textContent, exported }, null, 2));
  });
});
