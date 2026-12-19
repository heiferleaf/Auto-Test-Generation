import { describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import type { Script, Locator } from '../src/types/step';
import type { runCli as RunCli } from '../src/cli';
import type { KernelSession as Session } from '../src/session/kernel-session';
import { sourceModule } from './helpers/independent-rd0305-source';

const { runCli } = await import(/* @vite-ignore */ sourceModule('src/cli.ts')) as { runCli: typeof RunCli };
const { KernelSession } = await import(/* @vite-ignore */ sourceModule('src/session/kernel-session.ts')) as { KernelSession: typeof Session };
const button = { css: '#save' }; const result = { css: '#result' };
const buttonRect = { x: 10, y: 20, width: 80, height: 40, visible: true, inViewport: true };
const resultRect = { x: 400, y: 300, width: 180, height: 70, visible: true, inViewport: true };
function script(id = 'save', target = 'A'): Script { return { schema: 'electron-auto-test/step/v1', app: { name: 'Independent boundary' }, steps: [{ id, type: 'click', source: 'agent', target, locator: button, expect: { kind: 'exists', locator: result } }] }; }
function fixture() {
  let count = 0;
  const hooks = { action: async () => undefined, read: async (): Promise<unknown> => null };
  const adapter = {
    connect: async () => undefined, getConnectionState: () => ({ connected: true }), listTargets: () => [{ id: 'A', type: 'page', title: 'Existing A' }],
    selectTarget: vi.fn(async (id: string) => { if (id !== 'A') throw new Error(`Target ${id} is unavailable`); }),
    click: vi.fn(async () => { count++; await hooks.action(); }), query: vi.fn(async () => hooks.read()),
    snapshot: async () => [], eval: async () => undefined,
    screenshot: vi.fn(async () => Buffer.from('boundary image marker')),
    locateVisual: vi.fn(async (loc: Locator) => loc.css === '#save' ? buttonRect : resultRect),
    playback: async (input: Script) => runCli({ adapter: adapter as unknown as CdpAdapter, script: input }),
  };
  const session = new KernelSession(adapter as unknown as KernelAdapter, () => undefined);
  return { adapter, hooks, session, count: () => count };
}
describe('RD03 independent boundary contract', () => {
  it('RD03-B01 side effect then action rejection with assertion-like text remains an action failure with no resend', async () => {
    const f = fixture();
    f.hooks.action = async () => { throw new Error('断言失败 @ step save: exists'); };
    const output = await f.session.playback(script());
    expect(output.ok).toBe(false); expect(f.count()).toBe(1);
    expect(f.adapter.click).toHaveBeenCalledOnce(); expect(f.adapter.query).not.toHaveBeenCalled();
    expect(f.session.state.run?.failure?.rect).toEqual(buttonRect);
  });
  it('RD03-B02 one Error reused across actual executions never replaces an earlier result subject', async () => {
    const f = fixture(); const shared = new Error('same underlying failure');
    f.hooks.action = async () => { throw shared; };
    const actionResult = await runCli({ adapter: f.adapter as unknown as CdpAdapter, script: script('action') });
    f.hooks.action = async () => undefined;
    f.hooks.read = async () => { throw shared; };
    const postResult = await runCli({ adapter: f.adapter as unknown as CdpAdapter, script: script('post') });
    f.adapter.playback = async () => postResult;
    await f.session.playback(script('post'));
    expect(f.session.state.run?.failure?.rect).toEqual(resultRect);
    f.adapter.playback = async () => actionResult;
    await f.session.playback(script('action'));
    expect(f.session.state.run?.failure?.rect).toEqual(buttonRect);
    expect([actionResult.failedStepId, postResult.failedStepId]).toEqual(['action', 'post']);
    expect(f.count()).toBe(2);
  });
  it('RD03-B03 target selection failure cannot acquire a misleading scene from another existing target', async () => {
    const f = fixture();
    const output = await f.session.playback(script('missing-step', 'closed-target'));
    expect(output.ok).toBe(false); expect(output.failedStepId).toBe('missing-step');
    expect(output.error).toContain('closed-target'); expect(f.count()).toBe(0);
    expect(f.adapter.screenshot).not.toHaveBeenCalled(); expect(f.adapter.locateVisual).not.toHaveBeenCalled();
    expect(f.session.state.run?.failure?.target).toBe('closed-target');
    expect(f.session.state.run?.failure?.rect).toBeUndefined();
  });
});
