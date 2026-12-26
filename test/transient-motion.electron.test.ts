import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import type { RunResultWithProgress } from '../src/types/run';
import { SCRIPT_SCHEMA, type Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const surfaces = ['host', 'frame', 'guest'] as const;
type Surface = typeof surfaces[number];
const line = 'Activity panel A17';
const travelMs = 250;
const failures = {
  moving: /稳定|位置|移动|stable|moving|position/i,
  replaced: /替换|失效|移除|改变|变化|变更|脱离|replaced|changed|detached|stale/i,
  disabled: /禁用|不可用|未启用|不可操作|disabled|not enabled/i,
  renamed: /改名|名称|已变|改变|变化|变更|不匹配|不符|changed|mismatch|renamed/i,
  covered: /遮挡|覆盖|命中|可点击|点击位置|接收|covered|intercept|hit target/i,
};
type Mode = 'settled' | keyof typeof failures;

// Move in the renderer's real clock. No fake clock, frame pumping, or delay in the replay script.
function install(surface: Surface, mode: Mode) {
  return `(() => {
    const mode = '${mode}';
    const main = document.querySelector('main');
    main.style.cssText = 'position:relative;height:130px';
    main.innerHTML = '<div>${surface === 'frame' ? line : surface}</div><output>Pending</output>' +
      '<button id="refresh" style="position:absolute;top:55px;left:20px;width:110px;height:42px">Refresh</button>' +
      '<button id="continue" style="position:absolute;top:55px;left:570px;width:110px;height:42px">Continue</button>';
    const original = main.querySelector('#refresh'), receipt = main.querySelector('output');
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const events = [], corrections = [], positions = new Set();
    const startLeft = original.getBoundingClientRect().left;
    let entry, prematureMove = false;
    let phase = 'initial', timer, started, hoverTrusted = false;
    function move(x) {
      original.style.transform = 'translateX(' + x + 'px)';
      positions.add(original.getBoundingClientRect().left);
    }
    original.addEventListener('pointerenter', event => {
      hoverTrusted = event.isTrusted;
      entry = [event.clientX, event.clientY];
      phase = 'moving';
      started = performance.now();
      // Immediately leave the original hit point, then continue moving for a quarter second.
      move(125);
      timer = setInterval(() => {
        const elapsed = performance.now() - started;
        if (mode === 'moving' || positions.size < 3 || elapsed < (mode === 'settled' ? ${travelMs} : 80)) {
          move(125 + Math.floor(elapsed) % 275);
          return;
        }
        clearInterval(timer);
        if (mode === 'settled') move(410);
        if (mode === 'replaced') {
          const replacement = original.cloneNode(true);
          watchDetached(replacement);
          original.replaceWith(replacement);
        }
        if (mode === 'disabled') original.disabled = true;
        if (mode === 'renamed') original.textContent = 'Remove';
        if (mode === 'covered') {
          const cover = original.cloneNode(true);
          watchDetached(cover);
          cover.id = 'cover';
          cover.textContent = 'Remove';
          original.after(cover);
        }
        phase = mode;
      }, 6);
    }, { once: true, signal: controller.signal });
    // §5.70 allows one correction onto the settled original. Coalesce duplicate notifications
    // at the same pointer location and keep the business event ledger independent of moves.
    document.addEventListener('pointermove', event => {
      const { clientX: x, clientY: y } = event;
      if (phase === 'moving' && (x !== entry[0] || y !== entry[1])) prematureMove = true;
      if (phase !== 'settled') return;
      const last = corrections.at(-1);
      if (!last || last.x !== x || last.y !== y) {
        corrections.push({ x, y, trusted: event.isTrusted, original: event.target === original });
      }
    }, options);
    const types = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    const record = event => events.push([event.type, event.target === original, event.isTrusted, event.button, phase]);
    for (const type of types) document.addEventListener(type, record, options);
    function watchDetached(node) {
      for (const type of types) node.addEventListener(type, event => { if (!node.isConnected) record(event); }, options);
    }
    watchDetached(original);
    original.onclick = () => { receipt.value = 'Refreshed ${surface}'; };
    window.motion = {
      read() {
        const current = main.querySelector('#refresh');
        const box = current.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        return {
          phase, hoverTrusted, positions: positions.size, offset: box.left - startLeft, events,
          prematureMove, corrections, hitOriginal: hit === original,
          receipt: receipt.value, same: original === current, disabled: original.disabled,
          label: original.textContent, covered: hit?.id === 'cover',
        };
      },
      recover() {
        clearInterval(timer);
        main.querySelector('#cover')?.remove();
        if (!original.isConnected) main.querySelector('#refresh').replaceWith(original);
        original.disabled = false;
        original.textContent = 'Refresh';
        move(410);
        phase = 'restored';
        return this.read();
      },
      dispose: () => { clearInterval(timer); controller.abort(); original.onclick = null; },
    };
  })()`;
}

describe.runIf(!!executablePath)('single trusted click after transient motion through stdio MCP', () => {
  const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call } = session;
  let host: string, guest: string;

  function inspect(surface: Surface, code: string) {
    if (surface === 'host') return session.page.evaluate(code);
    if (surface === 'frame') return session.page.frame({ name: 'activity' })!.evaluate(code);
    return session.page.locator('webview').evaluate((el, code) =>
      (el as HTMLElement & { executeJavaScript(code: string): Promise<unknown> }).executeJavaScript(code), code);
  }

  async function mount() {
    const { page } = session;
    await page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    await page.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.name = 'activity';
      frame.style.cssText = 'display:block;width:740px;height:160px;border:0';
      frame.srcdoc = '<!doctype html><title>Activity</title><main></main>';
      document.querySelector('webview')!.before(frame);
    });
    await page.frameLocator('iframe[name="activity"]').locator('main').waitFor({ state: 'attached' });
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

  let mounted: Promise<void> | undefined;
  beforeEach(async () => {
    await (mounted ??= mount());
    await session.page.mouse.move(825, 680);
    await session.page.locator('webview').evaluate(view =>
      (view as HTMLElement & { sendInputEvent(event: object): Promise<void> })
        .sendInputEvent({ type: 'mouseMove', x: 700, y: 240 }));
  }, 30_000);

  for (const surface of surfaces) {
    const cases: Mode[] = ['settled', 'moving', 'replaced', 'disabled', 'renamed', 'covered'];
    it.each(cases)(surface + ' after hover, %s', async mode => {
      const target = surface === 'frame' ? { frameText: line } : surface === 'host' ? host : guest;
      const refresh: Step = { id: 'refresh', type: 'click', target, source: 'agent',
        locator: { role: 'button', name: 'Refresh', textExact: true } };
      const next: Step = mode === 'settled'
        ? { id: 'receipt', type: 'assert', target, source: 'agent',
            expect: { kind: 'textContains', locator: { css: 'output' }, value: 'Refreshed ' + surface } }
        : { id: 'continue', type: 'click', target: host, source: 'agent', locator: { css: '#continue' } };
      const script = { schema: SCRIPT_SCHEMA, app: { name: 'Scoped ledger' }, steps: [refresh, next] };
      try {
        for (const side of surfaces) {
          await inspect(side, install(side, mode));
          expect(await inspect(side, 'window.motion.read()')).toMatchObject({ phase: 'initial', events: [], receipt: 'Pending' });
        }
        const result = await call<RunResultWithProgress>('actions.execute_steps', { script, includeProgress: true });
        const delivery = (side: Surface) => side === surface && mode === 'settled' ? {
          receipt: 'Refreshed ' + surface,
          events: ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].map(type => [type, true, true, 0, 'settled']),
        } : { events: [], receipt: 'Pending' };
        for (const side of surfaces) {
          const state = await inspect(side, 'window.motion.read()') as { positions: number };
          expect.soft(state, side).toMatchObject(delivery(side));
          if (side !== surface) {
            expect.soft(state, side).toMatchObject({ phase: 'initial' });
            continue;
          }
          expect.soft(state, side).toMatchObject({
            phase: mode, hoverTrusted: true, prematureMove: false, same: mode !== 'replaced', disabled: mode === 'disabled',
            label: mode === 'renamed' ? 'Remove' : 'Refresh', covered: mode === 'covered',
          });
          expect.soft(state.positions).toBeGreaterThan(2);
          if (mode === 'settled') {
            expect.soft(state).toMatchObject({
              offset: 410, hitOriginal: true, corrections: [{ trusted: true, original: true }],
            });
          }
        }
        if (mode === 'settled') {
          expect.soft(result, result.error).toMatchObject({ ok: true, progress: { refresh: 'pass', receipt: 'pass' } });
        } else {
          expect.soft(result, result.error).toMatchObject({
            ok: false, failedStepId: 'refresh', error: expect.stringMatching(failures[mode]),
          });
          expect.soft(result.progress).toEqual({ refresh: 'fail' });
          // A move can be dispatched even when no press was attempted. Keep any separate click diagnostic.
          const diagnostic = (result.error ?? '')
            .replace(/(?:鼠标|指针|光标)?(?:移动|移入)(?:事件|请求)?\s*(?:已派发|结果未确认|回执未知)|已派发(?:鼠标|指针|光标)(?:移动|移入)/g, '')
            .replace(/(?:mouse|pointer)\s*move(?: event)? (?:was |has been )?already dispatched|(?:already dispatched|unknown outcome for) (?:the )?(?:mouse|pointer)\s*move/gi, '');
          expect.soft(diagnostic).not.toMatch(/结果未确认|回执未知|已派发|已按下|已点击|already dispatched|unknown outcome|(?:press|click|mouse\s*down) (?:was )?dispatched/i);
          expect.soft(await inspect(surface, 'window.motion.recover()')).toMatchObject({
            phase: 'restored', offset: 410, hitOriginal: true, same: true, disabled: false, label: 'Refresh',
          });
        }
        // Keep the same event listeners and receipts for one full motion interval after return.
        // This is an observation window only. No action is requested after recovery.
        await delay(travelMs);
        for (const side of surfaces) {
          const phase = side !== surface ? 'initial' : mode === 'settled' ? 'settled' : 'restored';
          const state = await inspect(side, 'window.motion.read()');
          expect.soft(state, side + ' after return').toMatchObject({ phase, ...delivery(side) });
          if (side === surface) expect.soft(state).toMatchObject({
            offset: 410, hitOriginal: true, same: true, disabled: false, label: 'Refresh',
          });
        }
      } finally {
        await Promise.all(surfaces.map(side => inspect(side, 'window.motion?.dispose()')));
      }
    }, 30_000);
  }
});
