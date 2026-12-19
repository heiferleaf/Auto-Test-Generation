import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import { Recorder } from '../src/recorder/recorder';
import { exportScript, importScript } from '../src/script/io';

describe.runIf(process.env.INDEPENDENT_BROWSER_LIVE === '1')('query recording and replay in isolated Chromium', () => {
  let profile: string;
  let context: BrowserContext;
  let page: Page;
  const adapter = new PlaywrightCdpAdapter();

  beforeAll(async () => {
    profile = await mkdtemp(join(tmpdir(), 'atg-query-recording-'));
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.INDEPENDENT_CHROME_EXE, headless: true, args: ['--remote-debugging-port=0'],
    });
    page = context.pages()[0];
    const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    await adapter.connect({ port });
  }, 20_000);

  afterAll(async () => {
    try { await adapter.disconnect(); }
    finally { await context?.close(); if (profile) await rm(profile, { recursive: true, force: true }); }
  });

  async function mount(initial = '') {
    await page.goto('about:blank');
    await page.setContent(`
      <input aria-label="Query" data-testid="query"><button data-testid="clear">Clear</button>
      <script>
        const query = document.querySelector('input');
        window.effects = [];
        query.addEventListener('beforeinput', () => effects.push('beforeinput'));
        query.addEventListener('input', () => effects.push('input:' + query.value));
        document.querySelector('button').onclick = () => {
          effects.push('clear'); query.value = ''; query.focus();
        };
      </script>
    `);
    await page.getByTestId('query').evaluate((input, value) => { (input as HTMLInputElement).value = value; }, initial);
    await page.getByTestId('query').focus();
  }

  async function begin() {
    adapter.startRecording();
    // startRecording schedules renderer installation asynchronously.
    await page.waitForFunction('window.__recActive && window.__recInstalled');
  }

  async function script() {
    const recorder = new Recorder();
    for (const event of await adapter.stopRecording()) recorder.record(event);
    return importScript(exportScript(recorder.buildScript({ name: 'isolated query fixture' })));
  }

  async function state() {
    return { value: await page.getByTestId('query').inputValue(), effects: await page.evaluate('window.effects') };
  }

  it.each(['stop after clear', 'continue typing', 'clear by keyboard'] as const)('%s preserves the user actions and their effects', async scenario => {
    const byKeyboard = scenario === 'clear by keyboard';
    const continues = scenario === 'continue typing';
    const initial = byKeyboard ? 'seed' : '';
    await mount(initial);
    await begin();
    if (byKeyboard) {
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.press('Backspace');
    } else {
      await page.keyboard.insertText('sample');
      await page.getByTestId('clear').click();
      // A user may inspect the cleared results for a moment before stopping or resuming input.
      await page.waitForTimeout(650);
      if (continues) await page.keyboard.insertText('next');
    }
    const recorded = await script();
    const original = await state();
    const expectedEffects = byKeyboard ? ['beforeinput', 'input:'] : ['beforeinput', 'input:sample', 'clear', ...(continues ? ['beforeinput', 'input:next'] : [])];
    expect(original).toEqual({ value: continues ? 'next' : '', effects: expectedEffects });
    const expectedSteps = byKeyboard ? [['fill', 'query', '']] : [
      ['fill', 'query', 'sample'], ['click', 'clear', undefined], ...(continues ? [['fill', 'query', 'next']] : []),
    ];
    expect.soft(recorded.steps.map(step => [step.type, step.locator?.testId, step.params?.value])).toEqual(expectedSteps);
    await mount(initial);
    expect(await runCli({ adapter, script: recorded })).toEqual({ ok: true });
    expect(await state()).toEqual(original);
  });

  it('preserves the final committed text of a Chromium IME composition', async () => {
    await mount();
    await begin();
    const input = await context.newCDPSession(page);
    try {
      await input.send('Input.imeSetComposition', { text: 'cha', selectionStart: 3, selectionEnd: 3 });
      await input.send('Input.insertText', { text: '查' });
    } finally { await input.detach(); }
    const recorded = await script();
    expect(await page.getByTestId('query').inputValue()).toBe('查');
    expect(recorded.steps.map(step => [step.type, step.locator?.testId, step.params?.value])).toEqual([['fill', 'query', '查']]);
  });

  it('captures a focused editor update made by a key without a DOM input event', async () => {
    await mount();
    // This editor implements the key itself, without sending a native input event.
    await page.evaluate(`document.querySelector('input').addEventListener('keydown', event => {
      event.preventDefault(); queueMicrotask(() => { event.target.value = 'edited'; });
    })`);
    await begin();
    await page.keyboard.press('x');
    await page.waitForTimeout(650);
    const recorded = await script();
    expect(await state()).toEqual({ value: 'edited', effects: [] });
    expect(recorded.steps.map(step => [step.type, step.locator?.testId, step.params?.value])).toEqual([['fill', 'query', 'edited']]);
  });

  it('captures a keyboard choice that writes the selected value and restores focus without an input event', async () => {
    await mount('Initial');
    await page.evaluate(`(() => {
      const field = document.querySelector('input');
      field.setAttribute('role', 'combobox');
      const option = document.createElement('div');
      option.setAttribute('role', 'option'); option.tabIndex = -1; option.textContent = 'Shanghai';
      document.body.append(option);
      field.onkeydown = event => { if (event.key === 'ArrowDown') { event.preventDefault(); option.focus(); } };
      option.onkeydown = event => {
        if (event.key === 'Enter') { event.preventDefault(); field.value = option.textContent; field.focus(); }
      };
    })()`);
    await begin();
    await page.keyboard.press('ArrowDown');
    expect(await page.getByRole('option').evaluate(el => document.activeElement === el)).toBe(true);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(650);
    const recorded = await script();
    expect(await state()).toEqual({ value: 'Shanghai', effects: [] });
    expect(await page.getByRole('combobox').evaluate(el => document.activeElement === el)).toBe(true);
    expect(recorded.steps.map(step => [step.type, step.locator?.testId, step.params?.value])).toEqual([['fill', 'query', 'Shanghai']]);
  });

  it.each(['document', 'open shadow root'] as const)('%s replays a focus-preserving clear button and its synthetic input notification exactly once', async surface => {
    async function mountClear() {
      await mount();
      await page.evaluate(`(() => {
        const field = document.querySelector('input'), clear = document.querySelector('button');
        if (${surface === 'open shadow root'}) {
          const host = document.createElement('div');
          document.body.append(host);
          host.attachShadow({ mode: 'open' }).append(field, clear);
          field.focus();
        }
        clear.onmousedown = event => event.preventDefault();
        field.onblur = () => effects.push('blur');
        clear.onclick = () => {
          effects.push('clear'); field.value = '';
          field.dispatchEvent(new Event('input', { bubbles: true }));
        };
      })()`);
    }
    await mountClear();
    await begin();
    await page.keyboard.insertText('sample');
    await page.getByTestId('clear').click();
    await page.waitForTimeout(650);
    const recorded = await script();
    const original = await state();
    expect(original).toEqual({ value: '', effects: ['beforeinput', 'input:sample', 'clear', 'input:'] });
    expect.soft(recorded.steps.map(step => [step.type, step.locator?.testId, step.params?.value])).toEqual([
      ['fill', 'query', 'sample'], ['click', 'clear', undefined],
    ]);
    await mountClear();
    expect(await runCli({ adapter, script: recorded })).toEqual({ ok: true });
    expect(await state()).toEqual(original);
  });

  it('retains an independent custom editor input reported on an unfocused field', async () => {
    await mount('old');
    // A focused keyboard surface reports its edit on the actual field. Polling focus cannot see it.
    await page.evaluate(`(() => {
      const keySurface = document.createElement('div'); keySurface.tabIndex = 0;
      document.body.append(keySurface); keySurface.focus();
      keySurface.onkeydown = event => {
        event.preventDefault();
        const field = document.querySelector('input'); field.value = 'edited';
        field.dispatchEvent(new Event('input', { bubbles: true }));
      };
    })()`);
    await begin();
    await page.keyboard.press('x');
    const recorded = await script();
    expect(await state()).toEqual({ value: 'edited', effects: ['input:edited'] });
    expect(recorded.steps.map(step => [step.type, step.locator?.testId, step.params?.value])).toEqual([['fill', 'query', 'edited']]);
  });
});
