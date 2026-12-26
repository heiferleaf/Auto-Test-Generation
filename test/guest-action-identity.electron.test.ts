import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import type { RunResultWithProgress } from '../src/types/run';
import { SCRIPT_SCHEMA, type Locator, type Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const approve = { testId: 'approve', name: 'Approve B', textExact: true };
const memo = { testId: 'memo', name: 'Memo B', textExact: true };
const region = { css: 'output' };
const receipt = 'Guest parcel ready';
const visibleReceipt = { kind: 'textContains', value: receipt, locator: region } as const;
const pending = { values: ['draft A', 'draft B', 'archive'], events: [], receipt };
const pressed = [['pointerdown', 'approveB', true, true], ['click', 'approveB', true, true]];
const stale = /冲突|不一致|不符|不匹配|未匹配|无匹配|找不到|未找到|未定位|不再匹配|conflict|mismatch|not found|no match/i;
const reasons = {
  renamed: /改名|已变|改变|变化|变更|冲突|不一致|不符|不匹配|不再匹配|changed|conflict|mismatch/i,
  replaced: /替换|切换(?:编辑)?对象|脱离|移除|失效|已变|改变|变化|变更|丢失焦点|失去焦点|detached|replaced|stale|changed|lost focus/i,
  duplicated: /歧义|不唯一|重名|多个|多项|多处|ambiguous|multiple|not unique/i,
};

// Each surface has a matching control, a duplicate test ID and a duplicate name.
const setup = `(() => {
  const main = document.createElement('main');
  document.querySelector('main').replaceWith(main);
  main.innerHTML = '<button id="approveA" data-testid="approve" aria-label="Approve A">Parcel A</button>' +
    '<button id="approveB" data-testid="approve" aria-label="Approve B">Parcel B</button>' +
    '<button id="past" data-testid="old" aria-label="Approve B">Archive</button><br>' +
    '<input id="memoA" data-testid="memo" aria-label="Memo A" value="draft A">' +
    '<input id="memoB" data-testid="memo" aria-label="Memo B" value="draft B">' +
    '<input id="history" data-testid="old" aria-label="Memo B" value="archive"><output></output>';
  const output = main.querySelector('output');
  const editor = main.querySelector('#memoB');
  const submit = main.querySelector('#approveB');
  output.value = location.search ? '${receipt}' : 'Host parcel ready';
  const events = [];
  for (const type of ['pointerdown', 'click', 'input', 'focus', 'beforeinput', 'change']) {
    main.addEventListener(type, event => {
      const el = event.target;
      if (type === 'click') output.value = 'Submitted ' + el.id;
      if (type === 'pointerdown' || type === 'click') events.push([type, el.id, el === submit, event.isTrusted]);
      else if (type === 'focus' && el.matches('input,[contenteditable]')) events.push([type, el.id, el.value, el === editor]);
      else if (type !== 'focus') events.push([type, el.id, el.value ?? el.textContent, el === editor]);
    }, true);
  }
  window.state = () => ({ events, receipt: output.value,
    values: [...main.querySelectorAll('input,[contenteditable]')].map(el => el.value ?? el.textContent) });
})()`;

describe.runIf(!!executablePath)('independent Electron guest action identity through stdio MCP', () => {
  const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call, client } = session;
  let host: string, target: string;

  function guest(code: string) {
    return session.page.locator('webview').evaluate((view, source) =>
      (view as HTMLElement & { executeJavaScript(code: string): Promise<unknown> }).executeJavaScript(source), code);
  }

  beforeEach(async () => {
    await session.page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    await session.page.evaluate(setup);
    await guest(setup);
    const targets = await call<Array<{ id: string; type: string; title: string }>>('app.list_targets');
    const id = (type: string, title: string) => {
      const matches = targets.filter(t => t.type === type && t.title === title);
      expect(matches).toHaveLength(1);
      return matches[0].id;
    };
    host = id('page', 'Scoped ledger');
    target = id('webview', 'Scoped guest ledger');
    expect(host).not.toBe(target);
    await checkState();
  }, 30_000);

  function parkPointer() {
    return session.page.locator('webview').evaluate(view =>
      (view as HTMLElement & { sendInputEvent(event: object): Promise<void> })
        .sendInputEvent({ type: 'mouseMove', x: 700, y: 270 }));
  }

  async function checkState(events: unknown[] = [], completed = false) {
    expect.soft(await session.page.evaluate('window.state()')).toEqual({ ...pending, receipt: 'Host parcel ready' });
    expect.soft(await guest('window.state()')).toEqual({
      values: completed ? ['draft A', 'revised', 'archive'] : pending.values,
      events, receipt: completed ? 'Submitted approveB' : receipt,
    });
  }

  const click = (locator: Locator = approve): Step => ({ id: 'approve', target, source: 'agent', type: 'click', locator });
  const fill = (locator: Locator = memo): Step => ({
    id: 'edit', target, source: 'agent', type: 'fill', locator, params: { value: 'revised' },
  });
  const follow = (): Step => ({ ...click({ css: '#approveA' }), id: 'continue', target: host });

  async function run(...steps: Step[]) {
    const script = { schema: SCRIPT_SCHEMA, app: { name: 'Scoped ledger' }, steps };
    return call<RunResultWithProgress>('actions.execute_steps', { script, includeProgress: true });
  }

  async function refuse(step: Step, reason: RegExp) {
    const result = await run(step, follow());
    expect.soft(result, JSON.stringify(result)).toMatchObject({
      ok: false, failedStepId: step.id, error: expect.stringMatching(reason),
    });
    expect.soft(result.progress).toEqual({ [step.id]: 'fail' });
    // A failed script carries the diagnostic inside its result, unlike a failed MCP read.
    if (result.error) expectReadFailure({ isError: !result.ok, content: [{ type: 'text', text: result.error }] });
  }

  // Keep the original editor, values and event order relative to the trusted press and click.
  const focus = ['focus', 'memoB', 'draft B', true];
  const before = ['beforeinput', 'memoB', 'draft B', true];
  const saved = [focus, before, ['input', 'memoB', 'revised', true], ['change', 'memoB', 'revised', true]];

  it('edits and approves B exactly once without a role, even with both kinds of decoy', async () => {
    const result = await run(fill(), click());
    await checkState([...saved, ...pressed], true);
    expect(result, result.error).toMatchObject({ ok: true, progress: { edit: 'pass', approve: 'pass' } });
  }, 30_000);

  it.each(['click', 'fill'])('rejects a stale exact name on the only remaining test ID for %s', async type => {
    await guest(`for (const id of ['approve', 'memo']) {
      document.getElementById(id + 'A').dataset.testid = 'retired';
      document.getElementById(id + 'B').ariaLabel += ' archived';
    }`);
    await refuse(type === 'click' ? click() : fill(), stale);
    await checkState();
  }, 30_000);

  const mutations = ['renamed', 'replaced', 'duplicated'] as const;
  it.each(mutations)('never presses a button %s on pointer entry', async mode => {
    // Start off the control. Put B first so even a first-match implementation reaches the hover mutation.
    await parkPointer();
    await guest(`(() => {
      const button = document.querySelector('#approveB');
      document.querySelector('#approveA').before(button);
      const mode = '${mode}';
      // Events dispatched to a detached original cannot reach the main element.
      const originalPresses = [];
      for (const type of ['pointerdown', 'mousedown', 'click']) {
        button.addEventListener(type, () => originalPresses.push(type), true);
      }
      button.addEventListener('pointerenter', event => {
        if (mode === 'renamed') button.ariaLabel = 'Delete B';
        if (mode === 'replaced') button.replaceWith(button.cloneNode(true));
        if (mode === 'duplicated') document.querySelector('#approveA').ariaLabel = 'Approve B';
        window.hoverChange = [mode, event.isTrusted, button.isConnected, originalPresses];
      }, { once: true });
      window.hoverChange = null;
    })()`);
    await refuse(click(), reasons[mode]);
    expect.soft(await guest('window.hoverChange')).toEqual([mode, true, mode !== 'replaced', []]);
    await checkState();
  }, 30_000);

  for (const event of ['focus', 'beforeinput']) {
    it.each(mutations)('preserves both drafts when the editor is %s during ' + event, async mode => {
      await guest(`(() => {
        const main = document.querySelector('main');
        const field = main.querySelector('#memoB');
        const detachedEvents = [];
        for (const type of ['beforeinput', 'input', 'change']) field.addEventListener(type, () => {
          if (!main.contains(field)) detachedEvents.push([type, field.value]);
        }, true);
        main.original = () => ({ same: field === main.querySelector('#memoB'), connected: field.isConnected,
          value: field.value, detachedEvents });
        field.addEventListener('${event}', () => {
          if ('${mode}' === 'renamed') field.ariaLabel = 'Private memo';
          else if ('${mode}' === 'replaced') field.replaceWith(field.cloneNode(true));
          else document.querySelector('#memoA').ariaLabel = field.ariaLabel;
        }, { once: true });
      })()`);
      await refuse(fill(), reasons[mode]);
      expect.soft(await guest("document.querySelector('main').original()")).toEqual({
        same: mode !== 'replaced', connected: mode !== 'replaced', value: 'draft B', detachedEvents: [],
      });
      expect.soft(await guest("[...document.querySelectorAll('[data-testid=memo]')].map(el => el.ariaLabel)"))
        .toEqual([mode === 'duplicated' ? 'Memo B' : 'Memo A', mode === 'renamed' ? 'Private memo' : 'Memo B']);
      await checkState(event === 'focus' ? [focus] : [focus, before]);
    }, 30_000);
  }

  // Reuse the form's original event recorder when moving the entire form into
  // a same-origin frame. The recorder outlives any visual change to its owner.
  async function withStableField(nested: boolean, exercise: () => Promise<void>) {
    await guest(`(async () => {
      const main = document.querySelector('main');
      main.querySelector('#memoA').dataset.testid = 'other-memo';
      if (!${nested}) return;
      const wrapper = document.createElement('div');
      const frame = document.createElement('iframe');
      frame.style.cssText = 'width:740px;height:220px;border:0';
      wrapper.append(frame);
      const loaded = new Promise(resolve => { frame.onload = () => resolve(); });
      frame.srcdoc = '<!doctype html><body></body>';
      main.replaceWith(wrapper);
      await loaded;
      frame.contentDocument.body.append(main);
      window.restoreForm = () => {
        wrapper.replaceWith(main);
        delete window.restoreForm;
        return main.isConnected && main.ownerDocument === document;
      };
    })()`);
    try {
      await checkState();
      await exercise();
    } finally {
      await guest('delete window.fieldState');
      if (nested) expect(await guest('window.restoreForm()')).toBe(true);
    }
  }

  const stableFields: [string, Locator][] = [['CSS', { css: '#memoB' }], ['test ID', { testId: 'memo' }]];
  for (const [kind, locator] of stableFields) {
    it.each([false, true])('edits an unchanged field by ' + kind + ' and submits once, nested = %s', async nested => {
      await withStableField(nested, async () => {
        const result = await run(fill(locator), click({ css: '#approveB' }));
        await checkState([...saved, ...pressed], true);
        expect(result, result.error).toMatchObject({ ok: true, progress: { edit: 'pass', approve: 'pass' } });
      });
    }, 30_000);

    for (const event of ['focus', 'beforeinput']) {
      it.each(['rename', 'retype', 'hide-owner'])('rejects a ' + kind + ' field after %s on ' + event, async mode => {
        const nested = mode === 'hide-owner';
        await withStableField(nested, async () => {
          await guest(`(() => {
            const frame = document.querySelector('iframe');
            const doc = frame ? frame.contentDocument : document;
            const field = doc.querySelector('#memoB');
            const wrapper = frame?.parentElement;
            let changed = 0;
            field.addEventListener('${event}', () => {
              changed++;
              if ('${mode}' === 'rename') field.ariaLabel = 'Private memo';
              if ('${mode}' === 'retype') field.type = 'password';
              if ('${mode}' === 'hide-owner') wrapper.style.opacity = '0';
            });
            window.fieldState = () => ({
              changed, same: field === doc.querySelector('#memoB') && field.isConnected,
              testId: field.dataset.testid, name: field.ariaLabel, type: field.type, value: field.value,
              hiddenOwner: !!wrapper && getComputedStyle(wrapper).opacity === '0',
            });
          })()`);
          const reason = nested
            ? /不可见|隐藏|透明|宿主|不可访问|不可用|失效|改变|变化|不一致|hidden|invisible|not visible|inaccessible|changed/i
            : /改名|名称|类型|对象|改变|变化|变更|已变|不一致|不匹配|失效|changed|mismatch|type|name/i;
          await refuse(fill(locator), reason);
          expect.soft(await guest('window.fieldState()')).toEqual({
            changed: 1, same: true, testId: 'memo', value: 'draft B',
            name: mode === 'rename' ? 'Private memo' : 'Memo B', type: mode === 'retype' ? 'password' : 'text',
            hiddenOwner: nested,
          });
          await checkState(event === 'focus' ? [focus] : [focus, before]);
        });
      }, 30_000);
    }
  }

  it('does not publish cached or current controls as visible while the entire webview is hidden', async () => {
    type SnapshotNode = { visible: boolean; name?: string; role?: string };
    const view = session.page.locator('webview');
    const snapshot = () => call<SnapshotNode[]>('page.snapshot', { targetId: target });
    const buttons = (nodes: SnapshotNode[]) => nodes.filter(n => n.visible && n.role === 'button').map(n => n.name);
    expect(buttons(await snapshot())).toContain('Approve A');
    try {
      await view.evaluate(el => { el.style.opacity = '0'; });
      expect(await view.evaluate(el => getComputedStyle(el).opacity)).toBe('0');
      expect(await guest(`document.querySelector('#approveA').ariaLabel = 'Approve revised parcel'`))
        .toBe('Approve revised parcel');
      const reply = await client.callTool({ name: 'page.snapshot', arguments: { targetId: target } });
      if (reply.isError) {
        expect(expectReadFailure(reply)).toMatch(/不可见|未显示|隐藏|透明|不可访问|not visible|invisible|hidden|inaccessible/i);
      } else {
        const nodes: SnapshotNode[] = JSON.parse(replyText(reply));
        expect(nodes).toContainEqual(expect.objectContaining({
          role: 'button', name: 'Approve revised parcel', visible: false,
        }));
        expect(nodes.every(n => n.visible === false)).toBe(true);
        expect(nodes.map(n => n.name)).not.toContain('Approve A');
      }
      await checkState();
    } finally { await view.evaluate(el => el.style.removeProperty('opacity')); }
    const restored = buttons(await snapshot());
    expect(restored).toContain('Approve revised parcel');
    expect(restored).not.toContain('Approve A');
    await checkState();
  }, 30_000);

  it.each(['opacity', 'scale', 'modal'])('blocks receipts and actions until the host restores the guest (%s)', async mode => {
    const view = session.page.locator('webview');
    const reason = mode === 'modal' ? /模态|对话框|遮挡|modal|dialog/i : /不可见|未显示|隐藏|透明|缩放|不可访问|not visible|invisible|hidden|inaccessible/i;
    const blocked = () => view.evaluate((el, mode) => mode === 'modal' ? !!document.querySelector('dialog:modal')
      : mode === 'scale' ? el.getBoundingClientRect().width === 0 : getComputedStyle(el).opacity === '0', mode);
    const gate: Step = { id: 'check', target, type: 'assert', source: 'agent', expect: visibleReceipt };
    const edit = fill({ css: '#memoB' }), submit = click({ css: '#approveB' });
    const probes = [
      { name: 'page.read_text', arguments: { targetId: target, locator: region } },
      { name: 'page.read_text', arguments: { targetId: target } },
      { name: 'page.wait', arguments: { targetId: target, text: receipt, durationMs: 0 } },
      { name: 'page.waitUntil', arguments: { targetId: target, ...visibleReceipt, timeoutMs: 0 } },
    ];
    try {
      await parkPointer();
      await view.evaluate((el, mode) => {
        if (mode === 'opacity') el.style.opacity = '0';
        if (mode === 'scale') el.style.transform = 'scale(0)';
        if (mode === 'modal') {
          const dialog = document.createElement('dialog');
          dialog.textContent = 'Review parcel';
          document.body.append(dialog);
          dialog.showModal();
        }
      }, mode);
      expect(await blocked()).toBe(true);
      expect(await guest("document.querySelector('output').innerText")).toBe(receipt);
      await guest(`window.entries = [];
        document.querySelector('main').addEventListener('pointerenter', event => {
          if (event.target.matches('button,input')) window.entries.push(event.target.id);
        }, true)`);
      for (const probe of probes) {
        const reply = await client.callTool(probe);
        expect.soft(reply.isError, probe.name + ' ' + replyText(reply)).toBe(true);
        if (reply.isError) {
          // Wait errors may quote the requested text. They still have to explain the obstruction.
          const excluded = probe.name === 'page.read_text' ? [receipt, 'Host parcel ready'] : ['Host parcel ready'];
          expect.soft(expectReadFailure(reply, excluded), probe.name).toMatch(reason);
        }
      }
      await refuse(gate, reason);
      await refuse(edit, reason);
      await refuse(submit, reason);
      expect.soft(await guest('window.entries')).toEqual([]);
      expect(await blocked()).toBe(true);
      await checkState();
    } finally {
      await view.evaluate(el => {
        el.style.removeProperty('opacity');
        el.style.removeProperty('transform');
        document.querySelector('dialog')?.remove();
      });
    }
    expect(await blocked()).toBe(false);
    for (const probe of probes) {
      const response = await call(probe.name, probe.arguments);
      if (probe.name === 'page.read_text') expect(response).toEqual({ text: expect.stringContaining(receipt), truncated: false });
      else expect(response).toMatchObject({ ok: true });
    }
    await checkState();
    expect.soft(await guest('window.entries')).toEqual([]);
    const result = await run(gate, edit, submit);
    await checkState([...saved, ...pressed], true);
    expect(result, result.error).toMatchObject({ ok: true, progress: { check: 'pass', edit: 'pass', approve: 'pass' } });
    expect(await call('page.read_text', probes[0].arguments)).toEqual({ text: 'Submitted approveB', truncated: false });
  }, 30_000);
});
