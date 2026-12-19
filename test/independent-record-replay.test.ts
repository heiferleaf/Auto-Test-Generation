import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import type { InteractionEvent } from '../src/recorder/recorder';
import { Recorder, mergeRecordingEvent } from '../src/recorder/recorder';
import { RECORD_DRAIN, RECORD_INJECT, REC_ACTIVE_ON } from '../src/recorder/inject';
import { nativeSelectSource } from '../src/cdp/native-select';
import { exportScript, importScript } from '../src/script/io';
import { runCli } from '../src/cli';
import { independentDom } from './helpers/independent-dom';

const activeDoms: Array<ReturnType<typeof independentDom>> = [];
afterEach(() => { activeDoms.splice(0).forEach(dom => dom.window.close()); vi.restoreAllMocks(); });

function form() {
  const dom = independentDom('<!doctype html><form id="form"><input aria-label="编辑文字" data-testid="text" value="original"><select aria-label="套餐" data-testid="plan"><option value="">请选择</option><option value="premium-id">高级套餐</option><option value="高级套餐">名称碰撞选项</option></select><button type="submit" data-testid="submit">保存订单</button><output id="saved">0</output></form>');
  activeDoms.push(dom);
  const doc = dom.window.document;
  const counts = { submit: 0, input: 0, change: 0 };
  doc.querySelector('form').addEventListener('submit', (event: Event) => { event.preventDefault(); counts.submit++; doc.querySelector('#saved').textContent = String(counts.submit); });
  const select = doc.querySelector('select') as HTMLSelectElement;
  select.addEventListener('input', () => counts.input++); select.addEventListener('change', () => counts.change++);
  dom.window.eval(RECORD_INJECT); dom.window.eval(REC_ACTIVE_ON);
  return { dom, doc, counts, drain: () => dom.window.eval(RECORD_DRAIN) as InteractionEvent[] };
}

function domAdapter(dom: ReturnType<typeof independentDom>): CdpAdapter {
  const find = (locator: { css?: string; testId?: string }) => dom.window.document.querySelector(locator.testId ? `[data-testid="${locator.testId}"]` : locator.css!);
  return {
    connect: async () => {}, disconnect: async () => {}, listTargets: () => [{ id: 'fixture', type: 'page', title: 'form' }], selectTarget() {},
    click: async locator => { find(locator).click(); },
    fill: async (locator, value) => { const input = find(locator); input.value = value; input.dispatchEvent(new dom.window.Event('input', { bubbles: true })); input.dispatchEvent(new dom.window.Event('change', { bubbles: true })); },
    select: async (locator, value, options) => { dom.window.eval(nativeSelectSource(locator, value, options)); },
    hover: async () => {}, wait: async () => {}, eval: async code => dom.window.eval(code), snapshot: async () => [], query: async locator => Boolean(find(locator)),
  };
}

describe('independent record/export/import/replay fidelity', () => {
  it.each(['', '  前后保留  ', ' \t  '])('records the exact final fill value %j and replays it after JSON roundtrip', async finalValue => {
    const f = form(); const input = f.doc.querySelector('input') as HTMLInputElement;
    input.value = finalValue; input.dispatchEvent(new f.dom.window.Event('input', { bubbles: true })); input.dispatchEvent(new f.dom.window.Event('change', { bubbles: true }));
    const events = f.drain(); expect(events).toHaveLength(1); expect(events[0]).toMatchObject({ type: 'fill', params: { value: finalValue } });
    const recorder = new Recorder(); events.forEach(event => recorder.record(event));
    const imported = importScript(exportScript(recorder.buildScript({ name: 'controlled' })));
    input.value = 'reset-before-replay';
    expect(await runCli({ adapter: domAdapter(f.dom), script: imported })).toEqual({ ok: true });
    expect(input.value).toBe(finalValue);
  });

  it('retains only the final same-target fill across drains, while keeping an equal input in another target', () => {
    const f = form(); const input = f.doc.querySelector('input') as HTMLInputElement;
    let recorded: InteractionEvent[] = [];
    for (const value of ['n', 'ni', '你好', '']) {
      input.value = value; input.dispatchEvent(new f.dom.window.Event('input', { bubbles: true }));
      for (const event of f.drain()) recorded = mergeRecordingEvent(recorded, { ...event, target: 'one' });
    }
    expect(recorded).toHaveLength(1); expect(recorded[0].params?.value).toBe('');
    recorded = mergeRecordingEvent(recorded, { ...recorded[0], target: 'two' });
    expect(recorded.map(event => event.target)).toEqual(['one', 'two']);
  });

  it.each(['premium-id', ''])('records an input/change pair as one select with actual value %j, and replays one pair', async value => {
    const f = form(); const select = f.doc.querySelector('select') as HTMLSelectElement;
    select.value = value; select.dispatchEvent(new f.dom.window.Event('input', { bubbles: true })); select.dispatchEvent(new f.dom.window.Event('change', { bubbles: true }));
    const events = f.drain(); expect(events).toHaveLength(1); expect(events[0]).toMatchObject({ type: 'select', params: { value } });
    const recorder = new Recorder(); events.forEach(event => recorder.record(event));
    const script = importScript(exportScript(recorder.buildScript({ name: 'controlled' })));
    select.value = value === '' ? 'premium-id' : ''; f.counts.input = 0; f.counts.change = 0;
    expect(await runCli({ adapter: domAdapter(f.dom), script })).toEqual({ ok: true });
    expect(select.value).toBe(value); expect(f.counts).toMatchObject({ input: 1, change: 1 });
  });

  it.each([
    { params: { value: 'premium-id' }, expected: 'premium-id' },
    { params: { optionText: '高级套餐' }, expected: 'premium-id' },
    { params: { value: '高级套餐', optionText: '高级套餐' }, expected: '高级套餐' },
    { params: { value: '', optionText: '高级套餐' }, expected: '' },
  ])('selects with frozen value/label precedence for $params', async ({ params, expected }) => {
    const f = form(); const adapter = domAdapter(f.dom); const select = vi.spyOn(adapter, 'select');
    const script = importScript(exportScript({ schema: 'electron-auto-test/step/v1', app: { name: 'controlled' }, steps: [{ id: 'choose', type: 'select', source: 'recorded', locator: { testId: 'plan' }, params }] }));
    expect(await runCli({ adapter, script })).toEqual({ ok: true });
    expect((f.doc.querySelector('select') as HTMLSelectElement).value).toBe(expected);
    expect(select).toHaveBeenCalledOnce(); expect(f.counts).toMatchObject({ input: 1, change: 1 });
  });

  it.each([1, 2])('records %i independent form activations and replays exactly that many business submissions', async activations => {
    const f = form(); const button = f.doc.querySelector('button') as HTMLButtonElement;
    const events: InteractionEvent[] = [];
    for (let index = 0; index < activations; index++) { button.click(); events.push(...f.drain()); }
    expect(f.counts.submit).toBe(activations); expect(events.filter(event => event.type === 'click')).toHaveLength(activations);
    const recorder = new Recorder(); events.forEach(event => recorder.record(event));
    const script = importScript(exportScript(recorder.buildScript({ name: 'controlled' })));
    f.counts.submit = 0;
    expect(await runCli({ adapter: domAdapter(f.dom), script })).toEqual({ ok: true });
    expect(f.counts.submit).toBe(activations); expect(f.doc.querySelector('#saved').textContent).toBe(String(activations));
  });

  it('does not produce a second business activation when click has already been drained before its submit consequence', async () => {
    const f = form(); const button = f.doc.querySelector('button') as HTMLButtonElement; const events: InteractionEvent[] = [];
    button.addEventListener('click', () => events.push(...f.drain()));
    button.click(); events.push(...f.drain());
    expect(f.counts.submit).toBe(1); expect(events.filter(event => event.type === 'click')).toHaveLength(1);
  });

  it.each(['missing', '高级'])('rejects an absent or non-exact label %j before any native select event', async label => {
    const f = form(); const adapter = domAdapter(f.dom); const dispatch = vi.spyOn(adapter, 'select');
    const result = await runCli({ adapter, script: { schema: 'electron-auto-test/step/v1', app: { name: 'controlled' }, steps: [{ id: 'bad-option', type: 'select', source: 'agent', locator: { testId: 'plan' }, params: { optionText: label } }] } });
    expect(result).toMatchObject({ ok: false, failedStepId: 'bad-option' }); expect(result.error).toContain('SELECT:');
    expect(dispatch).toHaveBeenCalledOnce(); expect(f.counts).toMatchObject({ input: 0, change: 0 });
  });

  it('selects the exact option node by label even when two options share an equal value', () => {
    const dom = independentDom('<select data-testid="duplicates"><option value="same">Alpha</option><option value="same">Beta</option></select>'); activeDoms.push(dom);
    const events: string[] = []; const select = dom.window.document.querySelector('select') as HTMLSelectElement;
    select.addEventListener('input', () => events.push('input')); select.addEventListener('change', () => events.push('change'));
    dom.window.eval(nativeSelectSource({ testId: 'duplicates' }, 'Beta', { by: 'label' }));
    expect(select.selectedIndex).toBe(1); expect(select.selectedOptions[0].label).toBe('Beta'); expect(events).toEqual(['input', 'change']);
  });

  it('uses semantic identity to distinguish equal valid ids in separate open ShadowRoots', () => {
    const dom = independentDom('<div id="first-host"></div><div id="second-host"></div>'); activeDoms.push(dom);
    const roots = ['first', 'second'].map(prefix => dom.window.document.getElementById(`${prefix}-host`).attachShadow({ mode: 'open' }));
    roots[0].innerHTML = '<select id="theme" aria-label="First theme"><option value="light">Light</option><option value="dark">Dark</option></select>';
    roots[1].innerHTML = '<select id="theme" aria-label="Second theme"><option value="light">Light</option><option value="dark">Dark</option></select>';
    dom.window.eval(nativeSelectSource({ css: '#theme', name: 'Second theme', role: 'combobox' }, 'dark'));
    expect(roots[0].querySelector('select').value).toBe('light'); expect(roots[1].querySelector('select').value).toBe('dark');
  });

  it('does not fabricate an unrelated cancel click for an implicit submit with no submit control', () => {
    const dom = independentDom('<form id="implicit"><input aria-label="Query"><button type="button">Cancel</button></form>'); activeDoms.push(dom);
    let actualSubmits = 0; dom.window.document.querySelector('form').addEventListener('submit', (event: Event) => { event.preventDefault(); actualSubmits++; });
    dom.window.eval(RECORD_INJECT); dom.window.eval(REC_ACTIVE_ON);
    dom.window.document.querySelector('form').dispatchEvent(new dom.window.SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: null }));
    const events = dom.window.eval(RECORD_DRAIN) as InteractionEvent[];
    expect(actualSubmits).toBe(1);
    // Existing click/fill/select cannot express this Enter activation; preserving an explicit gap is safer than a wrong click.
    expect(events.some(event => event.type === 'click' && event.locator?.name === 'Cancel')).toBe(false);
  });
});
