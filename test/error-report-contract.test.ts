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
  it('keeps a long action failure once and leaves room for its underlying reason', async () => {
    const adapter = new PlaywrightCdpAdapter(); prepareTransportConnection();
    const heading = '订单 A17 保存回执未确认';
    const detail = `${heading}\n${'等待结果区更新。'.repeat(560)}最后状态为处理中`;
    const reason = '回执通道在响应前已关闭';
    const click = vi.spyOn(adapter, 'click').mockRejectedValue(new Error(detail, { cause: new Error(reason) }));
    const result = await runCli({ adapter, script });

    expect(click).toHaveBeenCalledTimes(1);
    expect(click.mock.calls[0][0]).toMatchObject({ testId: 'save' });
    expect(result).toMatchObject({ ok: false, failedStepId: 'save', error: expect.any(String) });
    const report = result.error!;
    expect(report.length).toBeLessThanOrEqual(8000);
    expect(report.includes(detail)).toBe(true);
    // A truncated second copy still consumes the space needed for the root cause.
    expect.soft(report.split(heading).length - 1).toBe(1);
    expect(report.includes(reason)).toBe(true);
  });
  it('preserves distinct short reasons even when only the record identifier changes', async () => {
    const adapter = new PlaywrightCdpAdapter(); prepareTransportConnection();
    const outer = '保存冲突，无法更新记录 A17';
    const inner = '保存冲突，无法更新记录 A1';
    const click = vi.spyOn(adapter, 'click').mockRejectedValue(new Error(outer, { cause: new Error(inner) }));
    const result = await runCli({ adapter, script });

    expect(click).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, failedStepId: 'save' });
    expect(result.error).toContain(outer);
    // A1 is a different record, even though its whole message is a prefix of the A17 one.
    expect(result.error).toMatch(/保存冲突，无法更新记录 A1(?!\d)/);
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
