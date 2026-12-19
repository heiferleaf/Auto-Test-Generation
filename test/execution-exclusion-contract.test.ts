import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { sourceModule } from './helpers/independent-default-operation-context';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ sourceModule('src/cdp/adapter.ts')) as typeof import('../src/cdp/adapter');
const { runScript } = await import(/* @vite-ignore */ sourceModule('src/executor/executor.ts')) as typeof import('../src/executor/executor');
const { runCli } = await import(/* @vite-ignore */ sourceModule('src/cli.ts')) as typeof import('../src/cli');
afterEach(() => { vi.restoreAllMocks(); });

const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps: [
  { id: 'submit', type: 'click', source: 'agent', locator: { testId: 'submit' } },
] };

describe('one active operation per adapter', () => {
  it('a concurrent CLI run cannot dispatch a second action and a later explicit rerun is allowed', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const adapter = new PlaywrightCdpAdapter();
    prepareTransportConnection(); await adapter.connect({ port: 9222 });
    const click = vi.spyOn(adapter, 'click').mockImplementation(() => gate);
    const first = runScript(adapter, script);
    const second = runCli({ adapter, script }).catch(error => error);
    await Promise.resolve(); await Promise.resolve();
    release(); await first;
    const busy: unknown = await second;
    expect(click).toHaveBeenCalledTimes(1);
    expect(String(busy)).toMatch(/SESSION_BUSY/);
    await runScript(adapter, script);
    expect(click).toHaveBeenCalledTimes(2);
  });

  it('failed execution releases its lease', async () => {
    const adapter = new PlaywrightCdpAdapter();
    prepareTransportConnection(); await adapter.connect({ port: 9222 });
    const click = vi.spyOn(adapter, 'click').mockRejectedValueOnce(new Error('lost after dispatch')).mockResolvedValue();
    await expect(runScript(adapter, script)).rejects.toMatchObject({ stepId: 'submit' });
    await runScript(adapter, script);
    expect(click).toHaveBeenCalledTimes(2);
  });

  it('recording and picking each prevent execution until stopped', async () => {
    const adapter = new PlaywrightCdpAdapter();
    prepareTransportConnection(); await adapter.connect({ port: 9222 });
    const internals = adapter as any;
    vi.spyOn(internals, 'startTargetWatch').mockImplementation(() => {});
    const click = vi.spyOn(adapter, 'click').mockResolvedValue();
    adapter.startRecording();
    let duringRecording: unknown;
    try { await runScript(adapter, script); } catch (error) { duringRecording = error; }
    await adapter.stopRecording();
    adapter.startPick(() => {});
    let duringPicking: unknown;
    try { await runScript(adapter, script); } catch (error) { duringPicking = error; }
    adapter.cancelPick();
    // A connected renderer has pending PICK_STOP cleanup; let that boundary settle before the next operation.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(String(duringRecording)).toMatch(/SESSION_BUSY/);
    expect(String(duringPicking)).toMatch(/SESSION_BUSY/);
    expect(click).not.toHaveBeenCalled();
    await runScript(adapter, script);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('execution blocks new recording/picking without disturbing the active run', async () => {
    const adapter = new PlaywrightCdpAdapter();
    prepareTransportConnection(); await adapter.connect({ port: 9222 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(adapter, 'click').mockImplementation(() => gate);
    vi.spyOn(adapter as any, 'startTargetWatch').mockImplementation(() => {});
    const running = runScript(adapter, script);
    let recordError: unknown, pickError: unknown;
    try { adapter.startRecording(); } catch (error) { recordError = error; }
    try { adapter.startPick(() => {}); } catch (error) { pickError = error; }
    // Cleanup also makes this regression deterministic on the old implementation.
    await adapter.stopRecording(); adapter.cancelPick(); release(); await running;
    expect(String(recordError)).toMatch(/SESSION_BUSY/);
    expect(String(pickError)).toMatch(/SESSION_BUSY/);
  });
});
