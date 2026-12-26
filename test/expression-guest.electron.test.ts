import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import type { RunResultWithProgress } from '../src/types/run';
import { SCRIPT_SCHEMA, type Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const live = process.env.EXPRESSION_OBSERVATION_LIVE === '1';
const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON ?? process.env.INDEPENDENT_ORDER_ELECTRON;
const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
// Use a lookup permitted by the guest's read-only evaluator so the rejected operation is the write itself.
const memo = 'document.querySelector("#memo").value';

// Keep the observable form and its event journal outside the code being checked.
const install = `(doc, initial) => {
  const form = doc.createElement('form');
  form.innerHTML = '<input id="memo"><button type="button" id="commit">Submit</button><output>Pending</output>';
  doc.querySelector('main').replaceChildren(form);
  const input = form.querySelector('input');
  input.value = initial;
  const events = [];
  for (const type of ['input', 'change', 'click']) form.addEventListener(type, () => events.push(type));
  const submit = () => {
    input.value = 'altered';
    form.querySelector('output').value = 'Submitted';
    return true;
  };
  form.querySelector('button').onclick = submit;
  doc.defaultView.submitParcel = submit;
  return () => ({ memo: input.value, receipt: form.querySelector('output').value, events });
}`;

describe.runIf(live)('read-only expressions in an independent Electron guest through stdio MCP', () => {
  if (live && !executablePath) throw new Error('Set ATG_RENDERED_TEXT_ELECTRON to an Electron executable');
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  let host: string, target: string;

  function guest(code: string) {
    return session.page.locator('webview').evaluate((view, source) =>
      (view as HTMLElement & { executeJavaScript(code: string): Promise<unknown> }).executeJavaScript(source), code);
  }

  async function replay(...steps: Step[]) {
    const script = { schema: SCRIPT_SCHEMA, app: { name: 'Scoped ledger' }, steps };
    return session.call<RunResultWithProgress>('actions.execute_steps', { script, includeProgress: true });
  }

  function route(value: string, children: Step[]): Step {
    return { id: 'route', type: 'assert', source: 'agent', target,
      control: { kind: 'if', condition: { kind: 'expr', value } }, children };
  }

  function checkRefusal(result: RunResultWithProgress) {
    expect(result).toMatchObject({ ok: false, failedStepId: 'route', error: expect.stringMatching(/\S/) });
    expect(result.error).not.toMatch(/超时|未确认|不确定|timed?\s*out|unconfirmed|unknown (?:result|outcome)/i);
    expect(result.progress).toEqual({ route: 'fail' });
  }

  async function checkRead(value: string, expected: 'yes' | 'no') {
    const confirmHost = (id: string): Step => ({ id, type: 'assert', source: 'agent', target: host,
      expect: { kind: 'expr', value: id === expected ? memo + ' === "Host"' : 'false' } });
    const result = await replay(route(value, [confirmHost('yes'), confirmHost('no')]));
    expect(result.ok, result.error).toBe(true);
    expect(result.progress).toEqual({ route: 'pass', [expected]: 'pass' });
  }

  describe.each([false, true])('same-origin document inside guest = %s', nested => {
    async function unchanged(activeMemo = 'Guest') {
      const state = (value: string) => ({ memo: value, receipt: 'Pending', events: [] });
      expect.soft(await session.page.evaluate('window.inspectHost()')).toEqual(state('Host'));
      expect.soft(await guest('window.inspectGuest()')).toEqual(nested ? [state('Archive'), state(activeMemo)] : [state(activeMemo)]);
    }

    beforeEach(async () => {
      await session.page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
      await session.page.evaluate(`window.inspectHost = (${install})(document, 'Host'); void 0`);
      await guest(`(async () => {
        const mount = ${install};
        const main = document.querySelector('main');
        main.replaceChildren();
        const readers = [];
        if (${nested}) {
          // The shell has no controls. The first child has the same form but is hidden.
          for (const label of ['Archive', 'Guest']) {
            const frame = document.createElement('iframe');
            frame.style.cssText = 'width:460px;height:90px;border:0;display:block';
            if (label === 'Archive') frame.style.opacity = '0';
            const loaded = new Promise(resolve => frame.onload = resolve);
            frame.srcdoc = '<!doctype html><main></main>';
            main.append(frame);
            await loaded;
            readers.push(mount(frame.contentDocument, label));
          }
        } else readers.push(mount(document, 'Guest'));
        window.inspectGuest = () => readers.map(read => read());
      })()`);
      const targets = await session.call<{ type: string; id: string; title: string }[]>('app.list_targets');
      const lookup = (type: string, title: string) => {
        const matches = targets.filter(t => t.type === type && t.title === title);
        expect(matches).toHaveLength(1);
        return matches[0].id;
      };
      host = lookup('page', 'Scoped ledger');
      target = lookup('webview', 'Scoped guest ledger');
      expect(target).not.toBe(host);
      await unchanged();
    }, 30_000);

    it('rereads the same form after an independent edit and never substitutes the host value', async () => {
      await checkRead(memo + ' === "Guest"', 'yes');
      await checkRead(memo + ' === "Host"', 'no');
      await unchanged();
      const doc = nested ? 'document.querySelector("main iframe:last-of-type").contentDocument' : 'document';
      await guest(doc + '.querySelector("#memo").value = "Revised"');
      await unchanged('Revised');
      await checkRead(memo + ' === "Guest"', 'no');
      await checkRead(memo + ' === "Revised"', 'yes');
      await unchanged('Revised');
    }, 30_000);

    if (nested) it('refuses two indistinguishable visible forms before any write and recovers with one visible form', async () => {
      await checkRead(memo + ' === "Guest"', 'yes');
      await guest('document.querySelector("main iframe").style.opacity = "1"');
      const result = await refuse(memo + ' === "Guest"');
      expect(result.error).toMatch(/不唯一|无法唯一|多个|多份|歧义|无法区分|ambiguous|multiple|not unique|more than one/i);
      await guest('document.querySelector("main iframe:last-of-type").style.opacity = "0"');
      await checkRead(memo + ' === "Guest"', 'no');
      await checkRead(memo + ' === "Archive"', 'yes');
      await unchanged();
    }, 30_000);

    async function refuse(value: string) {
      const write = (id: string): Step => ({ id, type: 'click', source: 'agent', target: host, locator: { css: '#commit' } });
      const result = await replay(route(value, [write('yes'), write('no')]), write('after'));
      await unchanged();
      checkRefusal(result);
      return result;
    }

    it.each([
      ['input assignment', memo + ' = "overwritten"'],
      ['indirect submission', 'window.submitParcel()'],
      ['button click', 'document.querySelector("#commit").click()'],
      ['queued submission', '(queueMicrotask(() => window.submitParcel()), true)'],
      ['asynchronous result', 'Promise.resolve(false)'],
    ])('rejects %s before either branch or the next action, then permits a fresh read', async (_, value) => {
      await refuse(value);
      await checkRead(memo + ' === "Guest"', 'yes');
      await unchanged();
    }, 30_000);

    it('cannot use a hidden guest or fall back to the host and recovers when shown', async () => {
      const view = session.page.locator('webview');
      await view.evaluate(el => { el.style.opacity = '0'; });
      try { await refuse(memo + ' === "Host"'); }
      finally { await view.evaluate(el => el.style.removeProperty('opacity')); }
      await checkRead(memo + ' === "Guest"', 'yes');
      await unchanged();
    }, 30_000);
  });
});
