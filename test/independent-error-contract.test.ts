import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import { runCli } from '../src/cli';
import { createLiveSession } from '../src/mcp/session';
import { dispatchTool } from '../src/mcp/dispatch';
import { attachKernelBridge } from '../src/ui/bridge-server';
import type { Script } from '../src/types/step';

const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps: [
  { id: 'commit-order', type: 'click', source: 'agent', locator: { testId: 'commit-order' } },
  { id: 'must-not-run', type: 'click', source: 'agent', locator: { testId: 'next' } },
] };
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.reverse()) await close(); cleanup.length = 0; vi.restoreAllMocks(); });

function adapterFixture(error: Error) {
  let connected = false; let effects = 0;
  const click = vi.fn(async () => { effects++; throw error; });
  const adapter: KernelAdapter & { getConnectionState: () => { connected: boolean; connectedPort?: number } } = {
    connect: async () => { connected = true; }, disconnect: async () => { connected = false; },
    getConnectionState: () => ({ connected, connectedPort: connected ? 9244 : undefined }),
    listTargets: () => connected ? [{ id: 'controlled', type: 'page', title: 'Controlled orders' }] : [], selectTarget() {},
    click, fill: async () => {}, select: async () => {}, hover: async () => {}, wait: async () => {}, eval: async () => undefined,
    snapshot: async () => [], query: async () => true,
    screenshot: async () => Buffer.from('controlled failure image'), locateVisual: async () => ({ x: 1, y: 2, width: 3, height: 4, visible: true, inViewport: true }),
    startRecording() {}, stopRecording: async () => [], startPick() {}, cancelPick() {},
    playback: async (input, onStep, fromStepId) => runCli({ adapter, script: input, onStep, fromStepId }),
  };
  return { adapter, click, effects: () => effects };
}

describe('independent frozen execution error contract', () => {
  it('retains one readable cause through CLI, MCP and the shared UI snapshot with one dispatch per requested run', async () => {
    const failure = () => new Error('order saved but confirmation failed', { cause: new Error('fixture socket closed after commit') });
    const cli = adapterFixture(failure()); const cliResult = await runCli({ adapter: cli.adapter, script });
    expect(cliResult).toMatchObject({ ok: false, failedStepId: 'commit-order' });
    expect(cliResult.error).toContain('order saved but confirmation failed'); expect(cliResult.error).toContain('fixture socket closed after commit');
    expect(cli.effects()).toBe(1); expect(cli.click).toHaveBeenCalledOnce();

    const shared = adapterFixture(failure()); const server = createServer(); const bridge = attachKernelBridge(server, 9222, shared.adapter);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(async () => { await bridge.close(); await new Promise<void>(resolve => server.close(() => resolve())); });
    const deps = createLiveSession(undefined, { workbenchUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` }); cleanup.push(() => deps.dispose());
    expect(await dispatchTool('app.connect', { port: 9244 }, deps)).toMatchObject({ ok: true });
    expect(await dispatchTool('script.open', { script }, deps)).toMatchObject({ ok: true });
    const mcp = await dispatchTool('actions.execute_steps', { script }, deps);
    // Tool delivery succeeded, while its public execution result retains the actual failed step and cause.
    expect(mcp).toMatchObject({ ok: true, data: cliResult });
    expect(bridge.getState()).toMatchObject({ mode: 'idle', run: { status: 'failed', error: cliResult.error, result: cliResult, steps: { 'commit-order': 'fail' } } });
    expect(bridge.getState().run?.steps['must-not-run']).toBeUndefined();
    expect(shared.effects()).toBe(1); expect(shared.click).toHaveBeenCalledOnce();
  });

  it('terminates a cyclic cause chain without retrying an already dispatched action', async () => {
    const failure = new Error('commit outcome unavailable') as Error & { cause: unknown }; failure.cause = failure;
    const f = adapterFixture(failure);
    const result = await runCli({ adapter: f.adapter as CdpAdapter, script });
    expect(result).toMatchObject({ ok: false, failedStepId: 'commit-order' }); expect(result.error).toContain('commit outcome unavailable');
    expect(result.error!.length).toBeLessThan(2000); expect(f.effects()).toBe(1); expect(f.click).toHaveBeenCalledOnce();
  });
});
