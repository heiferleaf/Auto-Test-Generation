import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { sourceModule } from './helpers/independent-default-operation-context';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

const { runCli } = await import(/* @vite-ignore */ sourceModule('src/cli.ts')) as typeof import('../src/cli');
const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ sourceModule('src/cdp/adapter.ts')) as typeof import('../src/cdp/adapter');
afterEach(() => { vi.restoreAllMocks(); });

const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps: [
  { id: 'save', type: 'click', source: 'agent', locator: { testId: 'save' } },
] };
describe('failure reasons survive without resubmitting an action', () => {
  it('returns the failed step and underlying cause after one dispatched action', async () => {
    const adapter = new PlaywrightCdpAdapter(); prepareTransportConnection();
    let effects = 0;
    vi.spyOn(adapter, 'click').mockImplementation(async () => { effects++; throw new Error('Save rejected', { cause: new Error('Backend quota exhausted') }); });
    const result = await runCli({ adapter, script });
    expect(result).toMatchObject({ ok: false, failedStepId: 'save', error: expect.stringContaining('Save rejected') });
    expect(result.error).toContain('Backend quota exhausted'); expect(effects).toBe(1);
  });
  it('a circular cause chain is bounded and does not mask the original failure', async () => {
    const adapter = new PlaywrightCdpAdapter(); prepareTransportConnection();
    const error = new Error('Original failure'); error.cause = error;
    const click = vi.spyOn(adapter, 'click').mockRejectedValue(error);
    const result = await runCli({ adapter, script });
    expect(result.error).toContain('Original failure'); expect(result.error!.length).toBeLessThanOrEqual(8000); expect(click).toHaveBeenCalledTimes(1);
  });
  it('a very large error is limited while remaining a failed result', async () => {
    const adapter = new PlaywrightCdpAdapter(); prepareTransportConnection();
    vi.spyOn(adapter, 'click').mockRejectedValue(new Error('Details: ' + 'x'.repeat(20_000)));
    const result = await runCli({ adapter, script });
    expect(result.ok).toBe(false); expect(result.error).toEqual(expect.any(String)); expect(result.error!.length).toBeLessThanOrEqual(8000);
  });
});
