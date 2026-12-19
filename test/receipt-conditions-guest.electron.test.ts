import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import type { RunResultWithProgress } from '../src/types/run';
import type { Assertion, Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const received = 'Parcel 75 accepted';
const region = { css: '#receipt' };
const condition = (locator?: Assertion['locator']): Assertion => ({ kind: 'textContains', value: received, locator });
const draft = `<div id="editor" contenteditable="true"><b id="draft">${received}</b></div>`;
const options = `<select><option selected>Pending</option><option>${received}</option></select>`;
const archived = `<div style="opacity:0"><span>${received}</span></div>`;
const buttons = ['submit', 'ship', 'hold', 'finish'].map(id => `<button id="${id}">${id}</button>`).join('');
const namedRegion = { role: 'status', name: 'Receipt', textExact: true };
const ambiguous = /歧义|不唯一|多(?:个|项|处|条)|[2两二]\s*(?:个|项|处|条)|ambiguous|multiple|not unique|more than one|2 matches/i;
const timeout = /超时|timed?\s*out/i;

describe.runIf(!!executablePath)('MCP checks the current receipt inside an independent Electron webview', () => {
  const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  let host: string;
  let target: string;

  function guest(code: string) {
    return session.page.evaluate(code => {
      const view = document.querySelector<HTMLElement & { executeJavaScript(code: string): Promise<unknown> }>('webview')!;
      return view.executeJavaScript(code);
    }, code);
  }

  beforeEach(async () => {
    const { page } = session;
    await page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    // The other surface can satisfy the same condition and has the same actionable buttons.
    await page.locator('main').evaluate((main, html) => {
      main.innerHTML = html;
      main.dataset.events = '';
      main.onpointerdown = main.onclick = event => { main.dataset.events += event.type; };
    }, buttons + `<div id="receipt">${received}</div>`);
    const targets = await session.call<{ id: string; type: string; title: string }[]>('app.list_targets');
    const hosts = targets.filter(t => t.type === 'page' && t.title === 'Scoped ledger');
    const matches = targets.filter(t => t.type === 'webview' && t.title === 'Scoped guest ledger');
    expect(hosts).toHaveLength(1);
    expect(matches).toHaveLength(1);
    host = hosts[0].id;
    target = matches[0].id;
    expect(target).not.toBe(host);
  }, 30_000);

  async function arrange(content: string, outside = '') {
    const html = buttons + `<section id="receipt" role="status" aria-label="Receipt" data-testid="parcel">
      <span id="current">Pending</span>${content}</section>` + outside;
    await guest(`(() => {
      const main = document.querySelector('main');
      main.innerHTML = ${JSON.stringify(html)};
      window.journal = [];
      main.onpointerdown = main.onclick = event => {
        window.journal.push([event.type, event.target.id, event.isTrusted]);
      };
    })()`);
  }

  function click(id: string): Step {
    return { id, target, type: 'click', source: 'agent', locator: { css: '#' + id } };
  }

  function branch(assertion: Assertion): Step {
    return { id: 'route', target, type: 'repeat', source: 'agent', control: { kind: 'if', condition: assertion },
      children: [click('ship'), click('hold')] };
  }

  function loop(): Step {
    return { id: 'queue', target, type: 'repeat', source: 'agent',
      control: { kind: 'while', condition: condition({ testId: 'parcel' }), loopCount: 3 },
      children: [click('ship')] };
  }

  async function run(first: Step, ...expected: string[]) {
    const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'Parcel ledger' },
      steps: [first, click('finish')] };
    const result = await session.call<RunResultWithProgress>('actions.execute_steps', { script, includeProgress: true });
    expect.soft(await guest('window.journal'), JSON.stringify(result)).toEqual(expected.flatMap(id => [
      ['pointerdown', id, true], ['click', id, true],
    ]));
    expect(await session.page.locator('main').getAttribute('data-events')).toBe('');
    return result;
  }

  // The two surfaces have opposite answers. The guest's actual notice has no semantic role
  // and is outside the usual status area, beyond the page.read_text response limit.
  async function arrangeNotice(inGuest: boolean) {
    const hostText = inGuest ? 'Rejected' : received;
    await session.page.locator('#receipt').evaluate((el, text) => { el.textContent = text; }, hostText);
    const notice = inGuest ? 'Parcel <b>75</b> accepted' : 'Rejected';
    const decoys = draft + options + archived + `<input value="private draft ${received}">`;
    await arrange(inGuest ? '' : decoys, `<p>${'x'.repeat(4100)}</p><p id="notice">${notice}</p>`);
    expect(await session.page.locator('#receipt').innerText()).toBe(hostText);
    expect(await guest("document.querySelector('#notice').innerText")).toBe(inGuest ? received : 'Rejected');
  }

  it('takes the positive whole-page branch on a visible notice found only in the guest', async () => {
    await arrangeNotice(true);
    const result = await run(branch(condition()), 'ship', 'finish');
    expect(result.ok, result.error).toBe(true);
    expect(result.progress).toEqual({ route: 'pass', ship: 'pass', finish: 'pass' });
  }, 30_000);

  it.each([false, true])('legacy wait.params.key gates the next guest action, guest accepted = %s', async accepted => {
    await arrangeNotice(accepted);
    const wait: Step = { id: 'notice', target, type: 'wait', source: 'agent',
      params: { key: received, durationMs: 350 } };
    const result = await run(wait, ...(accepted ? ['finish'] : []));
    if (accepted) {
      expect(result.ok, result.error).toBe(true);
      expect(result.progress).toEqual({ notice: 'pass', finish: 'pass' });
    } else {
      expect(result).toMatchObject({ ok: false, failedStepId: 'notice', error: expect.stringMatching(timeout) });
      expect(result.error).not.toContain('private draft');
      expect(result.progress).toEqual({ notice: 'fail' });
    }
  }, 30_000);

  it.each([false, true])('page.wait reads only the requested surface, guest accepted = %s', async accepted => {
    await arrangeNotice(accepted);
    for (const [targetId, shouldMatch] of [[target, accepted], [host, !accepted]] as const) {
      const args = { targetId, text: received, durationMs: 0 };
      const reply = await session.client.callTool({ name: 'page.wait', arguments: args });
      expect(await guest('window.journal')).toEqual([]);
      expect(await session.page.locator('main').getAttribute('data-events')).toBe('');
      if (shouldMatch) {
        const text = replyText(reply);
        expect(reply.isError, text).not.toBe(true);
        expect(JSON.parse(text)).toMatchObject({ ok: true });
      } else {
        expect(expectReadFailure(reply, ['private draft'])).toMatch(timeout);
      }
    }
  }, 30_000);

  it.each([
    { title: 'page with an editable draft', content: draft },
    { title: 'page with an unselected option', content: options },
    { title: 'page with an invisible old record', content: archived },
    { title: 'ancestor of a draft', content: draft, locator: region },
    { title: 'child of an editor', content: draft, locator: { css: '#draft' } },
    { title: 'ancestor of a select', content: options, locator: region },
    { title: 'ancestor of an invisible record', content: archived, locator: region },
    { title: 'missing region', content: received, locator: { css: '#not-yet-created' } },
    { title: 'receipt in another region only', content: '', locator: region, outside: received },
    { title: 'named region with a hidden duplicate', content: '', locator: namedRegion,
      outside: `<div role="status" aria-label="Receipt" hidden>${received}</div>` },
  ])('holds the parcel for a $title', async ({ content, locator, outside }) => {
    await arrange(content, outside);
    const result = await run(branch(condition(locator)), 'hold', 'finish');
    expect(result.ok, result.error).toBe(true);
    expect(result.progress).toEqual({ route: 'pass', hold: 'pass', finish: 'pass' });
  }, 30_000);

  it.each([
    { title: 'ordinary visible receipt', content: 'Parcel <b>75</b> accepted', locator: region },
    { title: 'visible receipt after a long introduction', content: 'x'.repeat(4100) + received, locator: region },
    { title: 'unique named receipt with a hidden duplicate', content: received, locator: namedRegion,
      outside: '<div role="status" aria-label="Receipt" hidden>Rejected</div>' },
  ])('selects only the matching branch for a $title', async ({ content, locator, outside }) => {
    await arrange(content, outside);
    const result = await run(branch(condition(locator)), 'ship', 'finish');
    expect(result.ok, result.error).toBe(true);
    expect(result.progress).toEqual({ route: 'pass', ship: 'pass', finish: 'pass' });
  }, 30_000);

  it('keeps a legacy input check explicitly naming the single visible editor', async () => {
    await arrange(draft);
    const result = await run({ id: 'checkInput', type: 'assert', source: 'agent', target,
      expect: condition({ css: '#editor' }) }, 'finish');
    expect(result.ok, result.error).toBe(true);
    expect(result.progress).toEqual({ checkInput: 'pass', finish: 'pass' });
  }, 30_000);

  it.each([
    { title: 'two visible regions', locator: namedRegion, reason: ambiguous },
    { title: 'conflicting selectors', locator: { css: '#receipt', testId: 'other' },
      reason: /冲突|矛盾|不一致|不相符|conflict|mismatch|inconsistent/i },
  ])('blocks both writes and the next action on $title', async ({ locator, reason }) => {
    await arrange(received, '<div role="status" aria-label="Receipt" data-testid="other">Rejected</div>');
    const result = await run(branch(condition(locator)));
    expect(result).toMatchObject({ ok: false, failedStepId: 'route', error: expect.stringMatching(reason) });
    expect(result.progress).toEqual({ route: 'fail' });
  }, 30_000);

  it('skips the loop on the first decision when only a draft is present', async () => {
    await arrange(draft);
    const result = await run(loop(), 'finish');
    expect(result.ok, result.error).toBe(true);
    expect(result.progress).toEqual({ queue: 'pass', finish: 'pass' });
  }, 30_000);

  it('stops the loop after consuming the one visible receipt even if a draft, option and history remain', async () => {
    await arrange(draft + options + archived);
    await guest(`
      document.querySelector('#current').textContent = '${received}';
      document.querySelector('#ship').onclick = () => { document.querySelector('#current').textContent = 'Shipped'; };
      void 0;
    `);
    const result = await run(loop(), 'ship', 'finish');
    expect(await guest("document.querySelector('#current').innerText")).toEqual('Shipped');
    expect(result.ok, result.error).toBe(true);
    expect(result.progress).toEqual({ queue: 'pass', ship: 'pass', finish: 'pass' });
  }, 30_000);

  it('stops at the second loop decision when a second visible receipt appears', async () => {
    await arrange(received);
    await guest(`document.querySelector('#ship').onclick = () => {
      document.querySelector('#receipt').insertAdjacentHTML('afterend', '<div data-testid="parcel">Rejected</div>');
    }; void 0;`);
    const result = await run(loop(), 'ship');
    expect(await guest('document.querySelectorAll("[data-testid=parcel]").length')).toBe(2);
    expect(result).toMatchObject({ ok: false, failedStepId: 'queue', error: expect.stringMatching(ambiguous) });
    expect(result.progress).toEqual({ queue: 'fail', ship: 'pass' });
  }, 30_000);

  it.each([false, true])('checks the receipt after one submission, real acceptance = %s', async accepted => {
    await arrange(draft + options + archived);
    const status = accepted ? received : 'Rejected';
    await guest(`document.querySelector('#submit').onclick = () => {
      document.querySelector('#current').textContent = '${status}';
    }; void 0;`);
    expect(await guest("document.querySelector('#current').innerText")).toBe('Pending');
    const step = { ...click('submit'), expect: condition(region) };
    const result = await run(step, 'submit', ...(accepted ? ['finish'] : []));
    expect(await guest("document.querySelector('#current').innerText")).toBe(status);
    if (accepted) {
      expect(result.ok, result.error).toBe(true);
      expect(result.progress).toEqual({ submit: 'pass', finish: 'pass' });
    } else {
      expect(result).toMatchObject({ ok: false, failedStepId: 'submit',
        error: expect.stringMatching(/断言|后置|assertion|postcondition/i) });
      expect(result.progress).toEqual({ submit: 'fail' });
    }
  }, 30_000);
});
