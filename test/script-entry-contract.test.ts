import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Script, Step } from '../src/types/step';
import { sourceModule } from './helpers/independent-default-operation-context';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

const { importScript } = await import(/* @vite-ignore */ sourceModule('src/script/io.ts')) as typeof import('../src/script/io');
const { runScript } = await import(/* @vite-ignore */ sourceModule('src/executor/executor.ts')) as typeof import('../src/executor/executor');
const { runCli } = await import(/* @vite-ignore */ sourceModule('src/cli.ts')) as typeof import('../src/cli');
const { assertRunnableScript } = await import(/* @vite-ignore */ sourceModule('src/ui/bridge-server.ts')) as typeof import('../src/ui/bridge-server');
const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ sourceModule('src/cdp/adapter.ts')) as typeof import('../src/cdp/adapter');
afterEach(() => { vi.restoreAllMocks(); });

const script = (steps: unknown[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps: steps as Step[] });
const click = { id: 'submit', type: 'click', source: 'agent', locator: { testId: 'submit' } };

describe('script structure at every entry', () => {
  it.each([
    ['id', { ...click, id: '' }], ['type', { ...click, type: 'teleport' }],
    ['source', { ...click, source: undefined }], ['locator', { ...click, locator: { css: 42 } }],
    ['durationMs', { id: 'w', type: 'wait', source: 'agent', params: { durationMs: -1 } }],
    ['kind', { id: 'a', type: 'assert', source: 'agent', expect: { kind: 'maybe' } }],
  ])('import rejects invalid %s', (field, step) => {
    expect(() => importScript(JSON.stringify(script([step])))).toThrow(new RegExp(String(field)));
  });
  it('duplicate ids across nested branches are rejected', () => {
    const data = script([click, { id: 'group', type: 'wait', source: 'manual', control: { kind: 'sequence' }, children: [click] }]);
    expect(() => importScript(JSON.stringify(data))).toThrow(/id.*submit|submit.*id/);
  });
  it('app name is required by the existing Script contract', () => {
    expect(() => importScript(JSON.stringify({ ...script([]), app: {} }))).toThrow(/app.name/);
  });
  it('incomplete manual conditions can be imported and edited, but cannot run', () => {
    const draft = script([{ id: 'draft', type: 'waitUntil', source: 'manual', params: { assertion: { kind: 'visible' } } }]);
    expect(importScript(JSON.stringify(draft))).toEqual(draft);
    expect(() => assertRunnableScript(draft)).toThrow(/draft|locator/);
  });
});

describe('preflight before any application effect', () => {
  it('rejects an explicit empty wait text before the preceding click, while a duration alone is runnable', async () => {
    const adapter = new PlaywrightCdpAdapter();
    prepareTransportConnection();
    await adapter.connect({ port: 9222 });
    const dispatch = vi.spyOn(adapter, 'click').mockResolvedValue();
    const wait = vi.spyOn(adapter, 'wait').mockResolvedValue();
    const pause: Step = { id: 'receipt', type: 'wait', source: 'agent', params: { durationMs: 50 } };
    await runScript(adapter, script([click, pause]));
    expect(dispatch).toHaveBeenCalledOnce();
    expect(wait).toHaveBeenCalledOnce();
    dispatch.mockClear();
    wait.mockClear();

    const emptyText = { ...pause, params: { key: '', durationMs: 50 } };
    const error = await runScript(adapter, script([click, emptyText])).then(() => undefined, cause => cause);
    expect.soft(dispatch).not.toHaveBeenCalled();
    expect.soft(wait).not.toHaveBeenCalled();
    expect(error).toMatchObject({ stepId: 'receipt' });
  });

  it.each([
    { id: 'late', type: 'waitUntil', source: 'agent', params: { timeoutMs: 0 } },
    { id: 'late', type: 'assert', source: 'agent', expect: { kind: 'textContains', value: '' } },
    { id: 'late', type: 'click', source: 'agent', locator: {} },
    { id: 'late', type: 'fill', source: 'agent', locator: { css: '#name' } },
    { id: 'late', type: 'eval', source: 'agent', params: { code: '' } },
    { id: 'late', type: 'wait', source: 'agent', control: { kind: 'while', loopCount: -1 }, children: [] },
    { id: 'late', type: 'wait', source: 'agent', control: { kind: 'if' }, children: [] },
    { id: 'late', type: 'snapshot', source: 'agent', children: [{ ...click, id: 'hidden' }] },
  ])('rejects a bad late step before the first click ($type)', async late => {
    const adapter = new PlaywrightCdpAdapter();
    const dispatch = vi.spyOn(adapter, 'click').mockResolvedValue();
    vi.spyOn(adapter, 'eval').mockResolvedValue(true);
    vi.spyOn(adapter, 'wait').mockResolvedValue();
    await expect(runScript(adapter, script([click, late]))).rejects.toMatchObject({ stepId: 'late' });
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('CLI rejects an invalid script before connecting or launching an app', async () => {
    const adapter = new PlaywrightCdpAdapter();
    const connect = vi.spyOn(adapter, 'connect').mockResolvedValue();
    await expect(runCli({ adapter, script: script([click, { ...click, id: 'bad', locator: {} }]) })).rejects.toThrow(/locator/);
    expect(connect).not.toHaveBeenCalled();
  });
  it('an unknown start id cannot report an empty successful run', async () => {
    const adapter = new PlaywrightCdpAdapter();
    const dispatch = vi.spyOn(adapter, 'click').mockResolvedValue();
    await expect(runScript(adapter, script([click]), undefined, 'missing')).rejects.toThrow(/missing/);
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('a start inside a branch that was not selected reports that it was never reached', async () => {
    const adapter = new PlaywrightCdpAdapter();
    prepareTransportConnection(); await adapter.connect({ port: 9222 });
    const read = vi.spyOn(adapter, 'readExpression').mockResolvedValue(false);
    const dispatch = vi.spyOn(adapter, 'click').mockResolvedValue();
    const data = script([{ id: 'choice', type: 'wait', source: 'agent', control: { kind: 'if', condition: { kind: 'expr', value: 'false' } }, children: [click] }]);
    await expect(runScript(adapter, data, undefined, 'submit')).rejects.toThrow(/submit/);
    expect(read.mock.calls).toEqual([['false']]);
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('non-finite values are rejected before JSON can coerce them to null', () => {
    expect(() => assertRunnableScript(script([{ id: 'loop', type: 'wait', source: 'agent', control: { kind: 'while', loopCount: Infinity }, children: [] }]))).toThrow(/loopCount/);
    expect(() => assertRunnableScript(script([{ id: 'w', type: 'wait', source: 'agent', params: { durationMs: NaN } }]))).toThrow(/durationMs/);
  });
  it('explicit empty fill and empty sequence remain valid; extension fields survive import', async () => {
    const adapter = new PlaywrightCdpAdapter();
    prepareTransportConnection(); await adapter.connect({ port: 9222 });
    const fill = vi.spyOn(adapter, 'fill').mockResolvedValue();
    const data = script([
      { id: 'clear', type: 'fill', source: 'recorded', locator: { css: '#name' }, params: { value: '' }, extension: { feature: 'name' } },
      { id: 'empty', type: 'wait', source: 'manual', control: { kind: 'sequence' }, children: [] },
    ]);
    const imported = importScript(JSON.stringify(data));
    expect(imported).toEqual(data);
    await runScript(adapter, imported);
    expect(fill).toHaveBeenCalledTimes(1);
    expect(fill).toHaveBeenCalledWith({ css: '#name' }, '');
  });
});
