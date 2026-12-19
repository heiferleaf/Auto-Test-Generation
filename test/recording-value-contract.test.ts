import { JSDOM, type TestDom } from './helpers/dom';
import { afterEach, describe, expect, it } from 'vitest';
import { RECORD_DRAIN, RECORD_INJECT } from '../src/recorder/inject';
import { mergeRecordingEvent, shouldKeepRecordingEvent, type InteractionEvent } from '../src/recorder/recorder';

const contexts: TestDom[] = [];
afterEach(() => { for (const dom of contexts.splice(0)) dom.window.close(); });
function setup() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' }); contexts.push(dom);
  const win = dom.window;
  win.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 120, bottom: 40, width: 120, height: 40, toJSON() {} });
  win.eval(RECORD_INJECT);
  return { win, doc: win.document, drain: (): InteractionEvent[] => win.eval(RECORD_DRAIN) };
}

describe('literal edited values survive every recording filter', () => {
  it.each([
    ['empty', '{}'], ['whitespace', '{"css":"  "}'], ['unknown key', '{"selector":"#credential"}'],
  ])('omits valueless fills with a %s locator from recording history', (_kind, json) => {
    const locator = JSON.parse(json);
    const history = mergeRecordingEvent([], { type: 'fill', locator, params: {} });
    expect(history).toEqual([]);
  });

  it.each(['', '  ', '\n', '__ATG_EMPTY_FILL__'])('preserves an actual input event with value %j', value => {
    const { win, doc, drain } = setup();
    const input = doc.createElement('textarea'); input.value = 'before'; input.setAttribute('aria-label', 'Message'); doc.body.append(input);
    input.dispatchEvent(new win.InputEvent('beforeinput', { bubbles: true }));
    input.value = value; input.dispatchEvent(new win.Event('input', { bubbles: true }));
    const events = drain();
    expect(events).toHaveLength(1); expect(events[0]).toMatchObject({ type: 'fill', params: { value } });
    expect(shouldKeepRecordingEvent(events[0])).toBe(true);
    const history = mergeRecordingEvent([{ ...events[0], params: { value: 'before' } }], events[0]);
    expect(history).toHaveLength(1); expect(history[0].params?.value).toBe(value);
  });
  it('beforeinput and an unchanged keydown do not fabricate a fill', () => {
    const { win, doc, drain } = setup();
    const input = doc.createElement('textarea'); input.value = 'unchanged'; doc.body.append(input);
    input.dispatchEvent(new win.InputEvent('beforeinput', { bubbles: true }));
    input.dispatchEvent(new win.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' }));
    expect(drain()).toEqual([]);
  });
  it('contenteditable preserves leading/trailing spaces and line breaks', () => {
    const { win, doc, drain } = setup();
    const input = doc.createElement('div'); input.setAttribute('contenteditable', 'true'); input.setAttribute('role', 'textbox'); doc.body.append(input);
    input.textContent = '  first\nlast  '; input.dispatchEvent(new win.Event('input', { bubbles: true }));
    expect(drain()).toMatchObject([{ type: 'fill', params: { value: '  first\nlast  ' } }]);
  });
  it('a native select input/change pair records one selection with its real value', () => {
    const { win, doc, drain } = setup();
    const select = doc.createElement('select'); select.setAttribute('aria-label', 'Theme');
    select.add(new win.Option('Light label', 'light')); select.add(new win.Option('Dark label', 'dark-value')); doc.body.append(select);
    select.value = 'dark-value'; select.dispatchEvent(new win.Event('input', { bubbles: true })); select.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(drain()).toMatchObject([{ type: 'select', params: { value: 'dark-value' } }]);
    select.value = ''; select.add(new win.Option('Empty choice', '')); select.value = '';
    select.dispatchEvent(new win.Event('input', { bubbles: true })); select.dispatchEvent(new win.Event('change', { bubbles: true }));
    expect(drain()).toMatchObject([{ type: 'select', params: { value: '' } }]);
  });
  it('checkbox activation records its click without fabricating a fill of "on"', () => {
    const { doc, drain } = setup(); const checkbox = doc.createElement('input'); checkbox.type = 'checkbox'; doc.body.append(checkbox);
    checkbox.click(); expect(checkbox.checked).toBe(true);
    expect(drain().map(event => event.type)).toEqual(['click']);
  });
  it('the first key-only value update in an open ShadowRoot uses the inner focus baseline', () => {
    const { win, doc, drain } = setup(); const host = doc.createElement('div'); const root = host.attachShadow({ mode: 'open' });
    const input = doc.createElement('textarea'); root.append(input); doc.body.append(host);
    input.focus(); input.value = 'first edit';
    input.dispatchEvent(new win.KeyboardEvent('keydown', { bubbles: true, composed: true, key: 't' }));
    expect(drain()).toMatchObject([{ type: 'fill', params: { value: 'first edit' } }]);
  });
});

describe('one form activation is one replayable operation', () => {
  it('two independent submit-button clicks remain two actions, not four and not one', () => {
    const { doc, drain } = setup(); const form = doc.createElement('form'); const button = doc.createElement('button'); button.type = 'submit'; button.textContent = 'Submit'; form.append(button); doc.body.append(form);
    let submissions = 0; form.addEventListener('submit', event => { event.preventDefault(); submissions++; });
    button.click(); button.click(); expect(submissions).toBe(2);
    expect(drain().map(event => event.type)).toEqual(['click', 'click']);
  });
  it('draining the click before its submit event does not create a second click', () => {
    const { doc, drain } = setup(); const form = doc.createElement('form'); const button = doc.createElement('button'); button.type = 'submit'; button.textContent = 'Submit'; form.append(button); doc.body.append(form);
    form.addEventListener('submit', event => event.preventDefault());
    const earlier: InteractionEvent[] = []; button.addEventListener('click', () => earlier.push(...drain()));
    button.click(); expect([...earlier, ...drain()].filter(event => event.type === 'click')).toHaveLength(1);
  });
  it('flushes the final input before a submit fallback', () => {
    const { win, doc, drain } = setup(); const form = doc.createElement('form'); const input = doc.createElement('input'); const button = doc.createElement('button'); button.type = 'submit'; button.textContent = 'Send'; form.append(input, button); doc.body.append(form);
    form.addEventListener('submit', event => event.preventDefault());
    input.value = 'final'; input.dispatchEvent(new win.Event('input', { bubbles: true })); form.requestSubmit(button);
    expect(drain().map(event => event.type)).toEqual(['fill', 'click']);
  });
});
