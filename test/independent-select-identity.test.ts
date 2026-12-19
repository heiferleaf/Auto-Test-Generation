import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { describe, expect, it, onTestFinished } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { PlaywrightFrameTarget, PlaywrightPageTarget, type CdpTarget } from '../src/cdp/webview-session';
import { independentDom } from './helpers/independent-dom';

const form = `
  <section id="personal">
    <select aria-label="状态">
      <option value="new">新建</option>
      <option value="done">完成</option>
    </select>
  </section>
  <section id="team">
    <select aria-label="状态">
      <option value="active">处理中</option>
      <option value="done">完成</option>
      <option value="hold">暂缓</option>
      <option value="hold">等待审批</option>
    </select>
  </section>`;
const byName = { name: '状态' };
const team = { css: '#team select', name: '状态' };
const ambiguous = /歧义|不唯一|多个|多项|ambiguous|multiple|not unique/i;

async function expectControlAmbiguity(operation: Promise<void>) {
  // Capture a resolved action too, so the remaining assertions can expose any writes and events.
  const message = await operation.then(() => '', (error: unknown) => String(error));
  expect.soft(message).toMatch(ambiguous);
  // A missing or non-unique option on the first control is not a control lookup failure.
  expect.soft(message).not.toMatch(/选项.{0,8}(缺失|不唯一|不存在|歧义)|(?:missing|ambiguous|multiple) options?/i);
}

// Bind only the renderer. The adapter still resolves the locator and performs the selection.
function bind(target: Pick<CdpTarget, 'id' | 'type' | 'evaluate'>) {
  const adapter = new PlaywrightCdpAdapter();
  Object.assign(adapter, { targets: [{ info: { id: target.id, type: target.type, title: '任务' }, target }] });
  adapter.selectTarget(target.id);
  return adapter;
}

function fixture() {
  const { window } = independentDom(form) as { window: Window & typeof globalThis };
  onTestFinished(() => window.close());
  const adapter = bind({ id: 'tasks', type: 'page', evaluate: async source => window.eval(source) });
  const [personal, shared] = Array.from(window.document.querySelectorAll('select'));
  const events: string[] = [];
  for (const control of [personal, shared]) {
    for (const type of ['input', 'change']) {
      control.addEventListener(type, () => events.push(`${control.parentElement!.id}:${type}:${control.value}`));
    }
  }
  return { adapter, personal, shared, events };
}

describe('select identifies one control before resolving the requested option', () => {
  it.each([
    { locator: byName, option: 'done', byLabel: false },
    { locator: { xpath: '//select' }, option: 'done', byLabel: false },
    // Only the second control has this label. It cannot supply a missing control identity.
    { locator: byName, option: '等待审批', byLabel: true },
  ])('rejects ambiguity before writing either control for %j', async request => {
    const { adapter, personal, shared, events } = fixture();
    const operation = request.byLabel
      ? adapter.select(request.locator, request.option, { by: 'label' })
      : adapter.select(request.locator, request.option);
    await expectControlAmbiguity(operation);
    expect.soft([personal.value, shared.value]).toEqual(['new', 'active']);
    expect.soft(events).toEqual([]);
  });

  it('ignores an invisible copy before the visible namesake', async () => {
    const { adapter, personal, shared, events } = fixture();
    personal.style.visibility = 'hidden';
    await adapter.select(byName, 'done');
    expect([personal.value, shared.value]).toEqual(['new', 'done']);
    expect(events).toEqual(['team:input:done', 'team:change:done']);
  });

  it('uses the scoped control and emits one ordered pair per selection, including a repeated value', async () => {
    const { adapter, personal, shared, events } = fixture();
    for (let i = 0; i < 2; i++) {
      await adapter.select(team, 'done');
      expect([personal.value, shared.value]).toEqual(['new', 'done']);
      expect(events.splice(0)).toEqual(['team:input:done', 'team:change:done']);
    }
    await adapter.select({ xpath: '//section[@id="team"]/select' }, '等待审批', { by: 'label' });
    expect([personal.value, shared.value, shared.selectedIndex]).toEqual(['new', 'hold', 3]);
    expect(events).toEqual(['team:input:hold', 'team:change:hold']);
  });

  it.each(['missing', 'hold'])('rejects a missing or non-unique value %s within a unique control', async value => {
    const { adapter, personal, shared, events } = fixture();
    await expect.soft(adapter.select(team, value)).rejects.toThrow();
    expect.soft([personal.value, shared.value]).toEqual(['new', 'active']);
    expect.soft(events).toEqual([]);
  });
});

it.runIf(process.env.INDEPENDENT_BROWSER_LIVE === '1')(
  'keeps identically named controls isolated on a rendered page and in its child frame',
  async () => {
    const executablePath = process.env.INDEPENDENT_CHROME_EXE;
    if (!executablePath || !existsSync(executablePath)) throw new Error('Set INDEPENDENT_CHROME_EXE to the installed browser');
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(form + '<iframe name="tasks"></iframe>');
      const frame = page.frame({ name: 'tasks' })!;
      await frame.setContent(form);
      const host = bind(new PlaywrightPageTarget('host', page));
      const guest = bind(new PlaywrightFrameTarget('tasks', frame));
      for (const render of [page.mainFrame(), frame]) {
        await render.evaluate(() => {
          for (const select of document.querySelectorAll('select')) {
            for (const type of ['input', 'change']) {
              select.addEventListener(type, () => { select.dataset.events = (select.dataset.events ?? '') + type + ' '; });
            }
          }
        });
      }
      const read = (render: typeof frame) => render.evaluate(() =>
        Array.from(document.querySelectorAll('select'), el => [el.value, el.dataset.events ?? '']));
      const initial = [['new', ''], ['active', '']];
      await expectControlAmbiguity(host.select(byName, 'done'));
      await expectControlAmbiguity(guest.select({ xpath: '//select' }, 'done'));
      expect.soft(await read(page.mainFrame())).toEqual(initial);
      expect.soft(await read(frame)).toEqual(initial);
      await frame.locator('#personal').evaluate(section => section.setAttribute('hidden', ''));
      await guest.select(byName, 'done');
      expect(await read(frame)).toEqual([['new', ''], ['done', 'input change ']]);
      expect(await read(page.mainFrame())).toEqual(initial);
    } finally {
      await browser.close();
    }
  }, 30_000,
);
