import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { CdpAdapter, VisualRect } from '../src/cdp/adapter';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import type { Script, Step, Locator } from '../src/types/step';
import type { runCli as RunCli } from '../src/cli';
import type { KernelSession as Session } from '../src/session/kernel-session';
import { sourceModule } from './helpers/independent-rd0305-source';

const { runCli } = await import(/* @vite-ignore */ sourceModule('src/cli.ts')) as { runCli: typeof RunCli };
const { KernelSession } = await import(/* @vite-ignore */ sourceModule('src/session/kernel-session.ts')) as { KernelSession: typeof Session };
const button = { css: '#save' }; const result = { css: '#result' }; const condition = { css: '#ready' };
const beforeClick = readFileSync(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url));
const afterClick = readFileSync(new URL('./fixtures/independent-png/blue-2x1-stored.png', import.meta.url));
const boxes: Record<string, VisualRect> = {
  '#save': { x: 20, y: 30, width: 100, height: 40, visible: true, inViewport: true },
  '#result': { x: 350, y: 240, width: 220, height: 70, visible: true, inViewport: true },
  '#ready': { x: 650, y: 50, width: 80, height: 30, visible: true, inViewport: true },
};
const script = (steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v1', app: { name: 'Independent fixture' }, steps });
const clickStep = (extra: Partial<Step> = {}): Step => ({ id: 'save', type: 'click', source: 'agent', target: 'A', locator: button, ...extra });

function fixture(options: { clickError?: Error; queryError?: Error; present?: string[] } = {}) {
  let count = 0;
  const adapter = {
    connect: vi.fn(async () => undefined), disconnect: vi.fn(async () => undefined),
    getConnectionState: () => ({ connected: true }), listTargets: () => [{ id: 'A', type: 'page', title: 'Fixture', isMain: true }],
    selectTarget: vi.fn(async () => undefined),
    click: vi.fn(async () => { if (options.clickError) throw options.clickError; count++; }),
    query: vi.fn(async (loc: Locator) => {
      if (options.queryError) throw options.queryError;
      return options.present?.includes(loc.css ?? '') ? { text: 'present', visible: true } : null;
    }),
    eval: vi.fn(async () => 'actual title'), snapshot: vi.fn(async () => []),
    screenshot: vi.fn(async () => Buffer.from(count ? afterClick : beforeClick)),
    locateVisual: vi.fn(async (loc: Locator, _purpose?: 'highlight') =>
      boxes[loc.css ?? ''] ?? { x: 0, y: 0, width: 0, height: 0, visible: false, inViewport: false }),
    playback: async (value: Script, onStep?: Parameters<KernelAdapter['playback']>[1], fromStepId?: string) =>
      runCli({ adapter: adapter as unknown as CdpAdapter, script: value, onStep, fromStepId }),
  };
  const session = new KernelSession(adapter as unknown as KernelAdapter, () => undefined);
  return { adapter, session, count: () => count };
}

function expectFailureRegion(f: ReturnType<typeof fixture>, subject: { css: string }) {
  const { locateVisual, screenshot } = f.adapter;
  expect(locateVisual.mock.calls).toEqual([[subject, 'highlight'], [subject, 'highlight']]);
  const [before, after] = locateVisual.mock.invocationCallOrder;
  expect(screenshot.mock.invocationCallOrder.filter(order => before < order && order < after)).toHaveLength(1);
  expect(f.session.state.run?.failure?.rect).toEqual(boxes[subject.css]);
}

describe('RD03 independent failure subject from actual execution', () => {
  it('RD03-C01 one successful click followed by failed expect highlights the result', async () => {
    const f = fixture();
    const output = await f.session.playback(script([clickStep({ expect: { kind: 'exists', locator: result } })]));
    expect(output.ok).toBe(false);
    expect(f.count()).toBe(1);
    expect(f.adapter.query).toHaveBeenCalledWith(result);
    expectFailureRegion(f, result);
  });
  it('RD03-C02 action failure highlights the button and never reads its expect', async () => {
    const f = fixture({ clickError: new Error('dispatch failed') });
    await f.session.playback(script([clickStep({ expect: { kind: 'exists', locator: result } })]));
    expect(f.count()).toBe(0);
    expect(f.adapter.click).toHaveBeenCalledOnce();
    expect(f.adapter.query).not.toHaveBeenCalled();
    expectFailureRegion(f, button);
  });
  it('RD03-C03 page-wide postcondition failure has a real PNG and no element region', async () => {
    const f = fixture();
    const input = script([clickStep({ expect: { kind: 'titleIs', value: 'expected title' } })]);
    input.shots = { save: 'data:image/png;base64,' + beforeClick.toString('base64') };
    const output = await f.session.playback(input);
    expect(output).toMatchObject({ ok: false, failedStepId: 'save' });
    expect(f.count()).toBe(1);
    expect(f.session.state.run?.failure).toMatchObject({
      stepId: 'save', target: 'A', pngBase64: afterClick.toString('base64'),
    });
    expect(f.session.state.run?.failure?.rect).toBeUndefined();
    expect(f.adapter.locateVisual).not.toHaveBeenCalled();
  });
  it('RD03-C04 assert uses the effective expect over params.assertion and step.locator', async () => {
    const f = fixture();
    await f.session.playback(script([clickStep({ type: 'assert', params: { assertion: { kind: 'exists', locator: condition } }, expect: { kind: 'exists', locator: result } })]));
    expect(f.adapter.query.mock.calls.map(c => c[0])).toEqual([result]);
    expectFailureRegion(f, result);
  });
  it('RD03-C05 waitUntil primary failure belongs to its waiting condition', async () => {
    const f = fixture();
    await f.session.playback(script([clickStep({ type: 'waitUntil', params: { timeoutMs: 0, assertion: { kind: 'exists', locator: condition } }, expect: { kind: 'exists', locator: result } })]));
    expect(f.adapter.query.mock.calls.map(c => c[0])).toEqual([condition]);
    expectFailureRegion(f, condition);
  });
  it('RD03-C06 successful wait followed by failed expect belongs to the result', async () => {
    const f = fixture({ present: ['#ready'] });
    await f.session.playback(script([clickStep({ type: 'waitUntil', params: { timeoutMs: 0, assertion: { kind: 'exists', locator: condition } }, expect: { kind: 'exists', locator: result } })]));
    expect(f.adapter.query.mock.calls.map(c => c[0])).toEqual([condition, result]);
    expectFailureRegion(f, result);
  });
  it('RD03-C07 if group does not replace the inner failed step or its postcondition subject', async () => {
    const f = fixture({ present: ['#ready'] });
    const child = clickStep({ id: 'inner', expect: { kind: 'exists', locator: result } });
    const output = await f.session.playback(script([clickStep({ id: 'group', control: { kind: 'if', condition: { kind: 'exists', locator: condition } }, children: [child] })]));
    expect(output.failedStepId).toBe('inner');
    expect(f.count()).toBe(1);
    expect(f.session.state.run?.failure?.stepId).toBe('inner');
    expectFailureRegion(f, result);
  });
  it('RD03-C08 if condition read exception belongs to the condition', async () => {
    const f = fixture({ queryError: new Error('condition read failed') });
    const output = await f.session.playback(script([clickStep({ id: 'group', control: { kind: 'if', condition: { kind: 'exists', locator: condition } }, children: [clickStep()] })]));
    expect(output.failedStepId).toBe('group');
    expect(f.count()).toBe(0);
    expectFailureRegion(f, condition);
  });
  it('RD03-C09 old adapter without execution evidence keeps PNG but does not guess between action and expect', async () => {
    const f = fixture();
    f.adapter.playback = async () => ({ ok: false, failedStepId: 'save', error: 'legacy opaque failure' });
    await f.session.playback(script([clickStep({ expect: { kind: 'exists', locator: result } })]));
    expect(f.session.state.run?.failure?.pngBase64).toBeTruthy();
    expect(f.session.state.run?.failure?.rect).toBeUndefined();
    expect(f.session.state.run?.failure?.error).toMatch(/失败阶段未确认.*无法确定高亮对象/);
    expect(f.adapter.locateVisual).not.toHaveBeenCalled();
  });
  it('RD03-C10 CLI and SharedRun JSON keep the existing wire keys', async () => {
    const f = fixture();
    const input = script([clickStep({ expect: { kind: 'exists', locator: result } })]);
    const before = JSON.stringify(input);
    const output = await f.session.playback(input);
    expect(Object.keys(JSON.parse(JSON.stringify(output))).sort()).toEqual(['error', 'failedStepId', 'ok']);
    const run = JSON.parse(JSON.stringify(f.session.state.run));
    expect(Object.keys(run).sort()).toEqual(['error', 'failure', 'id', 'kind', 'result', 'status', 'steps']);
    expect(Object.keys(run.failure).filter(k => !['stepId', 'target', 'pngBase64', 'rect', 'error'].includes(k))).toEqual([]);
    expect(JSON.stringify(input)).toBe(before);
  });
  it('RD03-C11 independently produced failures retain their own subject even when consumed in reverse order', async () => {
    const a = fixture(); const b = fixture({ clickError: new Error('second action failed') });
    const input = script([clickStep({ expect: { kind: 'exists', locator: result } })]);
    const resultA = await runCli({ adapter: a.adapter as unknown as CdpAdapter, script: input });
    const resultB = await runCli({ adapter: b.adapter as unknown as CdpAdapter, script: input });
    a.adapter.playback = async () => resultA; b.adapter.playback = async () => resultB;
    await b.session.playback(input); await a.session.playback(input);
    expectFailureRegion(b, button);
    expectFailureRegion(a, result);
    expect([a.count(), b.count()]).toEqual([1, 0]);
  });
});
