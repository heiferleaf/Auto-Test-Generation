import { afterEach, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runScript } from '../src/executor/executor';
import type { Script } from '../src/types/step';
import { contractDom } from './helpers/independent-ui-contract';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// Compare individual messages so unrelated changes cannot turn a static range hint into a warning.
function visibleWarnings(document: Document) {
  const messages = new Set<string>();
  const walker = document.createTreeWalker(document.body, document.defaultView!.NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const parent = walker.currentNode.parentElement;
    if (!parent?.closest('[role="alert"], [aria-live], [data-banner], [data-edit-area], [data-save-notice], [data-run-notice]')) continue;
    if (parent.closest('[hidden], [aria-hidden="true"]')) continue;
    const text = walker.currentNode.textContent?.trim() ?? '';
    if (/整数|超出|超过|上限|范围|无效|非法|格式有误|loopCount|9007199254740991/.test(text)) messages.add(text);
  }
  return messages;
}

const edits = [
  { unsafe: '9007199254740993' },
  { unsafe: '9007199254740990.1' },
  { unsafe: '1e-400' },
  { unsafe: '1e-400', toggle: 'remove-loop-condition' },
  { unsafe: '9007199254740990.1', toggle: 'add-loop-condition' },
];
it.each(edits)('preserves the draft and input when rejecting $unsafe (toggle=$toggle)', async ({ unsafe, toggle }) => {
  const app = await contractDom();
  try {
    const draft: Script = {
      schema: 'electron-auto-test/step/v2', app: { name: 'Queue' }, steps: [{
        id: 'batch', type: 'repeat', source: 'agent',
        control: {
          kind: 'while', loopCount: 1,
          condition: toggle === 'add-loop-condition' ? undefined : { kind: 'exists', locator: { css: '#pending' } },
        },
        children: [{ id: 'submit', type: 'click', source: 'agent', locator: { css: '#submit' } }],
      }],
    };
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
    app.import(draft);
    const group = () => app.document.querySelector<HTMLElement>('[data-cfg-node="batch"]');
    await vi.waitFor(() => expect(group()).toBeTruthy());
    group()!.click();
    app.click('edit');
    const count = () => app.document.querySelector<HTMLInputElement>('[data-edit-field="control.loopCount"]');
    expect(count()?.value).toBe('1');
    const before = visibleWarnings(app.document);
    expect(count()?.validationMessage).toBe('');
    const button = (action: string) => app.document.querySelector<HTMLButtonElement>('[data-action="' + action + '"]')!;
    if (toggle) expect(button(toggle).disabled).toBe(false);
    app.set('control.loopCount', unsafe);
    const warned = () => Boolean(count()?.validationMessage)
      || [...visibleWarnings(app.document)].some(message => !before.has(message));
    const kind = () => app.document.querySelector<HTMLSelectElement>('[data-edit-field="condition.kind"]');
    const switched = () => Boolean(kind()) === (toggle === 'add-loop-condition');
    function setCondition() {
      // A missing condition must not mask a rounded count.
      app.set('condition.kind', 'textContains');
      kind()!.dispatchEvent(new app.dom.window.Event('change', { bubbles: true }));
      app.set('condition.value', '待核实');
    }
    if (toggle) {
      button(toggle).click();
      expect.soft(count()?.value).toBe(unsafe);
      if (!switched()) expect.soft(warned()).toBe(true);
      else if (kind()) setCondition();
    }
    button('save-edit').click();
    expect.soft(warned()).toBe(true);
    expect.soft(count()?.value).toBe(unsafe);
    expect.soft(app.document.querySelector('[data-save-notice]')?.textContent ?? '').not.toContain('已保存');
    expect.soft((await app.exported()).steps).toEqual(draft.steps);

    if (toggle) {
      app.set('control.loopCount', '2');
      if (!switched()) {
        app.click(toggle);
        if (toggle === 'add-loop-condition') setCondition();
      }
      app.click('save-edit');
      const saved: Script = await app.exported();
      expect(saved.steps[0].control?.loopCount).toBe(2);
      expect(saved.steps[0].children).toEqual(draft.steps[0].children);
      if (toggle === 'add-loop-condition') {
        expect(saved.steps[0].control?.condition).toMatchObject({ kind: 'textContains', value: '待核实' });
      } else expect(saved.steps[0].control?.condition).toBeUndefined();
      return;
    }
    app.set('control.loopCount', String(Number.MAX_SAFE_INTEGER));
    app.click('save-edit');
    const saved: Script = await app.exported();
    expect(saved.steps[0].control).toEqual({ ...draft.steps[0].control, loopCount: Number.MAX_SAFE_INTEGER });
    expect(saved.steps[0].children).toEqual(draft.steps[0].children);
    const effects: string[] = [];
    const unexpected = () => { throw new Error('Unexpected adapter call'); };
    const adapter: CdpAdapter = {
      async query(locator) {
        effects.push('read ' + locator.css);
        if (effects.length > 3) throw new Error('Read after the queue emptied');
        return effects.length === 1 ? {} : null;
      },
      async click(locator) {
        effects.push(locator.css!);
        if (effects.length !== 2) throw new Error('Unexpected submission');
      },
      connect: unexpected, disconnect: unexpected, listTargets: unexpected, selectTarget: unexpected,
      select: unexpected, hover: unexpected, wait: unexpected, eval: unexpected, snapshot: unexpected, fill: unexpected,
    };
    app.setPlaybackHandler(async (script, from) => {
      if (!script.steps[0].children?.length) throw new Error('Missing loop body');
      await runScript(adapter, script, undefined, from);
      return { ok: true };
    });
    app.click('run-all');
    await vi.waitFor(() => {
      const requests = app.requests.filter(request => request.method === 'playback');
      expect(requests).toHaveLength(1);
      expect(requests[0].args[0].steps).toEqual(saved.steps);
      expect(app.document.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(false);
    });
    expect(effects).toEqual(['read #pending', '#submit', 'read #pending']);
  } finally {
    await app.close();
  }
});

it('keeps the open draft on a fractional file import and accepts a corrected file on retry', async () => {
  const app = await contractDom();
  try {
    const original: Script = {
      schema: 'electron-auto-test/step/v2', app: { name: 'Original' },
      steps: [{ id: 'original', type: 'click', source: 'agent', locator: { css: '#first' } }],
    };
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
    app.import(original);
    const node = (id: string) => app.document.querySelector('[data-cfg-node="' + id + '"]');
    await vi.waitFor(() => expect(node('original')).toBeTruthy());
    const before = visibleWarnings(app.document);
    const alert = vi.spyOn(app.dom.window, 'alert').mockImplementation(() => {});
    function choose(token: string) {
      app.click('import');
      const input = app.document.querySelector<HTMLInputElement>('[data-import-file]')!;
      const json = '{"schema":"electron-auto-test/step/v2","app":{"name":"New"},"steps":['
        + '{"id":"batch","type":"repeat","source":"agent","control":{"kind":"while","loopCount":' + token + '},'
        + '"children":[{"id":"submit","type":"click","source":"agent","locator":{"css":"#submit"}}]}]}';
      const text = vi.fn(async () => json);
      Object.defineProperty(input, 'files', { configurable: true, value: [{ name: 'queue.json', text }] });
      input.dispatchEvent(new app.dom.window.Event('change', { bubbles: true }));
      return { json, text };
    }
    const bad = choose('1e-400');
    const warned = () => alert.mock.calls.some(args => /loopCount|循环次数|整数/.test(String(args[0])))
      || [...visibleWarnings(app.document)].some(message => !before.has(message));
    await vi.waitFor(() => expect(warned() || Boolean(node('batch'))).toBe(true));
    expect(bad.text).toHaveBeenCalled();
    expect.soft(warned()).toBe(true);
    expect.soft(node('original')).toBeTruthy();
    expect.soft(node('batch')).toBeNull();
    expect.soft(await app.exported()).toMatchObject(original);

    const good = choose('2.0');
    await vi.waitFor(() => expect(node('batch')).toBeTruthy());
    expect(good.text).toHaveBeenCalled();
    expect(node('original')).toBeNull();
    expect(await app.exported()).toMatchObject(JSON.parse(good.json));
  } finally {
    await app.close();
  }
});
