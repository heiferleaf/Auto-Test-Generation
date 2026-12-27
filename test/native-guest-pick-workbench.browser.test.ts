import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { RunResultWithProgress } from '../src/types/run';
import type { Script } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { browserLive, launchContractBrowser } from './helpers/independent-ui-browser';
import { browserExport, browserImport } from './helpers/independent-ui-contract';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
type Target = { id: string; type: string; title: string };
type Guest = HTMLElement & {
  executeJavaScript(source: string): Promise<unknown>;
  sendInputEvent(event: object): Promise<void>;
};

// ATG_RENDERED_TEXT_ELECTRON=<exe> and INDEPENDENT_BROWSER_LIVE=1.
describe.runIf(!!executablePath && browserLive)('工作台点选原生 webview 中的同名对象', () => {
  const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call } = session;

  function guest(source: string) {
    return session.page.locator('webview').evaluate((view, code) =>
      (view as Guest).executeJavaScript(code), source);
  }

  async function pressGuest() {
    const point = await guest(`(() => {
      const button = document.querySelector('#second');
      const box = button.getBoundingClientRect();
      const x = Math.round(box.left + box.width / 2), y = Math.round(box.top + box.height / 2);
      if (document.elementFromPoint(x, y) !== button) throw new Error('Guest button is covered');
      return { x, y };
    })()`) as { x: number; y: number };
    await session.page.locator('webview').evaluate(async (element, at) => {
      const view = element as Guest;
      await view.sendInputEvent({ type: 'mouseMove', ...at });
      for (const type of ['mouseDown', 'mouseUp']) {
        await view.sendInputEvent({ type, ...at, button: 'left', clickCount: 1 });
      }
    }, point);
  }

  it('首击只回填客页条件，保存导出后经 MCP 重放同稿只认客页实际状态', async () => {
    const { page } = session;
    await page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    const targets = await call<Target[]>('app.list_targets');
    function identify(type: string, title: string) {
      const matches = targets.filter(item => item.type === type && item.title === title);
      expect(matches).toHaveLength(1);
      return matches[0].id;
    }
    const host = identify('page', 'Scoped ledger');
    const child = identify('webview', 'Scoped guest ledger');
    expect(child).not.toBe(host);
    for (const targetId of [child, host]) {
      expect(await call('page.snapshot', { targetId })).toContainEqual(expect.objectContaining({
        role: 'button', name: 'Open Cobalt', testId: 'cobalt', visible: true,
      }));
    }
    // Observe at each business button, after capture-phase interception. Keep both
    // ledgers throughout the test so a late click or a replay side effect is visible.
    const watch = `(() => {
      window.buttonEvents = [];
      for (const button of document.querySelectorAll('main button')) {
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) button.addEventListener(type, event => {
          window.buttonEvents.push([button.id, event.type, event.isTrusted]);
        });
      }
    })()`;
    await page.evaluate(watch);
    await guest(watch);
    const inspect = '({ events: window.buttonEvents, counts: window.counts, presses: window.presses })';
    const effects = () => Promise.all([page.evaluate(inspect), guest(inspect)]);
    const ledger = (pressed: boolean) => ({
      events: pressed ? ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
        .map(type => ['second', type, true]) : [],
      counts: { first: 0, second: Number(pressed), outside: 0 },
      presses: { first: 0, second: Number(pressed), outside: 0 },
    });
    const draft: Script = {
      schema: 'electron-auto-test/step/v2', app: { name: 'Scoped ledger' },
      steps: [{
        id: 'inspect', type: 'waitUntil', source: 'agent',
        params: { timeoutMs: 1253, assertion: { kind: 'textContains', value: 'Cobalt', locator: { css: '#first' } } },
      }],
    };
    const browser = await launchContractBrowser();
    try {
      const ui = await browser.newPage();
      ui.setDefaultTimeout(5000);
      const picks: unknown[] = [];
      ui.on('websocket', socket => {
        if (new URL(socket.url()).pathname !== '/kernel-ws') return;
        socket.on('framereceived', ({ payload }) => {
          const message = JSON.parse(payload.toString());
          if (message.type === 'event' && message.event === 'pick') picks.push(message.data);
        });
      });
      await ui.goto(session.workbenchUrl);
      await ui.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
      await browserImport(ui, draft);
      await ui.locator('[data-cfg-node="inspect"]').click();
      await ui.locator('[data-action="edit"]').click();
      await ui.locator('[data-action="pick"]').click();
      const banner = ui.locator('[data-pick-mode]');
      await banner.filter({ hasText: /真实软件|靶机|目标软件/ }).filter({ hasNotText: /准备|安装|初始化|启动中/ }).waitFor();
      expect(picks).toEqual([]);
      expect(await effects()).toEqual([ledger(false), ledger(false)]);
      await pressGuest();
      await banner.waitFor({ state: 'detached' });
      expect(picks).toMatchObject([{ targetId: child, locator: { testId: 'cobalt' } }]);
      expect(await effects()).toEqual([ledger(false), ledger(false)]);

      // The first ordinary press on either page must already work without a cancel or reconnect.
      await pressGuest();
      await vi.waitFor(async () => expect(await effects()).toEqual([ledger(false), ledger(true)]), { timeout: 3000 });
      await page.getByTestId('cobalt').click({ timeout: 3000 });
      expect(await effects()).toEqual([ledger(true), ledger(true)]);
      await ui.locator('[data-action="save-edit"]').click();
      const saved: Script = await browserExport(ui);
      expect(saved.steps).toMatchObject([{
        id: 'inspect', target: child, type: 'waitUntil',
        params: { timeoutMs: 1253, assertion: { kind: 'textContains', value: 'Cobalt', locator: { testId: 'cobalt' } } },
      }]);
      const script = await call<Script>('script.import', { json: JSON.stringify(saved) });
      expect(script.steps).toEqual(saved.steps);
      const run = () => call<RunResultWithProgress>('actions.execute_steps', { script, includeProgress: true });
      const read = (targetId: string) => call('page.read_text', { targetId, locator: { testId: 'cobalt' } });
      // Read the host last. It has the same accessible name and test id. A second
      // button in the guest also keeps the requested text when the chosen one changes.
      expect(await read(child)).toEqual({ text: 'Cobalt', truncated: false });
      expect(await read(host)).toEqual({ text: 'Cobalt', truncated: false });
      expect(await run()).toMatchObject({ ok: true, progress: { inspect: 'pass' } });
      await guest("document.querySelector('#second').textContent = 'Slate'");
      // The original locator and the picked button's own section both still
      // contain Cobalt. Neither is evidence for the selected control.
      await guest("document.querySelector('#first').textContent = 'Cobalt'");
      expect(await guest("document.querySelector('#second').previousElementSibling.innerText")).toBe('Cobalt');
      expect(await guest("document.querySelector('#second').innerText")).toBe('Slate');
      expect(await read(child)).toEqual({ text: 'Slate', truncated: false });
      expect(await guest("document.querySelector('#outside').innerText")).toBe('Cobalt');
      expect(await read(host)).toEqual({ text: 'Cobalt', truncated: false });
      expect(await run()).toMatchObject({
        ok: false, failedStepId: 'inspect', progress: { inspect: 'fail' }, error: expect.stringMatching(/超时|timed?\s*out/i),
      });
      await guest("document.querySelector('#second').textContent = 'Cobalt'");
      expect(await run()).toMatchObject({ ok: true, progress: { inspect: 'pass' } });
      // The guest alone must suffice. Requiring the host to agree would pass
      // both previous checks while introducing an unrelated precondition.
      await page.getByTestId('cobalt').evaluate(button => { button.textContent = 'Slate'; });
      await page.locator('#outside').evaluate(button => { button.textContent = 'Copper'; });
      expect(await page.locator('main').innerText()).not.toContain('Cobalt');
      expect(await guest("document.querySelector('#second').innerText")).toBe('Cobalt');
      expect(await page.getByTestId('cobalt').innerText()).toBe('Slate');
      expect(await read(child)).toEqual({ text: 'Cobalt', truncated: false });
      expect(await read(host)).toEqual({ text: 'Slate', truncated: false });
      expect(await run()).toMatchObject({ ok: true, progress: { inspect: 'pass' } });
      expect(await guest("document.querySelector('#second').innerText")).toBe('Cobalt');
      expect(await page.getByTestId('cobalt').innerText()).toBe('Slate');
      expect(await effects()).toEqual([ledger(true), ledger(true)]);
      expect(picks).toHaveLength(1);
    } finally { await browser.close(); }
  }, 45_000);
});
