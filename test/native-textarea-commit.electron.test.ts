import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';
import { cancelled, capacity, dispatched, expectUnconfirmed, fault, targetChanged } from './helpers/textarea-outcome';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const setup = `(() => {
  window.orderListeners?.abort();
  const { signal } = window.orderListeners = new AbortController();
  const main = document.querySelector('main');
  main.innerHTML = '<textarea id="note" maxlength="8" aria-label="备注">原稿</textarea>' +
    '<textarea id="other" aria-label="备注">邻稿</textarea><button>确认</button>';
  const [note, other] = main.querySelectorAll('textarea');
  const attempts = [], events = [], guards = [], previews = [];
  const order = location.search ? 'A17' : 'C19';
  let saved = [order, '原稿'];
  for (const field of [note, other]) {
    const owner = field === note ? order : 'B18';
    field.oninput = () => {
      saved = [owner, field.value];
      events.push(['save', ...saved]);
    };
  }
  for (const type of ['beforeinput', 'textInput']) {
    document.addEventListener(type, event => {
      if (event.target !== note && event.target !== other) return;
      const name = event.target === note ? 'note' : 'other';
      previews.push([type, name, event.target.value]);
      if (type === 'beforeinput') attempts.push(name);
    }, { capture: true, signal });
  }
  main.querySelector('button').onclick = () => events.push(['submit', ...saved, note.value]);
  window.readOrder = () => ({ values: [note.value, other.value], attempts, events, guards, saved, previews });
  window.intercept = (mode, stop) => {
    if (mode === 'rollback' || mode === 'syncRollback' || mode === 'remove') {
      note.addEventListener('input', () => {
        if (mode === 'rollback') queueMicrotask(() => queueMicrotask(() => { note.value = '原稿'; guards.push(mode); }));
        else if (mode === 'syncRollback') { note.value = '原稿'; guards.push(mode); }
        else { note.remove(); guards.push(mode); }
      }, { once: true });
      return;
    }
    const capture = stop === 'stopPropagation';
    (capture ? document : note).addEventListener('beforeinput', event => {
      if (stop) { event[stop](); guards.push(stop); }
      if (mode !== 'exact') guards.push(mode);
      guards.push(note.value);
      if (mode === 'cancel') event.preventDefault();
      if (mode === 'redirect') other.focus();
      if (mode === 'reassign') { note.id = 'archived'; other.id = 'note'; }
      if (mode === 'shrink') note.maxLength = 7;
    }, { capture, once: true, signal });
  };
})()`;

describe.runIf(!!executablePath)('UC-03 独立 Electron webview 中的多行备注', () => {
  const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const guest = (code: string) => session.page.locator('webview').evaluate((view, source) =>
    (view as HTMLElement & { executeJavaScript(code: string): Promise<unknown> }).executeJavaScript(source), code);

  function orderReader(surface: 'guest' | 'host', original = '原稿') {
    let previewCount = 0;
    return async () => {
      const result = surface === 'guest' ? await guest('readOrder()') : await session.page.evaluate('readOrder()');
      const { previews, ...state } = result as { previews: [string, string, string][]; attempts: string[] };
      const current = previews.slice(previewCount);
      previewCount = previews.length;
      expect(current.filter(([type]) => type === 'textInput').length).toBeLessThanOrEqual(1);
      for (const [type, name, value] of current) {
        expect(value, surface + ' ' + type + ' ' + name).toBe(name === 'note' ? original : '邻稿');
      }
      return state;
    };
  }

  const cases: [string, string?][] = [
    ['exact'], ['overflow'], ['shrink'], ['cancel'], ['redirect'], ['reassign'], ['rollback'], ['syncRollback'], ['remove'],
    ['emptyClear'], ['clearRollback'],
  ];
  for (const stop of ['stopImmediatePropagation', 'stopPropagation']) {
    cases.push(['exact', stop], ['shrink', stop], ['reassign', stop]);
  }
  for (const [mode, stop] of cases) {
    const label = mode === 'exact' ? '规范化后刚好容纳，只保存并提交一次'
      : mode === 'emptyClear' ? '可见值为空时仍需保存一次空值覆盖旧缓存，再提交空值'
      : mode === 'clearRollback' ? '清空后同步恢复原稿，不再清空或提交'
      : mode === 'cancel' ? '取消后不写入，另发请求时仅保存并提交一次' : mode + ' 写入步骤失败，不继续提交';
    it(stop ? stop + ' ' + label : label, async () => {
      const { page, call } = session;
      await page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
      await page.evaluate(setup);
      await guest(setup);
      const empty = mode === 'emptyClear';
      if (empty) await guest("document.querySelector('#note').value = ''");
      const readHost = orderReader('host');
      const readGuest = orderReader('guest', empty ? '' : '原稿');
      const initial = { values: ['原稿', '邻稿'], saved: ['A17', '原稿'], attempts: [], events: [], guards: [] };
      const host = { ...initial, saved: ['C19', '原稿'] };
      expect(await readHost()).toEqual(host);
      expect(await readGuest()).toEqual(empty ? { ...initial, values: ['', '邻稿'] } : initial);
      const targets = await call<{ id: string; type: string; title: string }[]>('app.list_targets');
      const matches = targets.filter(t => t.type === 'webview' && t.title === 'Scoped guest ledger');
      expect(matches).toHaveLength(1);
      const target = matches[0].id;
      const guard = mode === 'clearRollback' ? 'syncRollback' : mode;
      const succeeds = mode === 'exact' || empty;
      if (stop || (!succeeds && mode !== 'overflow')) {
        await guest('intercept(...' + JSON.stringify([guard, stop]) + ')');
      }
      const expected = empty || mode === 'clearRollback' ? '' : ' A\n🙂\nB ';
      // A CRLF comparison error must not masquerade as detection of a post-input mutation.
      const mutated = guard === 'rollback' || guard === 'syncRollback' || guard === 'remove';
      const value = mutated || empty ? expected : ' A\r\n🙂\rB ' + (mode === 'overflow' ? 'C' : '');
      const script = { schema: 'electron-auto-test/step/v2', app: { name: 'Scoped ledger' }, steps: [
        { id: 'write', type: 'fill', source: 'agent', target, locator: { css: '#note', name: '备注' }, params: { value } },
        { id: 'submit', type: 'click', source: 'agent', target, locator: { role: 'button', name: '确认' } },
      ] };
      const run = () => call<{ ok: boolean; error?: string; progress: object }>(
        'actions.execute_steps', { script, includeProgress: true },
      );
      if (!succeeds) {
        const failure = await run();
        const after = await readGuest();
        expect(await readHost()).toEqual(host);
        expect(after).toEqual({
          values: mode === 'remove' ? [expected, '邻稿'] : initial.values,
          saved: mutated ? ['A17', expected] : initial.saved,
          events: mutated ? [['save', 'A17', expected]] : [],
          guards: mode === 'overflow' ? [] : mutated ? [guard] : stop ? [stop, mode, '原稿'] : [mode, '原稿'],
          attempts: mode === 'overflow' ? expect.any(Array) : ['note'],
        });
        if (mode === 'overflow') expect([[], ['note']]).toContainEqual(after.attempts);
        expect(failure).toMatchObject({ ok: false, failedStepId: 'write' });
        expect(failure.progress).toEqual({ write: 'fail' });
        if (mutated) expectUnconfirmed(failure.error);
        else {
          expect(failure.error ?? '').not.toMatch(fault);
          expect(failure.error).not.toMatch(dispatched);
          expect(failure.error).toMatch(mode === 'overflow' || mode === 'shrink' ? capacity : mode === 'cancel' ? cancelled : targetChanged);
        }
        if (mode !== 'cancel') return;
      }
      // Only the application cancels the first attempt. A new request must remain independent.
      const result = await run();
      expect.soft(await readHost()).toEqual(host);
      expect.soft(await readGuest()).toEqual({
        values: [expected, '邻稿'], attempts: mode === 'cancel' ? ['note', 'note'] : ['note'],
        guards: mode === 'cancel' ? ['cancel', '原稿'] : stop ? [stop, '原稿'] : [],
        saved: ['A17', expected], events: [['save', 'A17', expected], ['submit', 'A17', expected, expected]],
      });
      expect(result, result.error).toMatchObject({ ok: true, progress: { write: 'pass', submit: 'pass' } });
    }, 30_000);
  }
});
