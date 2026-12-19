import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { contractDom, contractReports, identity, testRoot } from './helpers/independent-ui-contract';

const red = readFileSync(join(testRoot, 'test/fixtures/independent-png/red-2x1-stored.png'));
const blue = readFileSync(join(testRoot, 'test/fixtures/independent-png/blue-2x1-stored.png'));
const freshCss = '#fresh-status-A';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('independent public edited-draft ownership of shared terminal run evidence', () => {
  it.each(['parameter', 'order'])('never presents unexecuted %s changes as an old pass, but accepts a new matching run', async change => {
    const app = await contractDom(2, async options => options.highlight?.css === freshCss ? blue : red); cleanups.push(app.close);
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
    const oldScript: Script = {
      schema: 'electron-auto-test/step/v1', app: { name: 'Independently verified historical run' },
      steps: change === 'parameter'
        ? [{ id: 'status-A', type: 'wait', source: 'agent', params: { durationMs: 10 } }, { id: 'status-B', type: 'wait', source: 'agent', params: { durationMs: 20 } }]
        : [{ id: 'status-A', type: 'click', source: 'agent', target: 'nested', locator: { css: '#old-status-A', name: '行动A' } }, { id: 'status-B', type: 'click', source: 'agent', target: 'nested', locator: { css: '#status-B', name: '行动B' } }],
    };
    const node = (id: string) => app.document.querySelector(`[data-cfg-node="${id}"]`) as HTMLElement;
    const states = () => [...app.document.querySelectorAll('[data-cfg-node]')].map(element => ({ id: element.getAttribute('data-cfg-node'), status: element.getAttribute('data-cfg-status'), text: element.textContent }));
    const publish = (revision: number, script: Script, run: any, ack: string) => app.emit('session-state', {
      sessionId: 'owned-ui-contract', revision, connected: true, connectedPort: 9123, mode: 'idle',
      targets: [{ id: 'main', type: 'page', title: ack }, { id: 'nested', type: 'webview', title: `${identity} ${ack}` }], script, run,
    });
    const acknowledged = async (ack: string) => vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.getAttribute('title')).toContain(ack));
    const passed = (id: string) => ({ id, kind: 'script', status: 'passed', steps: { 'status-A': 'pass', 'status-B': 'pass' }, result: { ok: true } });
    publish(2, oldScript, passed('past-R'), 'ACK-OLD-R');
    await vi.waitFor(() => expect(node('status-A')?.getAttribute('data-cfg-status')).toBe('pass'));
    expect(node('status-B').getAttribute('data-cfg-status')).toBe('pass');
    if (change === 'parameter') {
      node('status-A').click(); app.click('edit'); app.set('params.durationMs', '11'); app.click('save-edit'); app.click('close-inspector');
    } else {
      const from = node('status-B'), to = node('status-A');
      const box = (top: number): DOMRect => ({ x: 20, y: top, left: 20, top, right: 220, bottom: top + 40, width: 200, height: 40, toJSON() {} } as DOMRect);
      Object.defineProperty(from, 'getBoundingClientRect', { configurable: true, value: () => box(130) });
      Object.defineProperty(to, 'getBoundingClientRect', { configurable: true, value: () => box(50) });
      from.dispatchEvent(new app.dom.window.MouseEvent('mousedown', { bubbles: true, button: 0, buttons: 1, clientX: 120, clientY: 150 }));
      to.dispatchEvent(new app.dom.window.MouseEvent('mousemove', { bubbles: true, buttons: 1, clientX: 120, clientY: 55 }));
      to.dispatchEvent(new app.dom.window.MouseEvent('mouseup', { bubbles: true, button: 0, clientX: 120, clientY: 55 }));
    }
    const affected = change === 'parameter' ? ['status-A'] : ['status-A', 'status-B'];
    const assertPending = () => {
      for (const id of affected) {
        expect.soft(node(id), `${id} stays visible`).toBeTruthy();
        expect.soft(node(id)?.getAttribute('data-cfg-status'), `${id} has not executed this draft`).toBe('pending');
        expect.soft(node(id)?.textContent).not.toMatch(/✓\s*通过/);
      }
    };
    const immediatelyAfterEdit = states(); assertPending();
    const current = await app.exported();
    if (change === 'parameter') expect(current.steps[0].params.durationMs).toBe(11);
    else expect(current.steps.map((step: any) => step.id)).toEqual(['status-B', 'status-A']);
    const leakedPasses: Array<{ id: string; before: string | null; after: string | null }> = [];
    const observer = new app.dom.window.MutationObserver((records: MutationRecord[]) => {
      for (const record of records) {
        const element = record.target as HTMLElement, id = element.getAttribute('data-cfg-node') ?? '';
        const after = element.getAttribute('data-cfg-status');
        if (affected.includes(id) && (record.oldValue === 'pass' || after === 'pass')) leakedPasses.push({ id, before: record.oldValue, after });
      }
    });
    observer.observe(app.document.getElementById('app')!, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['data-cfg-status'] });
    app.emit('step-progress', { runId: 'past-R', stepId: 'status-A', status: 'pass' });
    publish(3, oldScript, passed('past-R'), 'ACK-STALE-R'); await acknowledged('ACK-STALE-R');
    observer.disconnect(); assertPending(); expect.soft(leakedPasses, 'late old terminal progress/snapshot cannot briefly mark this draft passed').toEqual([]);
    const afterStaleStates = states(), afterStale = await app.exported(); expect(afterStale.steps).toEqual(current.steps);
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
    app.click('run-all'); await vi.waitFor(() => expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(1));
    await vi.waitFor(() => expect((app.document.querySelector('[data-action="run-all"]') as HTMLButtonElement).disabled).toBe(false));
    expect(app.requests.find(request => request.method === 'playback')!.args[0].steps).toEqual(current.steps);
    publish(4, current, passed('fresh-R2'), 'ACK-FRESH-R2'); await acknowledged('ACK-FRESH-R2');
    expect(node('status-A').getAttribute('data-cfg-status')).toBe('pass'); expect(node('status-B').getAttribute('data-cfg-status')).toBe('pass');

    let failureControl: unknown;
    if (change === 'order') {
      // This is a legitimate failed historical run, followed by a changed saved locator, not a
      // contradictory pass/fail result fabricated for the same terminal run.
      const failedRun = { id: 'old-failed-F', kind: 'script', status: 'failed', steps: { 'status-B': 'pass', 'status-A': 'fail' }, result: { ok: false, failedStepId: 'status-A' }, failure: { stepId: 'status-A', target: 'nested', pngBase64: red.toString('base64'), rect: { x: 0, y: 0, width: 2, height: 1, visible: true, inViewport: true, viewportWidth: 2, viewportHeight: 1 }, error: 'Owned previous failure' } };
      publish(5, current, failedRun, 'ACK-OLD-F'); await acknowledged('ACK-OLD-F');
      expect(node('status-A').getAttribute('data-cfg-status')).toBe('fail');
      node('status-A').click(); app.click('edit');
      for (const summary of app.document.querySelectorAll('details:not([open]) > summary')) (summary as HTMLElement).click();
      app.set('locator.css', freshCss); app.click('save-edit'); app.click('close-inspector');
      const freshUrl = `data:image/png;base64,${blue.toString('base64')}`;
      await vi.waitFor(() => expect(app.document.querySelector('[data-stage] img')?.getAttribute('src')).toBe(freshUrl));
      publish(6, current, failedRun, 'ACK-STALE-F'); await acknowledged('ACK-STALE-F');
      const afterOldFailure = await app.exported();
      expect(afterOldFailure.steps.find((step: any) => step.id === 'status-A').locator.css).toBe(freshCss);
      expect.soft(node('status-A').getAttribute('data-cfg-status')).toBe('pending');
      expect.soft(app.document.querySelector('[data-stage] img')?.getAttribute('src')).toBe(freshUrl);
      expect.soft(app.document.querySelector('.ui-shell-highlight.is-fail')).toBeNull();
      expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(1);
      failureControl = { states: states(), image: app.document.querySelector('[data-stage] img')?.getAttribute('src'), afterOldFailure };
    }
    writeFileSync(join(contractReports, `run-ownership-${change}.json`), JSON.stringify({ immediatelyAfterEdit, afterStale: { states: afterStaleStates, script: afterStale }, leakedPasses, newRunRequest: app.requests.find(request => request.method === 'playback'), failureControl }, null, 2));
  }, 15_000);
});
