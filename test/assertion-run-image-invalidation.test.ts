import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import type { Script } from '../src/types/step';
import { contractDom, testRoot } from './helpers/independent-ui-contract';
import { sourceModule } from './helpers/independent-rd0305-source';

const { KernelSession } = await import(/* @vite-ignore */ sourceModule('src/session/kernel-session.ts')) as typeof import('../src/session/kernel-session');
const { runCli } = await import(/* @vite-ignore */ sourceModule('src/cli.ts')) as typeof import('../src/cli');
const { dispatchTool } = await import(/* @vite-ignore */ sourceModule('src/mcp/dispatch.ts')) as typeof import('../src/mcp/dispatch');
const old = readFileSync(join(testRoot, 'test/fixtures/independent-png/red-2x1-stored.png'));
const fresh = readFileSync(join(testRoot, 'test/fixtures/independent-png/blue-2x1-stored.png'));
const url = (png: Buffer) => 'data:image/png;base64,' + png.toString('base64');
const ids = ['verified', 'missing', 'failed', 'deferred'];
const original = (): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: 'Shipments' },
  steps: ids.map(id => ({ id, type: 'assert', source: 'agent', target: 'main',
    expect: { kind: 'titleIs', value: id === 'failed' ? 'Approved' : 'Shipments' } })),
  shots: Object.fromEntries(ids.map(id => [id, url(old)])),
});
const expectedShots = { verified: url(fresh), deferred: url(old) };
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('exports fresh successful assertion pixels, clears evidence for executed assertions with no image, and retains untouched leaves', async () => {
  let captures = 0;
  const adapter = {
    connect: async () => {}, disconnect: async () => {}, selectTarget: () => {},
    getConnectionState: () => ({ connected: true }), listTargets: () => [{ id: 'main', type: 'page', title: 'Shipments', isMain: true }],
    eval: async () => 'Shipments',
    screenshot: async () => { if (++captures === 1) return fresh; throw new Error('Shipment surface closed'); },
    playback: (script: Script, onStep?: Parameters<KernelAdapter['playback']>[1]) =>
      runCli({ adapter: adapter as unknown as CdpAdapter, script, onStep }),
  };
  const kernel = new KernelSession(adapter as unknown as KernelAdapter, () => {});
  try {
    const script = original(); kernel.load(script);
    expect(await kernel.playback(script)).toMatchObject({ ok: false, failedStepId: 'failed' });
    expect(kernel.state.run?.steps).toEqual({ verified: 'pass', missing: 'pass', failed: 'fail' });
    expect(kernel.state.run?.failure?.pngBase64).toBeUndefined();
    expect(captures).toBeGreaterThanOrEqual(3);
    expect.soft(kernel.state.script?.shots).toEqual(expectedShots);
    const result = await dispatchTool('script.export', { script: kernel.state.script }, {} as Parameters<typeof dispatchTool>[2]);
    if (!result.ok) throw new Error(result.error);
    expect(JSON.parse((result.data as { json: string }).json).shots).toEqual(expectedShots);
  } finally { kernel.dispose(); }
});

it('updates thumbnails and downloaded evidence in an already open workbench when run images are unavailable', async () => {
  const app = await contractDom(1, async () => { throw new Error('Shipment surface closed'); });
  try {
    const script = original();
    const publish = (revision: number, latest: Script, run?: object, mode = 'idle') => app.emit('session-state', {
      sessionId: 'owned-ui-contract', revision, connected: true, connectedPort: 9123, mode,
      targets: [{ id: 'main', type: 'page', title: 'Shipments ' + revision }], script: latest, run,
    });
    const select = (id: string) => (app.document.querySelector('[data-cfg-node="' + id + '"]') as HTMLElement).click();
    const image = () => app.document.querySelector('[data-stage] img')?.getAttribute('src');
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
    publish(2, script);
    await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="missing"]')).toBeTruthy());
    select('missing'); await vi.waitFor(() => expect(image()).toBe(url(old)));
    publish(3, script, { id: 'shipment-review', kind: 'script', status: 'running', steps: {} }, 'running');
    await vi.waitFor(() => expect(app.document.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(true));
    const result = { ok: false, failedStepId: 'failed' };
    const run = { id: 'shipment-review', kind: 'script', status: 'failed', steps: { verified: 'pass', missing: 'pass', failed: 'fail' },
      result, failure: { stepId: 'failed', target: 'main', error: 'Shipment surface closed' } };
    publish(4, { ...script, shots: expectedShots }, run);
    await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="failed"]')?.getAttribute('data-cfg-status')).toBe('fail'));
    expect.soft((await app.exported()).shots).toEqual(expectedShots);
    select('verified'); await vi.waitFor(() => expect(image()).toBe(url(fresh)));
    select('deferred'); await vi.waitFor(() => expect(image()).toBe(url(old)));
    for (const id of ['missing', 'failed']) {
      select(id); await new Promise(resolve => setTimeout(resolve, 0));
      expect.soft(image(), 'obsolete preview for ' + id).not.toBe(url(old));
    }
  } finally { await app.close(); }
}, 15_000);
