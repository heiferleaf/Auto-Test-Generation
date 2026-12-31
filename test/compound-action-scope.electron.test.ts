import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { RunResultWithProgress } from '../src/types/run';
import { SCRIPT_SCHEMA, type Locator, type Step, type StepTarget } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { expectReadFailure } from './helpers/read-text-failure';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const surfaces = ['host', 'frame', 'guest'] as const;
type Surface = typeof surfaces[number];
type Selector = 'css' | 'xpath';
type Action = 'click' | 'fill';
const blockedModes = ['opacity', 'scale', 'modal'] as const;
type Block = typeof blockedModes[number];
const conflict = /冲突|矛盾|不一致|不符|不匹配|不再匹配|未匹配|无匹配|找不到|未找到|未定位|conflict|mismatch|not found|no match/i;
const changed = /改名|已变|改变|变化|变更|切换|失效|归属|焦点|冲突|不一致|不符|不匹配|不再匹配|changed|focus|conflict|mismatch/i;
const inaccessible = /隐藏|不可见|不可访问|不可操作|未找到|找不到|未匹配|无匹配|无法定位|aria-hidden|hidden|inaccessible|not visible|not found|no match/i;
const obstruction = (mode: Block) => mode === 'modal' ? /模态|弹窗|对话框|遮挡|modal|dialog/i
  : /不可见|未显示|隐藏|透明|缩放|不可访问|not visible|invisible|hidden|inaccessible/i;
const drafts = ['outside', 'draft A', 'draft B', 'draft C'];
const empty = { events: [], notes: drafts, files: [], backups: [], receipt: 'Pending' };
const line = 'Parcel F913';

// X matches the ID and name outside the selector. Inside, A has only the ID and C only the name.
function setup(surface: Surface) {
  const rows = ['X', 'A', 'B', 'C'];
  const controls = (kind: 'memo' | 'approve') => rows.map((row, index) => {
    const id = kind + row;
    const name = (kind === 'memo' ? 'Memo B' : 'Approve B') + (row === 'A' ? ' archived' : '');
    const attrs = `id="${id}" aria-label="${name}" data-testid="${row === 'C' ? 'archive' : kind}"`;
    return kind === 'memo' ? `<input ${attrs} value="${drafts[index]}" style="width:130px">` :
      `<button ${attrs} style="width:130px;height:30px">Parcel ${row}</button>`;
  });
  const [otherButton, ...buttons] = controls('approve');
  const [otherInput, ...notes] = controls('memo');
  const html = `<div>${surface === 'frame' ? line : surface}</div>
    ${otherButton}<span class="active">${buttons.join('')}</span><br>
    ${otherInput}<span class="active">${notes.join('')}</span>
    <input type="file" id="backup" hidden><input type="file" id="proof" hidden><output>Pending</output>
    <section id="routes"><button id="accept">Accept</button><button id="hold">Hold</button></section>
    <i id="stamp" style="position:fixed;top:4px;left:4px;width:12px;height:12px;background:${surface === 'guest' ? '#2299cc' : '#aa1144'}"></i>`;
  return `(() => {
    const main = document.createElement('main');
    document.querySelector('main').replaceWith(main);
    main.innerHTML = ${JSON.stringify(html)};
    const events = [], output = main.querySelector('output'), proof = main.querySelector('#proof');
    main.visits = [];
    for (const type of ['pointerenter', 'pointerover', 'pointermove', 'mouseenter', 'mouseover', 'mousemove']) {
      main.addEventListener(type, e => {
        if (e.target.matches('button,input,a,label,[contenteditable]')) main.visits.push([e.target.id, type, e.isTrusted]);
      }, true);
    }
    for (const type of ['pointerdown', 'click', 'focus', 'beforeinput', 'input', 'change']) {
      main.addEventListener(type, e => {
        const el = e.target;
        if (type === 'click') {
          if (el.matches('input[type=file]')) e.preventDefault(); // Never open a native chooser.
          output.value = 'Posted ' + el.id;
        }
        if (type === 'pointerdown' || type === 'click') events.push([el.id, type, e.isTrusted]);
        else if (el.matches('input[type=file]')) events.push([el.id, type, ...Array.from(el.files, file => file.name)]);
        else if (el.matches('input,[contenteditable]')) events.push([el.id, type, el.value ?? el.innerText]);
      }, true);
    }
    proof.onchange = async () => {
      const file = proof.files[0];
      if (file) output.value = file.name + ' loaded (' + (await file.text()).length + ')';
    };
    const filesAt = input => Promise.all(Array.from(input.files, async f => [f.name, await f.text()]));
    window.inspectForm = async () => ({
      events, receipt: output.value,
      notes: [...main.querySelectorAll('input:not([type=file]),[contenteditable]')].map(n => n.value ?? n.innerText),
      files: await filesAt(proof), backups: await filesAt(main.querySelector('#backup')),
    });
  })()`;
}

function locate(kind: Selector, action: Action, conflictRow?: 'A' | 'C'): Locator {
  const [tag, testId, name] = action === 'click' ? ['button', 'approve', 'Approve B'] : ['input', 'memo', 'Memo B'];
  const css = conflictRow ? '#' + testId + conflictRow : '.active > ' + tag;
  const xpath = conflictRow ? `//*[@id='${testId + conflictRow}']` : `//span[@class='active']/${tag}`;
  return { [kind]: kind === 'css' ? css : xpath, testId, name, textExact: true };
}

describe.runIf(!!executablePath)('compound action locators and guest host boundaries through stdio MCP', () => {
  const folder = new URL('./fixtures/scoped-click/', import.meta.url);
  const fixture = fileURLToPath(new URL('main.cjs', folder));
  const session = useOrderSession({ executablePath: executablePath!, fixture, fileRoot: fileURLToPath(folder) });
  const { call, client } = session;
  let host: string, guest: string;
  const target = (surface: Surface): StepTarget => surface === 'frame' ? { frameText: line } : surface === 'host' ? host : guest;

  function inspect(surface: Surface, code: string) {
    if (surface === 'host') return session.page.evaluate(code);
    if (surface === 'frame') return session.page.frame({ name: 'parcel' })!.evaluate(code);
    return session.page.locator('webview').evaluate((el, code) =>
      (el as HTMLElement & { executeJavaScript(code: string): Promise<unknown> }).executeJavaScript(code), code);
  }

  async function mountSurfaces() {
    const { page } = session;
    await page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    await page.evaluate(async () => {
      const embed = document.createElement('iframe');
      embed.name = 'parcel';
      embed.style.cssText = 'display:block;width:740px;height:160px;border:0';
      const ready = new Promise<void>(resolve => embed.addEventListener('load', () => resolve(), { once: true }));
      embed.srcdoc = '<!doctype html><title>Parcel desk</title><main></main>';
      document.querySelector('webview')!.before(embed);
      await ready;
      if (!embed.contentDocument?.querySelector('main')) throw new Error('Missing same-origin parcel desk');
    });
    await page.frameLocator('iframe[name="parcel"]').locator('main').waitFor({ state: 'attached' });
    const targets = await call<Array<{ id: string; type: string; title: string }>>('app.list_targets');
    const id = (type: string, title: string) => {
      const found = targets.filter(t => t.type === type && t.title === title);
      expect(found).toHaveLength(1);
      return found[0].id;
    };
    host = id('page', 'Scoped ledger');
    guest = id('webview', 'Scoped guest ledger');
    expect(host).not.toBe(guest);
  }

  // useOrderSession establishes the browser and MCP connection in its own beforeAll.
  // A peer beforeAll can race that setup. Share the first completed mount across cases instead.
  let mounted: Promise<void> | undefined;
  beforeEach(async () => {
    await (mounted ??= mountSurfaces());
    await session.page.mouse.move(825, 680);
    await session.page.locator('webview').evaluate(view =>
      (view as HTMLElement & { sendInputEvent(event: object): Promise<void> })
        .sendInputEvent({ type: 'mouseMove', x: 700, y: 240 }));
    await Promise.all(surfaces.map(surface => inspect(surface, setup(surface))));
  }, 30_000);

  async function verify(changedSurface?: Surface, patch: Record<string, unknown> = {}) {
    for (const surface of surfaces) {
      const state = await inspect(surface, 'window.inspectForm()') as { events: Array<[string, string, unknown]> };
      if (surface === changedSurface && patch.notes && patch.receipt) {
        // Native and rich editors can differ in focus and commit timing, but one edit must not commit twice.
        const optional = ['focus', 'beforeinput', 'change'];
        for (const phase of optional) {
          const matches = state.events.filter(([id, type]) => id === 'memoB' && type === phase);
          expect.soft(matches.length, surface + ' memoB ' + phase).toBeLessThanOrEqual(1);
          if (phase === 'change' && matches.length) expect.soft(matches[0][2]).toBe('revised');
        }
        state.events = state.events.filter(([id, type]) => id !== 'memoB' || !optional.includes(type));
      }
      expect.soft(state, surface).toEqual(surface === changedSurface ? { ...empty, ...patch } : empty);
    }
  }

  async function resetVisits() {
    // Ignore pointer entry caused by mounting or rearranging the fixture before this replay.
    await Promise.all(surfaces.map(surface => inspect(surface, "document.querySelector('main').visits.length = 0")));
  }

  async function verifyVisits(visited?: Surface, button: string | null = 'approveB', editor?: string) {
    for (const surface of surfaces) {
      const visits = await inspect(surface, "document.querySelector('main').visits") as [string, string, boolean][];
      if (surface === visited) {
        if (button) expect.soft(visits).toContainEqual([button, 'pointerenter', true]);
        // A fill may focus the editor with or without moving the pointer onto it.
        expect.soft([...new Set(visits.map(([id]) => id).filter(id => id !== editor))]).toEqual(button ? [button] : []);
      } else expect.soft(visits, surface).toEqual([]);
    }
  }

  async function replay(...steps: Step[]) {
    const script = { schema: SCRIPT_SCHEMA, app: { name: 'Scoped ledger' }, steps };
    return call<RunResultWithProgress>('actions.execute_steps', { script, includeProgress: true });
  }

  const hostClick = (id: string): Step => ({ id, type: 'click', source: 'agent', target: host, locator: { css: '#' + id } });

  async function refuse(step: Step, reason: RegExp, nextTarget = host) {
    const result = await replay(step, { ...hostClick('hold'), id: 'continue', target: nextTarget });
    expect.soft(result, result.error).toMatchObject({ ok: false, failedStepId: step.id, error: expect.stringMatching(reason) });
    expect.soft(result.progress).toEqual({ [step.id]: 'fail' });
    if (result.error) expectReadFailure({ isError: !result.ok, content: [{ type: 'text', text: result.error }] });
  }

  async function verifyPress(surface: Surface, button: string) {
    await verify(surface, {
      receipt: 'Posted ' + button,
      events: [[button, 'pointerdown', true], [button, 'click', true]],
    });
  }

  for (const surface of surfaces) {
    const actionAt = (type: Action | 'hover', locator: Locator): Step => ({
      id: type, type, target: target(surface), source: 'agent', locator,
      ...(type === 'fill' && { params: { value: 'revised' } }),
    });

    async function editAndSubmit(edit: Step, submit: Step, notes = ['outside', 'draft A', 'revised', 'draft C']) {
      await resetVisits();
      const result = await replay(edit, submit);
      await verifyVisits(surface, 'approveB', 'memoB');
      await verify(surface, {
        notes, receipt: 'Posted approveB',
        events: [['memoB', 'input', 'revised'], ['approveB', 'pointerdown', true], ['approveB', 'click', true]],
      });
      expect(result, result.error).toMatchObject({ ok: true, progress: { fill: 'pass', click: 'pass' } });
    }

    describe.each([
      { clue: 'test ID', locator: { testId: 'parcel-action' } },
      { clue: 'role and partial name', locator: { role: 'button', name: 'box 17', textExact: false } },
      { clue: 'role only', locator: { role: 'button' } },
      { clue: 'partial name only', locator: { name: 'box 17', textExact: false } },
    ])(surface + ' by stable $clue', ({ locator }) => {
      it.each(['aria-label only', 'label and text', 'unchanged'])('checks the operation before pressing (%s)', async mode => {
        const rename = mode !== 'unchanged', changeText = mode === 'label and text';
        const roleOnly = 'role' in locator && !('name' in locator);
        const singleClue = roleOnly || !('role' in locator) && !('testId' in locator);
        await inspect(surface, `(() => {
          const button = document.querySelector('#approveB');
          if (${roleOnly}) document.querySelectorAll('button:not(#approveB)').forEach(other => other.remove());
          if (${singleClue}) button.removeAttribute('data-testid');
          else button.dataset.testid = 'parcel-action';
          button.ariaLabel = 'Preview box 17';
          button.textContent = ${singleClue} ? 'Parcel B' : button.ariaLabel;
          if (${rename}) button.addEventListener('pointerenter', event => {
            if (!event.isTrusted) return;
            button.ariaLabel = 'Delete box 17';
            if (${changeText}) button.textContent = button.ariaLabel;
          }, { once: true });
          window.operation = () => [button === document.querySelector('#approveB'),
            button.getAttribute('data-testid'), button.ariaLabel, button.innerText];
        })()`);
        const step = actionAt('click', locator);
        if (rename) {
          // The host role-only case has just one button. Keep a real follow-up available in the guest.
          await refuse(step, changed, roleOnly && surface === 'host' ? guest : host);
          await verify();
        } else {
          const result = await replay(step);
          await verifyPress(surface, 'approveB');
          expect(result, result.error).toMatchObject({ ok: true, progress: { click: 'pass' } });
        }
        await verifyVisits(surface);
        const label = rename ? 'Delete box 17' : 'Preview box 17';
        expect(await inspect(surface, 'window.operation()')).toEqual([
          true, singleClue ? null : 'parcel-action', label, changeText ? label : singleClue ? 'Parcel B' : 'Preview box 17',
        ]);
      }, 30_000);
    });

    describe(surface + ' original action identity', () => {
      it.each([
        { clue: 'name', decoy: 'link', present: false },
        { clue: 'name', decoy: 'link', present: true },
        { clue: 'text', decoy: 'link', present: false },
        { clue: 'text', decoy: 'aria-label', present: false },
        { clue: 'text', decoy: 'both', present: true },
      ])('requires button and $clue despite $decoy (complete match = $present)', async ({ clue, decoy, present }) => {
        const caption = 'Inspect shipment';
        await inspect(surface, `(() => {
          const a = document.querySelector('#approveA'), b = document.querySelector('#approveB');
          if ('${decoy}' !== 'aria-label') {
            a.insertAdjacentHTML('beforebegin', '<a id="history" href="#history">${caption}</a>');
            document.querySelector('#history').onclick = e => e.preventDefault();
          }
          if ('${decoy}' !== 'link') a.ariaLabel = '${caption}';
          if (!${present}) b.remove();
          else if ('${clue}' === 'name') b.ariaLabel = '${caption}';
          else b.textContent = '${caption}';
        })()`);
        const step = actionAt('click', { role: 'button', [clue]: caption, textExact: true });
        await resetVisits();
        if (present) {
          const result = await replay(step);
          await verifyVisits(surface);
          await verifyPress(surface, 'approveB');
          expect(result, result.error).toMatchObject({ ok: true, progress: { click: 'pass' } });
        } else {
          await refuse(step, conflict);
          await verifyVisits();
          await verify();
        }
      }, 30_000);

      it.each([true, false, 'same ID clone'] as const)('binds the original checkbox through a label (redirect on hover = %s)', async mode => {
        const redirect = mode === true, replace = mode === 'same ID clone';
        await inspect(surface, `(() => {
          const main = document.querySelector('main');
          main.insertAdjacentHTML('beforeend', '<label id="authorize" for="ship">Confirm shipment</label>' +
            '<input type="checkbox" id="ship" value="ship"><input type="checkbox" id="cancel" value="cancel">');
          const label = main.querySelector('#authorize');
          const ship = label.control, clone = ship.cloneNode(true), received = [];
          // The main listener cannot see an event dispatched to a detached control.
          if (${replace}) for (const node of [ship, clone]) {
            for (const type of ['pointerdown', 'click', 'focus', 'input', 'change']) {
              node.addEventListener(type, () => received.push([node === ship ? 'original' : 'clone', type]));
            }
          }
          label.addEventListener('pointerenter', event => {
            if (!event.isTrusted) return;
            if (${redirect}) label.htmlFor = 'cancel';
            if (${replace}) ship.replaceWith(clone);
          }, { once: true });
          window.shipBinding = () => [ship.isConnected, clone.isConnected, label.control === clone,
            ship.isEqualNode(clone), ship.checked, clone.checked, received];
          window.checks = () => [label.control.id, main.querySelector('#ship').checked, main.querySelector('#cancel').checked];
        })()`);
        expect(await inspect(surface, 'window.checks()')).toEqual(['ship', false, false]);
        const step = actionAt('click', { css: '#authorize', text: 'Confirm shipment', textExact: true });
        const notes = [...drafts, 'ship', 'cancel'];
        await resetVisits();
        if (redirect || replace) {
          await refuse(step, changed);
          await verify(surface, { notes });
          if (replace) expect(await inspect(surface, 'window.shipBinding()')).toEqual([false, true, true, true, false, false, []]);
        } else {
          const result = await replay(step);
          await verify(surface, { notes, receipt: 'Posted ship', events: [
            ['authorize', 'pointerdown', true], ['authorize', 'click', true], ['ship', 'focus', 'ship'],
            ['ship', 'click', true], ['ship', 'input', 'ship'], ['ship', 'change', 'ship'],
          ] });
          expect(result, result.error).toMatchObject({ ok: true, progress: { click: 'pass' } });
        }
        await verifyVisits(surface, 'authorize');
        expect(await inspect(surface, 'window.checks()')).toEqual([redirect ? 'cancel' : 'ship', !redirect && !replace, false]);
      }, 30_000);

      it.each([
        { phase: 'focus', attribute: 'form' }, { phase: 'focus', attribute: 'name' },
        { phase: 'beforeinput', attribute: 'form' }, { phase: 'beforeinput', attribute: 'name' },
        { phase: 'focus', attribute: 'same ID clone' }, { phase: 'beforeinput', attribute: 'same ID clone' },
        { phase: 'unchanged', attribute: 'neither' },
      ])('keeps the external field bound when $attribute changes at $phase', async ({ phase, attribute }) => {
        const replace = attribute === 'same ID clone';
        await inspect(surface, `(() => {
          const main = document.querySelector('main'), field = main.querySelector('#memoB');
          main.insertAdjacentHTML('beforeend', '<form id="shipment"></form><form id="invoice"></form>');
          field.setAttribute('form', 'shipment');
          field.name = 'instructions';
          field.dataset.testid = 'dispatch-note';
          const owner = field.form, clone = owner.cloneNode(true), received = [];
          if (${replace}) for (const node of [owner, clone]) {
            for (const type of ['input', 'change', 'reset', 'submit']) {
              node.addEventListener(type, () => received.push([node === owner ? 'original' : 'clone', type]));
            }
          }
          if ('${phase}' !== 'unchanged') field.addEventListener('${phase}', () => {
            if (${replace}) owner.replaceWith(clone);
            else if ('${attribute}' === 'form') field.setAttribute('form', 'invoice');
            else field.name = 'payment';
          }, { once: true });
          window.formBinding = () => [owner.isConnected, clone.isConnected, field.form === clone,
            owner.isEqualNode(clone), [...new FormData(owner)], [...new FormData(clone)], received];
          window.binding = () => [field === main.querySelector('#memoB'), field.closest('form') === null,
            field.ariaLabel, field.dataset.testid, ...[...main.querySelectorAll('form')].map(form => [...new FormData(form)])];
        })()`);
        const identity = [true, true, 'Memo B', 'dispatch-note'];
        const binding = () => inspect(surface, 'window.binding()');
        expect(await binding()).toEqual([...identity, [['instructions', 'draft B']], []]);
        const edit = actionAt('fill', { testId: 'dispatch-note', name: 'Memo B', textExact: true });
        if (phase === 'unchanged') {
          await editAndSubmit(edit, actionAt('click', { css: '#approveB' }));
          expect(await binding()).toEqual([...identity, [['instructions', 'revised']], []]);
        } else {
          await refuse(edit, changed);
          const events = [['memoB', 'focus', 'draft B']];
          if (phase === 'beforeinput') events.push(['memoB', 'beforeinput', 'draft B']);
          await verify(surface, { events });
          if (replace) {
            expect(await binding()).toEqual([...identity, [['instructions', 'draft B']], []]);
            expect(await inspect(surface, 'window.formBinding()')).toEqual([
              false, true, true, true, [], [['instructions', 'draft B']], [],
            ]);
          } else expect(await binding()).toEqual(attribute === 'form'
            ? [...identity, [], [['instructions', 'draft B']]]
            : [...identity, [['payment', 'draft B']], []]);
        }
      }, 30_000);

      describe.each(['css', 'xpath'] as const)('%s with exact name', kind => {
        it.each(['click', 'fill'] as const)('ignores a hidden first match for %s', async action => {
          const [tag, name] = action === 'click' ? ['button', 'Approve B'] : ['input', 'Memo B'];
          const matches = await inspect(surface, `(() => {
            const [a, b, c] = document.querySelectorAll('.active > ${tag}');
            a.ariaLabel = b.ariaLabel;
            a.hidden = true;
            c.ariaLabel = 'Archive';
            // Choosing the first visible control without checking its name would target C.
            b.before(c);
            return [...document.querySelectorAll('.active > ${tag}')].map(el => [el.ariaLabel, el.getClientRects().length > 0]);
          })()`);
          expect(matches).toEqual([[name, false], ['Archive', true], [name, true]]);
          const selector = kind === 'css' ? '.active > ' + tag : `//span[@class='active']/${tag}`;
          const step = actionAt(action, { [kind]: selector, name, textExact: true });
          if (action === 'fill') {
            await editAndSubmit(step, actionAt('click', { css: '#approveB' }), ['outside', 'draft A', 'draft C', 'revised']);
          } else {
            await resetVisits();
            const result = await replay(step);
            await verifyVisits(surface);
            await verifyPress(surface, 'approveB');
            expect(result, result.error).toMatchObject({ ok: true, progress: { click: 'pass' } });
          }
        }, 30_000);
      });
    });

    describe(surface + ' independent locator clues', () => {
      const ambiguous = /歧义|不唯一|重名|多个|多项|多处|ambiguous|multiple|not unique/i;

      for (const nameAndText of [true, false]) {
        it.each([true, false])((nameAndText ? 'name and text' : 'visible text alone') +
          ' chooses only a complete match (present = %s)', async present => {
          // X is first in the DOM. It matches just the text, or carries the requested text only as a label.
          await inspect(surface, `(() => {
            const x = document.querySelector('#approveX'), a = document.querySelector('#approveA');
            const b = document.querySelector('#approveB');
            x.ariaLabel = ${nameAndText} ? 'Archive' : 'Inspect parcel';
            x.textContent = ${nameAndText} ? 'Inspect parcel' : 'Remove';
            a.ariaLabel = 'Parcel details';
            a.textContent = 'Discard';
            b.ariaLabel = 'Parcel details';
            b.textContent = 'Inspect parcel';
            if (!${present}) b.remove();
          })()`);
          const step = actionAt('click', {
            ...(nameAndText && { name: 'Parcel details' }), text: 'Inspect parcel', textExact: true,
          });
          await resetVisits();
          if (!present) {
            await refuse(step, conflict);
            await verifyVisits();
            await verify();
          } else {
            const result = await replay(step);
            await verifyVisits(surface);
            await verifyPress(surface, 'approveB');
            expect(result, result.error).toMatchObject({ ok: true, progress: { click: 'pass' } });
          }
        }, 30_000);
      }

      it('rejects multiple visible buttons with the same exact name alone', async () => {
        const matches = await inspect(surface, `[...document.querySelectorAll('button[aria-label="Approve B"]')]
          .filter(el => el.getClientRects().length).map(el => el.id)`);
        expect(matches).toEqual(['approveX', 'approveB', 'approveC']);
        await resetVisits();
        await refuse(actionAt('click', { name: 'Approve B', textExact: true }), ambiguous);
        await verifyVisits();
        await verify();
      }, 30_000);

      it.each(['aria-label', 'data-action', 'unchanged'])('rechecks an exact CSS and text match on entry (%s)', async mode => {
        await inspect(surface, `(() => {
          const button = document.querySelector('#approveB');
          button.textContent = 'Continue';
          button.ariaLabel = 'Save parcel';
          button.dataset.action = 'save';
          button.addEventListener('pointerenter', event => {
            if (!event.isTrusted) return;
            if ('${mode}' === 'aria-label') button.ariaLabel = 'Delete parcel';
            if ('${mode}' === 'data-action') button.dataset.action = 'delete';
          }, { once: true });
          window.operation = () => [button === document.querySelector('#approveB'),
            button.innerText, button.ariaLabel, button.dataset.action];
        })()`);
        const step = actionAt('click', { css: '#approveB', text: 'Continue', textExact: true });
        await resetVisits();
        if (mode === 'unchanged') {
          const result = await replay(step);
          await verifyPress(surface, 'approveB');
          expect(result, result.error).toMatchObject({ ok: true, progress: { click: 'pass' } });
        } else {
          await refuse(step, changed);
          await verify();
        }
        await verifyVisits(surface);
        expect(await inspect(surface, 'window.operation()')).toEqual([
          true, 'Continue', mode === 'aria-label' ? 'Delete parcel' : 'Save parcel', mode === 'data-action' ? 'delete' : 'save',
        ]);
      }, 30_000);

      for (const partial of [false, true]) {
        it.each(['focus', 'beforeinput', 'unchanged'])((partial ? 'partial name and role' : 'role alone') +
          ' rechecks visible editors (%s)', async phase => {
          const matches = () => inspect(surface, `[...document.querySelectorAll('input[type=text],input:not([type])')]
            .filter(el => el.getClientRects().length && (!${partial} || el.ariaLabel.includes('Parcel note')))
            .map(el => [el.id, el.ariaLabel])`);
          await inspect(surface, `(() => {
            const field = document.querySelector('#memoB');
            field.ariaLabel = 'Parcel note 17';
            if (!${partial}) for (const el of document.querySelectorAll('input')) {
              if (el !== field) el.hidden = true;
            }
            if ('${phase}' !== 'unchanged') field.addEventListener('${phase}', event => {
              if (event.type === 'focus' && !event.isTrusted) return;
              const other = document.createElement('input');
              other.id = 'otherNote';
              other.ariaLabel = ${partial} ? 'Parcel note 21' : 'Service contact';
              other.style.width = '110px';
              other.value = 'separate draft';
              field.after(other);
            }, { once: true });
          })()`);
          expect(await matches()).toEqual([['memoB', 'Parcel note 17']]);
          const edit = actionAt('fill', { role: 'textbox', ...(partial && { name: 'Parcel note', textExact: false }) });
          if (phase === 'unchanged') {
            await editAndSubmit(edit, actionAt('click', { css: '#approveB' }));
          } else {
            await refuse(edit, ambiguous);
            expect.soft(await matches()).toEqual([['memoB', 'Parcel note 17'], ['otherNote', partial ? 'Parcel note 21' : 'Service contact']]);
            const events = [['memoB', 'focus', 'draft B']];
            if (phase === 'beforeinput') events.push(['memoB', 'beforeinput', 'draft B']);
            await verify(surface, { notes: ['outside', 'draft A', 'draft B', 'separate draft', 'draft C'], events });
          }
        }, 30_000);
      }

      it.each([true, false])('preserves a field with only a test ID and placeholder (reassign on focus = %s)', async reassign => {
        await inspect(surface, `(() => {
          const field = document.querySelector('#memoB');
          field.removeAttribute('aria-label');
          field.dataset.testid = 'parcel-field';
          field.placeholder = 'Delivery note';
          field.value = '';
          field.addEventListener('focus', event => {
            if (!event.isTrusted || !${reassign}) return;
            field.placeholder = 'Payment reference';
            field.value = 'Invoice 21';
          }, { once: true });
          window.fieldIdentity = () => [field === document.querySelector('#memoB'),
            field.dataset.testid, field.labels.length, field.getAttribute('name'), field.getAttribute('aria-label'),
            field.placeholder, field.value];
        })()`);
        const identity = [true, 'parcel-field', 0, null, null];
        expect(await inspect(surface, 'window.fieldIdentity()')).toEqual([...identity, 'Delivery note', '']);
        const edit = actionAt('fill', { testId: 'parcel-field' });
        if (reassign) {
          await refuse(edit, changed);
          await verify(surface, {
            notes: ['outside', 'draft A', 'Invoice 21', 'draft C'], events: [['memoB', 'focus', '']],
          });
          expect(await inspect(surface, 'window.fieldIdentity()')).toEqual([...identity, 'Payment reference', 'Invoice 21']);
        } else {
          await editAndSubmit(edit, actionAt('click', { css: '#approveB' }));
          expect(await inspect(surface, 'window.fieldIdentity()')).toEqual([...identity, 'Delivery note', 'revised']);
        }
      }, 30_000);
    });

    describe(surface + ' by role and name', () => {
      it.each(['draft A', 'draft B'])('requires the named editor to contain the specified visible text (%s)', async text => {
        // Use actual visible text in two editable hosts, never an input value as a stand-in for text.
        const editors = await inspect(surface, `(() => {
          for (const row of ['A', 'B']) {
            const input = document.getElementById('memo' + row);
            const editor = document.createElement('div');
            editor.id = input.id;
            editor.contentEditable = 'true';
            editor.setAttribute('role', 'textbox');
            editor.ariaLabel = 'Parcel note ' + row;
            editor.style.cssText = 'display:inline-block;width:130px';
            editor.textContent = input.value;
            input.replaceWith(editor);
          }
          return [...document.querySelectorAll('[contenteditable]')].filter(el => el.getClientRects().length)
            .map(el => [el.ariaLabel, el.innerText]);
        })()`);
        expect(editors).toEqual([['Parcel note A', 'draft A'], ['Parcel note B', 'draft B']]);
        const edit = actionAt('fill', { role: 'textbox', name: 'Parcel note B', text, textExact: true });
        if (text === 'draft A') {
          await refuse(edit, conflict);
          await verify();
        } else await editAndSubmit(edit, actionAt('click', { css: '#approveB' }));
      }, 30_000);

      it.each(['删除', '查看'])('requires the exact visible text as well (%s)', async text => {
        await inspect(surface, `(() => {
          const preview = document.querySelector('#approveB'), remove = document.querySelector('#approveA');
          preview.ariaLabel = '预览';
          preview.textContent = '查看';
          remove.ariaLabel = remove.textContent = '删除';
        })()`);
        const step = actionAt('click', { role: 'button', name: '预览', text, textExact: true });
        if (text === '删除') {
          await refuse(step, conflict);
          await verifyVisits();
          await verify();
        } else {
          const result = await replay(step);
          await verifyPress(surface, 'approveB');
          expect(result, result.error).toMatchObject({ ok: true, progress: { click: 'pass' } });
        }
      }, 30_000);

      it.each([true, false])('rechecks uniqueness before writing (append duplicate on focus = %s)', async duplicate => {
        await inspect(surface, `(() => {
          const field = document.querySelector('#memoB');
          field.ariaLabel = 'Parcel note';
          field.addEventListener('focus', event => {
            if (!event.isTrusted || !${duplicate}) return;
            const copy = field.cloneNode();
            copy.id = copy.dataset.testid = 'otherNote';
            copy.value = 'separate draft';
            field.after(copy);
          }, { once: true });
        })()`);
        const edit = actionAt('fill', { role: 'textbox', name: 'Parcel note' });
        if (duplicate) {
          await refuse(edit, /歧义|不唯一|重名|多个|多项|多处|ambiguous|multiple|not unique/i);
          expect.soft(await inspect(surface, `[...document.querySelectorAll('input[aria-label="Parcel note"]')]
            .filter(el => el.getClientRects().length).map(el => el.id)`)).toEqual(['memoB', 'otherNote']);
          await verify(surface, {
            notes: ['outside', 'draft A', 'draft B', 'separate draft', 'draft C'],
            events: [['memoB', 'focus', 'draft B']],
          });
        } else await editAndSubmit(edit, actionAt('click', { css: '#approveB' }));
      }, 30_000);
    });

    describe(surface + ' by test ID and exact name without a role', () => {
      const approve = { testId: 'approve', name: 'Approve B', textExact: true };
      const memo = { testId: 'memo', name: 'Memo B', textExact: true };
      beforeEach(async () => {
        // X and C match only the name, A matches only the ID, B matches both.
        await inspect(surface, `for (const kind of ['approve', 'memo']) {
          document.getElementById(kind + 'X').dataset.testid = 'outside';
        }`);
      });

      // The separate guest identity suite exercises guest clicks and edits.
      const actions = surface === 'guest' ? ['hover'] as const : ['hover', 'click', 'fill'] as const;
      for (const type of actions) {
        const locator = type === 'fill' ? memo : approve;
        it(type + ' rejects the only test ID if its name is stale', async () => {
          await inspect(surface, `(() => {
            document.getElementById('${locator.testId}A').dataset.testid = 'retired';
            document.getElementById('${locator.testId}B').ariaLabel += ' archived';
          })()`);
          await refuse(actionAt(type, locator), conflict);
          await verifyVisits();
          await verify();
        }, 30_000);

        if (type !== 'fill') {
          it(type + ' stops when pointer entry changes the operation', async () => {
            await inspect(surface, `(() => {
              const button = document.querySelector('#approveB');
              button.addEventListener('pointerenter', event => {
                if (event.isTrusted) button.ariaLabel = 'Delete B';
              }, { once: true });
            })()`);
            await refuse(actionAt(type, approve), changed);
            expect.soft(await inspect(surface, "document.querySelector('#approveB').ariaLabel")).toBe('Delete B');
            await verifyVisits(surface);
            await verify();
          }, 30_000);
        }
      }

      it('visits only B and leaves the other rows untouched', async () => {
        const result = await replay(actionAt('hover', approve));
        await verifyVisits(surface);
        await verify();
        expect(result, result.error).toMatchObject({ ok: true, progress: { hover: 'pass' } });
      }, 30_000);

      if (surface !== 'guest') {
        it('edits and submits only B', () => editAndSubmit(actionAt('fill', memo), actionAt('click', approve)), 30_000);

        it('keeps both drafts when focus moves the only complete match to A', async () => {
          await inspect(surface, `(() => {
            const b = document.querySelector('#memoB');
            b.addEventListener('focus', () => {
              b.ariaLabel = 'Private memo';
              document.querySelector('#memoA').ariaLabel = 'Memo B';
            }, { once: true });
          })()`);
          await refuse(actionAt('fill', memo), changed);
          expect.soft(await inspect(surface, "[...document.querySelectorAll('[data-testid=memo]')].map(n => n.ariaLabel)"))
            .toEqual(['Memo B', 'Private memo']);
          await verify(surface, { events: [['memoB', 'focus', 'draft B']] });
        }, 30_000);
      }
    });

    if (surface !== 'guest') {
      it(surface + ' never searches the rest of the page for a substring when CSS has no matches', async () => {
        const step = actionAt('click', { css: '.retired > button', text: 'arcel X', textExact: false });
        const matches = await inspect(surface, `(() => {
          const other = document.querySelector('#approveX');
          other.ariaLabel = other.innerText;
          return [document.querySelectorAll('.retired > button').length,
            [...document.querySelectorAll('button')].filter(b => b.innerText.includes('arcel X')).map(b => b.id)];
        })()`);
        expect(matches).toEqual([0, ['approveX']]);
        await refuse(step, conflict);
        await verifyVisits();
        await verify();
      }, 30_000);

      it(surface + ' checks painted ancestors on a CSS-only click and recovers after aria-hidden clears', async () => {
        const step = actionAt('click', { css: '#approveB' });
        const painted = await inspect(surface, `(() => {
          const b = document.querySelector('#approveB');
          b.parentElement.setAttribute('aria-hidden', 'true');
          const r = b.getBoundingClientRect();
          return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b;
        })()`);
        expect(painted).toBe(true);
        await refuse(step, inaccessible);
        await verifyVisits();
        await verify();
        await inspect(surface, "document.querySelector('#approveB').parentElement.removeAttribute('aria-hidden')");
        const result = await replay(step);
        await verifyPress(surface, 'approveB');
        expect(result, result.error).toMatchObject({ ok: true, progress: { click: 'pass' } });
      }, 30_000);

      it(surface + ' stops a CSS-only click after pointer entry changes the command on the same node', async () => {
        await inspect(surface, `(() => {
          const b = document.querySelector('#approveB');
          b.addEventListener('pointerenter', event => {
            if (event.isTrusted) b.ariaLabel = 'Delete B';
          }, { once: true });
        })()`);
        await refuse(actionAt('click', { css: '#approveB' }), changed);
        expect.soft(await inspect(surface, "document.querySelector('#approveB').ariaLabel")).toBe('Delete B');
        await verifyVisits(surface);
        await verify();
      }, 30_000);

      it(surface + ' preserves drafts when a delegated beforeinput handler reassigns B and stops propagation', async () => {
        await inspect(surface, `(() => {
          const b = document.querySelector('#memoB');
          const a = document.querySelector('#memoA');
          b.parentElement.addEventListener('beforeinput', event => {
            if (event.target !== b) return;
            b.ariaLabel = 'Private memo';
            a.ariaLabel = 'Memo B';
            event.stopPropagation(); // The application deliberately leaves the edit uncancelled.
          }, { once: true });
        })()`);
        await refuse(actionAt('fill', locate('css', 'fill')), changed);
        expect.soft(await inspect(surface, "[...document.querySelectorAll('.active > input')].map(n => n.ariaLabel)"))
          .toEqual(['Memo B', 'Private memo', 'Memo B']);
        await verify(surface, { events: [['memoB', 'focus', 'draft B'], ['memoB', 'beforeinput', 'draft B']] });
      }, 30_000);

      it.each(['wait', 'branch', 'agreement'])(surface + ' checks CSS, XPath and test ID together for visible (%s)', async mode => {
        // CSS covers A/B, XPath B/C and the test ID A/C. Dropping any one clue gives a unique false positive.
        const ids = await inspect(surface, `(() => {
          const buttons = [...document.querySelectorAll('.active > button')];
          for (const b of buttons) {
            if (b.id !== 'approveB' || ${mode === 'agreement'}) b.dataset.testid = 'release';
          }
          return buttons.filter(b => b.offsetWidth).map(b => [b.id, b.dataset.testid]);
        })()`);
        expect(ids).toEqual([['approveA', 'release'], ['approveB', mode === 'agreement' ? 'release' : 'approve'], ['approveC', 'release']]);
        const condition = { kind: 'visible' as const, locator: {
          css: '#approveA, #approveB', xpath: "//button[@id='approveB' or @id='approveC']", testId: 'release',
        } };
        const wait: Step = {
          id: 'wait', type: 'waitUntil', target: target(surface), source: 'agent', params: { assertion: condition, timeoutMs: 350 },
        };
        const branch: Step = {
          id: 'route', type: 'repeat', target: target(surface), source: 'agent',
          control: { kind: 'if', condition }, children: [hostClick('accept'), hostClick('hold')],
        };
        if (mode === 'agreement') {
          const result = await replay(wait, branch);
          await verifyPress('host', 'accept');
          expect(result.ok, result.error).toBe(true);
          expect(result.progress).toEqual({ wait: 'pass', route: 'pass', accept: 'pass' });
        } else {
          await refuse(mode === 'wait' ? wait : branch, /冲突|不一致|矛盾|不同对象|不匹配|conflict|mismatch/i);
          await verify();
        }
      }, 30_000);
    } else {
      it.each([true, false])('guest recovers from missing CSS only with a unique test ID (unique = %s)', async unique => {
        const step = actionAt('click', { css: '#retired', testId: 'approve' });
        const candidates = await inspect(surface, `(() => {
          document.querySelector('#approveX').dataset.testid = 'outside';
          if (${unique}) document.querySelector('#approveA').dataset.testid = 'archived';
          return [document.querySelectorAll('#retired').length,
            [...document.querySelectorAll('[data-testid=approve]')].filter(b => b.offsetWidth).map(b => b.id)];
        })()`);
        expect(candidates).toEqual([0, unique ? ['approveB'] : ['approveA', 'approveB']]);
        if (unique) {
          const result = await replay(step);
          await verifyPress(surface, 'approveB');
          expect(result, result.error).toMatchObject({ ok: true, progress: { click: 'pass' } });
        } else {
          await refuse(step, /歧义|不唯一|重名|多个|多项|多处|ambiguous|multiple|not unique/i);
          await verifyVisits();
          await verify();
        }
      }, 30_000);
    }

    it.each([false, true])(surface + ' rechecks recovered CSS after entry (another button takes the old ID = %s)', async conflictOnEntry => {
      const candidates = await inspect(surface, `(() => {
        const button = document.getElementById('approveB');
        button.id = 'new';
        button.dataset.testid = 'save';
        button.addEventListener('pointerenter', event => {
          if (event.isTrusted && ${conflictOnEntry}) document.getElementById('approveC').id = 'old';
        }, { once: true });
        return [document.querySelectorAll('#old').length,
          [...document.querySelectorAll('[data-testid=save]')].map(el => el.id)];
      })()`);
      expect(candidates).toEqual([0, ['new']]);
      await resetVisits();
      const step = actionAt('click', { css: '#old', testId: 'save' });
      if (conflictOnEntry) {
        await refuse(step, /冲突|不一致|矛盾|不同对象|不匹配|已变|改变|变化|变更|changed|conflict|mismatch/i);
        await verify();
      } else {
        const result = await replay(step);
        await verifyPress(surface, 'new');
        expect.soft(result, result.error).toMatchObject({ ok: true, progress: { click: 'pass' } });
      }
      await verifyVisits(surface, 'new');
      expect(await inspect(surface, "document.querySelector('#old')?.innerText ?? null"))
        .toBe(conflictOnEntry ? 'Parcel C' : null);
    }, 30_000);

    it(surface + ' stops a broad CSS click when the unique operation changes despite a stable substring', async () => {
      await inspect(surface, `(() => {
        const first = document.querySelector('.active > button');
        first.addEventListener('pointerenter', event => {
          if (event.isTrusted) first.ariaLabel = first.textContent = 'Delete Parcel A';
        }, { once: true });
      })()`);
      await refuse(actionAt('click', { css: '.active > button', text: 'arcel A', textExact: false }), changed);
      expect.soft(await inspect(surface, "document.querySelector('#approveA').innerText")).toBe('Delete Parcel A');
      await verifyVisits(surface, 'approveA');
      await verify();
    }, 30_000);

    it.each([
      { partial: false, copy: 'visible' },
      { partial: true, copy: 'visible' },
      { partial: false, copy: 'hidden' },
      { partial: true, copy: 'outside' },
    ])(surface + ' rechecks a broad CSS click when entry adds a $copy copy (partial text = $partial)', async ({ partial, copy }) => {
      const locator = partial ? { css: '.active > button', text: 'rcel B', textExact: false } : { css: '.active > button.ready' };
      await inspect(surface, `(() => {
        const button = document.getElementById('approveB');
        button.className = 'ready';
        button.addEventListener('pointerenter', event => {
          if (!event.isTrusted) return;
          const copy = button.cloneNode(true);
          copy.id = 'approveD';
          copy.textContent = 'Parcel B archived';
          copy.hidden = ${copy === 'hidden'};
          const parent = ${copy === 'outside'} ? document.getElementById('routes') : button.parentNode;
          parent.append(copy);
        }, { once: true });
      })()`);
      await resetVisits();
      const step = actionAt('click', locator);
      if (copy === 'visible') {
        await refuse(step, /歧义|不唯一|多个|多项|多处|ambiguous|multiple|not unique/i);
        await verify();
      } else {
        const result = await replay(step);
        await verifyPress(surface, 'approveB');
        expect.soft(result, result.error).toMatchObject({ ok: true, progress: { click: 'pass' } });
      }
      expect.soft(await inspect(surface, `(() => {
        const added = document.getElementById('approveD');
        return added && [added.textContent, added.matches('.active > button'), added.getClientRects().length > 0];
      })()`)).toEqual(['Parcel B archived', copy !== 'outside', copy !== 'hidden']);
      await verifyVisits(surface);
    }, 30_000);

    describe(surface + ' with a single CSS match', () => {
      it.each([
        { clue: 'testId', detail: { testId: 'approve' }, consistent: true },
        { clue: 'testId', detail: { testId: 'archive' }, consistent: false },
        { clue: 'name', detail: { name: 'Approve B', textExact: true }, consistent: true },
        { clue: 'name', detail: { name: 'Approve B archived', textExact: true }, consistent: false },
      ])('hover with $clue, consistent = $consistent', async ({ detail, consistent }) => {
        const step = actionAt('hover', { css: '#approveB', ...detail });
        if (consistent) {
          const result = await replay(step);
          expect.soft(result, result.error).toMatchObject({ ok: true, progress: { hover: 'pass' } });
        } else await refuse(step, conflict);
        await verifyVisits(consistent ? surface : undefined);
        await verify();
      }, 30_000);

      // Non-exact text is still a constraint on a single match.
      it.each(['substring', 'conflict', 'lost on hover'])('checks the visible button text (%s)', async mode => {
        const step = actionAt('click', { css: '#approveB', text: mode === 'conflict' ? 'Parcel A' : 'arcel B', textExact: false });
        if (mode === 'lost on hover') await inspect(surface, `(() => {
          const button = document.querySelector('#approveB');
          button.addEventListener('pointerenter', e => {
            if (e.isTrusted) button.textContent = 'Delete B';
          }, { once: true });
        })()`);
        if (mode === 'substring') {
          const result = await replay(step);
          expect.soft(result, result.error).toMatchObject({ ok: true, progress: { click: 'pass' } });
          await verify(surface, { receipt: 'Posted approveB', events: [['approveB', 'pointerdown', true], ['approveB', 'click', true]] });
        } else {
          await refuse(step, mode === 'conflict' ? conflict : changed);
          if (mode === 'conflict') await verifyVisits();
          expect.soft(await inspect(surface, "[document.querySelector('#approveB').innerText, document.querySelector('#approveB').ariaLabel]"))
            .toEqual([mode === 'conflict' ? 'Parcel B' : 'Delete B', 'Approve B']);
          await verify();
        }
      }, 30_000);

      const button = { css: '#approveB', role: 'button', name: 'Approve B', textExact: true };
      const editor = { css: '#memoB', role: 'textbox', name: 'Memo B', textExact: true };
      it('allows the same CSS and accessible identities without aria-hidden', async () => {
        await resetVisits();
        const fill = await replay(actionAt('fill', editor));
        const edited = {
          notes: ['outside', 'draft A', 'revised', 'draft C'], receipt: 'Pending',
          events: [['memoB', 'input', 'revised']],
        };
        expect(fill, fill.error).toMatchObject({ ok: true, progress: { fill: 'pass' } });
        await verifyVisits(surface, null, 'memoB');
        await verify(surface, edited);

        // Neither an earlier edit nor the later click can supply the hover evidence.
        await resetVisits();
        const hover = await replay(actionAt('hover', button));
        expect(hover, hover.error).toMatchObject({ ok: true, progress: { hover: 'pass' } });
        await verifyVisits(surface);
        await verify(surface, edited);

        const click = await replay(actionAt('click', button));
        await verifyVisits(surface);
        await verify(surface, {
          ...edited, receipt: 'Posted approveB',
          events: [...edited.events, ['approveB', 'pointerdown', true], ['approveB', 'click', true]],
        });
        expect(click, click.error).toMatchObject({ ok: true, progress: { click: 'pass' } });
      }, 30_000);

      for (const type of ['click', 'hover', 'fill'] as const) {
        it.each(['self', 'ancestor'])(type + ' respects aria-hidden on %s even when the target is painted', async scope => {
          const locator = type === 'fill' ? editor : button;
          const painted = await inspect(surface, `(() => {
            const control = document.querySelector('${locator.css}');
            const hidden = '${scope}' === 'self' ? control : control.parentElement;
            hidden.setAttribute('aria-hidden', 'true');
            return control.getClientRects().length > 0 && control.closest('[aria-hidden=true]') === hidden;
          })()`);
          expect(painted).toBe(true);
          await refuse(actionAt(type, locator), inaccessible);
          await verifyVisits();
          await verify();
        }, 30_000);
      }
    });

    describe.each(['css', 'xpath'] as const)(surface + ' with %s, testId and exact name', kind => {
      const act = (type: Action, conflictRow?: 'A' | 'C') => actionAt(type, locate(kind, type, conflictRow));

      it('edits and submits only B', () => editAndSubmit(act('fill'), act('click')), 30_000);

      for (const action of ['click', 'fill'] as const) {
        it.each(['A', 'C'] as const)(action + ' refuses the conflicting selector for %s', async row => {
          await refuse(act(action, row), conflict);
          await verifyVisits();
          await verify();
        }, 30_000);
      }

      it('stops after hovering changes the name of B', async () => {
        await inspect(surface, `(() => {
          const button = document.querySelector('#approveB');
          button.addEventListener('pointerenter', e => {
            if (e.isTrusted) button.ariaLabel = 'Delete B';
          }, { once: true });
        })()`);
        await refuse(act('click'), changed);
        expect.soft(await inspect(surface, "document.querySelector('#approveB').ariaLabel")).toBe('Delete B');
        await verify();
      }, 30_000);

      it.each(['identifier', 'focus'])('preserves drafts when the %s moves from B to A', async mode => {
        await inspect(surface, `(() => {
          const b = document.querySelector('#memoB'), a = document.querySelector('#memoA');
          b.addEventListener('focus', () => {
            if ('${mode}' === 'identifier') {
              b.dataset.testid = 'retired';
              a.ariaLabel = 'Memo B';
            } else a.focus();
          }, { once: true });
        })()`);
        await refuse(act('fill'), changed);
        const redirected = mode === 'focus';
        expect.soft(await inspect(surface, "[document.querySelector('#memoB').dataset.testid, document.querySelector('#memoA').ariaLabel]"))
          .toEqual(redirected ? ['memo', 'Memo B archived'] : ['retired', 'Memo B']);
        const events = [['memoB', 'focus', 'draft B']];
        if (redirected) events.push(['memoA', 'focus', 'draft A']);
        await verify(surface, { events });
      }, 30_000);

      it.each(['name', 'testId'])('stops when beforeinput reassigns the %s of the focused draft', async clue => {
        // No application veto. The identity change itself must stop the pending edit.
        await inspect(surface, `(() => {
          const field = document.querySelector('#memoB');
          field.addEventListener('beforeinput', () => {
            if ('${clue}' === 'name') field.ariaLabel = 'Private memo';
            else field.dataset.testid = 'retired';
          }, { once: true });
        })()`);
        await refuse(act('fill'), changed);
        expect.soft(await inspect(surface, "[document.querySelector('#memoB').ariaLabel, document.querySelector('#memoB').dataset.testid]"))
          .toEqual(clue === 'name' ? ['Private memo', 'memo'] : ['Memo B', 'retired']);
        await verify(surface, { events: [['memoB', 'focus', 'draft B'], ['memoB', 'beforeinput', 'draft B']] });
      }, 30_000);
    });
  }

  async function whileBlocked(surface: 'frame' | 'guest', mode: Block, exercise: () => Promise<void>) {
    const view = session.page.locator(surface === 'frame' ? 'iframe[name=parcel]' : 'webview');
    const isBlocked = () => view.evaluate((view, mode) => mode === 'modal' ? !!document.querySelector('#review:modal')
      : mode === 'scale' ? view.getBoundingClientRect().width === 0 : getComputedStyle(view).opacity === '0', mode);
    try {
      await view.evaluate((view, mode) => {
        if (mode === 'opacity') view.style.opacity = '0';
        if (mode === 'scale') view.style.transform = 'scale(0)';
        if (mode === 'modal') {
          const dialog = document.createElement('dialog');
          dialog.id = 'review';
          document.querySelector('main')!.append(dialog);
          // Either branch could perform real work here, even when the background is blocked.
          dialog.append(document.querySelector('#routes')!);
          dialog.showModal();
        }
      }, mode);
      expect(await isBlocked()).toBe(true);
      expect(await inspect(surface, "document.querySelector('#approveB').offsetWidth")).toBeGreaterThan(0);
      await exercise();
      expect(await isBlocked()).toBe(true);
      await verify();
    } finally {
      await view.evaluate(view => {
        view.style.removeProperty('opacity');
        view.style.removeProperty('transform');
        const dialog = document.querySelector('#review');
        if (dialog) {
          dialog.before(document.querySelector('#routes')!);
          dialog.remove();
        }
      });
    }
    expect(await isBlocked()).toBe(false);
  }

  const attachment = 'ledger.html';
  const attach = (surface: Surface, locator: Locator): Step => ({
    id: 'attach', target: target(surface), type: 'selectFile', source: 'agent', locator, params: { files: [attachment] },
  });
  async function deliver(surface: Surface, step: Step) {
    const text = await readFile(new URL(attachment, folder), 'utf8');
    const receipt = attachment + ' loaded (' + text.length + ')';
    const check: Step = {
      id: 'preview', target: step.target, type: 'waitUntil', source: 'agent',
      params: { timeoutMs: 2000, assertion: { kind: 'textContains', locator: { css: 'output' }, value: receipt } },
    };
    // Require an untouched form before retrying, even if the product reports a failed handoff.
    expect(await inspect(surface, 'window.inspectForm()')).toEqual(empty);
    expect(await inspect(surface, "document.querySelector('#proof').hidden")).toBe(true);
    const result = await replay(step, check);
    await verify(surface, {
      receipt, files: [[attachment, text]], events: [['proof', 'input', attachment], ['proof', 'change', attachment]],
    });
    expect(result, result.error).toMatchObject({ ok: true, progress: { attach: 'pass', preview: 'pass' } });
    if (typeof step.target === 'string') {
      expect(await call('page.read_text', { targetId: step.target, locator: { css: 'output' } })).toEqual({ text: receipt, truncated: false });
    }
  }

  for (const surface of surfaces) {
    it.each(['proof', 'backup'])(surface + ' attaches only if CSS names proof and XPath names %s', async fileId => {
      const step = attach(surface, { css: '#proof', xpath: `//input[@id='${fileId}']` });
      if (fileId === 'proof') await deliver(surface, step);
      else {
        await refuse(step, conflict);
        await verify();
      }
    }, 30_000);
  }

  it.each(['visible', ...blockedModes] as const)('delivers the file to a hidden input only while its host is visible (initially %s)', async mode => {
    const step = attach('guest', { css: '#proof' });
    if (mode !== 'visible') await whileBlocked('guest', mode, () => refuse(step, obstruction(mode)));
    await deliver('guest', step);
  }, 30_000);

  it.each(['attach', 'viewport'])('rejects %s on a transparent same-origin frame and recovers on the same target', async action => {
    // Bind while visible. A failed frameText search would never exercise the already selected frame.
    const targets = await call<Array<{ id: string; type: string }>>('app.list_targets');
    const frames = targets.filter(t => t.type === 'webview' && t.id !== guest);
    expect(frames, JSON.stringify(targets)).toHaveLength(1);
    const frame = frames[0].id;
    expect(await call('page.read_text', { targetId: frame, locator: { css: 'main > div' } }))
      .toEqual({ text: line, truncated: false });
    const step: Step = action === 'attach' ? { ...attach('frame', { css: '#proof' }), target: frame } : {
      id: 'inspect', type: 'repeat', target: frame, source: 'agent',
      control: { kind: 'if', condition: { kind: 'elementVisibleInViewport', locator: { css: '#approveB' } } },
      children: [hostClick('accept'), hostClick('hold')],
    };
    await whileBlocked('frame', 'opacity', () => refuse(step, obstruction('opacity')));
    if (action === 'attach') await deliver('frame', step);
    else {
      expect(await inspect('host', 'window.inspectForm()')).toEqual(empty);
      const result = await replay(step);
      await verifyPress('host', 'accept');
      expect(result.ok, result.error).toBe(true);
      expect(result.progress).toEqual({ inspect: 'pass', accept: 'pass' });
    }
  }, 30_000);

  it.each(blockedModes)('rejects screenshots and both viewport branches during %s, then reads the guest again', async mode => {
    const gate: Step = {
      id: 'inspect', type: 'repeat', target: guest, source: 'agent',
      control: { kind: 'if', condition: { kind: 'elementVisibleInViewport', locator: { css: '#approveB' } } },
      children: [hostClick('accept'), hostClick('hold')],
    };
    const args = { targetId: guest };
    await whileBlocked('guest', mode, async () => {
      const reply = await client.callTool({ name: 'page.screenshot', arguments: args });
      expect.soft(reply.isError, 'No photograph of a blocked guest').toBe(true);
      expect.soft(/pngBase64|image\/png|iVBORw0KGgo/.test(JSON.stringify(reply)), 'Image leaked in refusal').toBe(false);
      if (reply.isError) expect.soft(expectReadFailure(reply)).toMatch(obstruction(mode));
      await refuse(gate, obstruction(mode));
    });
    expect(await inspect('host', 'window.inspectForm()')).toEqual(empty);
    // A picture from before the obstruction, or from another recovery, cannot satisfy this check.
    const color = { opacity: [47, 171, 91], scale: [233, 118, 32], modal: [136, 72, 194] }[mode];
    await inspect('guest', `document.querySelector('#stamp').style.backgroundColor = 'rgb(${color.join(',')})'`);
    const { pngBase64 } = await call<{ pngBase64: string }>('page.screenshot', args);
    const png = PNG.sync.read(Buffer.from(pngBase64, 'base64'));
    const pixel = 4 * (8 * png.width + 8);
    expect([...png.data.subarray(pixel, pixel + 4)]).toEqual([...color, 255]);
    await verify();
    const events: Array<[string, string, boolean]> = [];
    for (const branch of ['accept', 'hold']) {
      if (branch === 'hold') await inspect('guest', "document.querySelector('#approveB').hidden = true");
      expect(await inspect('guest', "document.querySelector('#approveB').getClientRects().length > 0")).toBe(branch === 'accept');
      const result = await replay(gate);
      events.push([branch, 'pointerdown', true], [branch, 'click', true]);
      await verify('host', { receipt: 'Posted ' + branch, events });
      expect(result, result.error).toMatchObject({ ok: true });
      expect(result.progress).toEqual({ inspect: 'pass', [branch]: 'pass' });
    }
  }, 30_000);
});
