import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SCRIPT_SCHEMA, type Script, type Step } from '../src/types/step';

type FormEvent = Pick<Step, 'type' | 'locator' | 'params'>;

describe.runIf(process.env.RECORD_STOP_LIVE === '1')('native form recording through public MCP', () => {
  const client = new Client({ name: 'search-blur-contract', version: '1' });
  let context: BrowserContext;
  let page: Page;
  let profile: string;
  let ownWorkbench = false;

  async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await client.callTool({ name, arguments: args });
    const block = (result.content as Array<{ type: string; text?: string }>).find(item => item.type === 'text');
    // A failed public call can contain recorded form data. Keep the raw response out of the test log.
    if (result.isError || !block?.text) throw new Error('Public MCP call failed: ' + name);
    return JSON.parse(block.text);
  }

  beforeAll(async () => {
    profile = await mkdtemp(join(tmpdir(), 'search-blur-contract-'));
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.ATG_CHROME_PATH, headless: true, args: ['--remote-debugging-port=0'],
    });
    page = context.pages()[0];
    const cdpPort = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    await client.connect(new StdioClientTransport({
      cwd: process.env.RECORD_STOP_CANDIDATE_ROOT ?? fileURLToPath(new URL('../', import.meta.url)),
      command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'],
    }));
    const reservation = createServer();
    await new Promise<void>((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = (reservation.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const bridge = await call<{ reused: boolean; url: string }>('workbench.start', { port, cdpPort });
    ownWorkbench = bridge.reused === false;
    expect(ownWorkbench).toBe(true);
    expect(Number(new URL(bridge.url).port)).toBe(port);
    await call('app.connect', { port: cdpPort });
  }, 45_000);

  afterAll(async () => {
    try { if (ownWorkbench) await call('workbench.stop'); }
    finally {
      try { await client.close(); }
      finally {
        try { await context?.close(); }
        finally { if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 3 }); }
      }
    }
  });

  it.each(['preset', 'typed before start', 'typed before and after start'])('%s, then blur by clicking the result', async mode => {
    await page.goto('data:text/html,' + encodeURIComponent(`<title>Search history fixture</title>
      <label>Search <input type="search" value="${mode === 'preset' ? 'Cobalt' : ''}"></label>
      <button>Open result</button><output></output>`));
    await page.evaluate(() => {
      const trace = document.querySelector('output')!;
      for (const type of ['input', 'change', 'blur']) {
        document.querySelector('input')!.addEventListener(type, event => {
          if (event.isTrusted) trace.append(type + '\n');
        });
      }
      document.querySelector('button')!.onclick = () => trace.append('open\n');
    });
    const field = page.getByRole('searchbox');
    await field.click();
    if (mode !== 'preset') await page.keyboard.insertText('Cobalt');
    expect(await field.inputValue()).toBe('Cobalt');
    expect(await field.evaluate(el => el === document.activeElement)).toBe(true);
    const trace = page.locator('output');
    expect(await trace.textContent()).toBe(mode === 'preset' ? '' : 'input\n');
    await call('record.start');
    // Isolate trusted renderer events occurring during the recording. Clearing an output leaves focus intact.
    await trace.evaluate(el => el.replaceChildren());
    const edited = mode === 'typed before and after start';
    if (edited) await page.keyboard.insertText(' blue');
    await page.getByRole('button', { name: 'Open result' }).click();
    const stopped = await call<{ events: Array<Pick<Step, 'type' | 'params'>> }>('record.stop');
    const recorded = await call<{ steps: Step[] }>('record.get_steps');
    expect(await trace.textContent()).toBe((edited ? 'input\n' : '') + (mode === 'preset' ? '' : 'change\n') + 'blur\nopen\n');
    const expected = edited ? [['fill', 'Cobalt blue'], ['click', undefined]] : [['click', undefined]];
    for (const events of [stopped.events, recorded.steps]) {
      expect.soft(events.map(event => [event.type, event.params?.value])).toEqual(expected);
    }
  });

  async function mountPasswordForm() {
    await page.goto('data:text/html,' + encodeURIComponent(`<title>Local recording form</title>
      <button id="start" data-testid="start">Start form</button>
      <input id="memo" data-testid="memo" aria-label="Memo">
      <input type="password" id="credential" data-testid="credential" aria-label="Local password">
      <input id="note" data-testid="note" aria-label="Note" value="Old note">
      <button id="finish" data-testid="finish">Finish form</button><output></output>`));
    // The form counts actual application effects without storing any input values in its trace.
    await page.evaluate(() => {
      for (const element of document.querySelectorAll('button,input')) {
        const event = element.tagName === 'BUTTON' ? 'click' : 'input';
        element.addEventListener(event, () => document.querySelector('output')!.append(element.id + '\n'));
      }
    });
  }

  it('keeps a password edit as one valueless draft through export and blocks the whole unchanged replay', async () => {
    await mountPasswordForm();
    const fragments = [randomUUID(), randomUUID()];
    const containsPassword = (result: unknown) => fragments.some(fragment => JSON.stringify(result).includes(fragment));
    await call('record.start');
    await page.getByRole('button', { name: 'Start form' }).click();
    await page.keyboard.press('Tab');
    await page.keyboard.insertText('Public memo');
    await page.keyboard.press('Tab');
    for (const fragment of fragments) await page.keyboard.insertText(fragment);
    expect((await page.getByLabel('Local password').inputValue()) === fragments.join('')).toBe(true);
    await page.keyboard.press('Tab');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await page.getByRole('button', { name: 'Finish form' }).click();
    const stopped = await call<{ events: FormEvent[] }>('record.stop');
    expect(await page.locator('output').textContent()).toBe('start\nmemo\ncredential\ncredential\nnote\nfinish\n');
    const first = await call<{ steps: Step[] }>('record.get_steps');
    const again = await call<{ steps: Step[] }>('record.get_steps');
    const draft: Script = { schema: SCRIPT_SCHEMA, app: { name: 'Local recording form' }, steps: first.steps };
    const exported = await call<{ json: string }>('script.export', { script: draft });
    const imported = await call<Script>('script.import', { json: exported.json });

    // Compare only booleans and safe projections so even a failing baseline cannot print the generated value.
    for (const [name, response] of Object.entries({ stopped, first, again, exported, imported })) {
      expect.soft(containsPassword(response), name + ' exposed generated input').toBe(false);
    }
    const ids = first.steps.map(step => step.id);
    expect(ids.length === 5 && ids.every(Boolean) && new Set(ids).size === 5).toBe(true);
    for (const steps of [again.steps, imported.steps]) {
      expect(steps.every((step, index) => step.id === ids[index]) && steps.length === ids.length).toBe(true);
    }
    for (const steps of [stopped.events, first.steps, again.steps, imported.steps]) {
      const controls = await Promise.all(steps.map(async step => {
        const loc = step.locator;
        const control = loc?.testId ? page.getByTestId(loc.testId) : loc?.css ? page.locator(loc.css) :
          loc?.name ? page.getByLabel(loc.name, { exact: true }).or(page.getByRole('button', { name: loc.name, exact: true })) : null;
        return control && await control.count() === 1 ? control.getAttribute('id') : null;
      }));
      expect(controls).toEqual(['start', 'memo', 'credential', 'note', 'finish']);
      expect(steps.map(step => step.type)).toEqual(['click', 'fill', 'fill', 'fill', 'click']);
      expect(steps[1].params?.value === 'Public memo').toBe(true);
      expect.soft(Object.hasOwn(steps[2].params ?? {}, 'value'), 'password draft has a value').toBe(false);
      expect(steps[3].params?.value === '').toBe(true);
    }

    await mountPasswordForm();
    await call('script.open', { script: imported });
    const replay = await client.callTool({ name: 'actions.execute_steps', arguments: { script: imported } });
    expect.soft(containsPassword(replay), 'playback response exposed generated input').toBe(false);
    const message = (replay.content as { text: string }[])[0].text;
    const outcome = replay.isError ? { ok: false, error: message } : JSON.parse(message);
    expect.soft(outcome.ok).toBe(false);
    const failure = outcome.error ?? '';
    expect.soft(failure.includes(ids[2]), 'preflight identifies the missing-value step').toBe(true);
    expect(await page.locator('output').textContent(), 'no application event may precede the preflight failure').toBe('');
  }, 30_000);

  it('omits a previously edited password that only loses focus after recording starts', async () => {
    await mountPasswordForm();
    const previous = randomUUID();
    await page.getByLabel('Local password').click();
    await page.keyboard.insertText(previous);
    await call('record.start');
    await page.getByRole('button', { name: 'Finish form' }).click();
    const stopped = await call<{ events: FormEvent[] }>('record.stop');
    const recorded = await call<{ steps: Step[] }>('record.get_steps');
    expect(await page.locator('output').textContent()).toBe('credential\nfinish\n');
    for (const steps of [stopped.events, recorded.steps]) {
      expect.soft(JSON.stringify(steps).includes(previous)).toBe(false);
      expect.soft(steps.map(step => step.type)).toEqual(['click']);
    }
  });

  it('keeps a password edit valueless when Show password reveals the same focused input', async () => {
    await mountPasswordForm();
    await page.evaluate(() => {
      const field = document.querySelector<HTMLInputElement>('#credential')!;
      const show = document.querySelector<HTMLButtonElement>('#finish')!;
      field.type = 'text';
      show.textContent = 'Hide password';
      const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!;
      let revealed = false;
      let reads = 0;
      Object.defineProperty(field, 'value', {
        configurable: true, set: native.set,
        get() {
          if (revealed) field.dataset.revealedReads = String(++reads);
          return native.get!.call(field);
        },
      });
      // Preserve the user's caret while the application changes only the type of this input.
      show.onmousedown = event => event.preventDefault();
      show.onclick = () => {
        revealed = field.type === 'password';
        field.type = revealed ? 'text' : 'password';
        show.textContent = revealed ? 'Hide password' : 'Show password';
      };
    });
    const field = page.getByLabel('Local password');
    await field.click();
    const original = await field.elementHandle();
    try {
      await call('record.start');
      const generated = randomUUID();
      await page.getByRole('button', { name: 'Hide password' }).click();
      expect(await field.getAttribute('type')).toBe('password');
      await page.keyboard.insertText(generated);
      await page.getByRole('button', { name: 'Show password' }).click();
      expect(await page.evaluate(node => node === document.activeElement &&
        node instanceof HTMLInputElement && node.type === 'text', original)).toBe(true);
      // Leave the revealed field focused across multiple 200 ms recording polls, with no further input.
      await page.waitForTimeout(650);
      const stopped = await call<{ events: FormEvent[] }>('record.stop');
      const recorded = await call<{ steps: Step[] }>('record.get_steps');
      const draft: Script = { schema: SCRIPT_SCHEMA, app: { name: 'Local recording form' }, steps: recorded.steps };
      const exported = await call<{ json: string }>('script.export', { script: draft });
      const imported = await call<Script>('script.import', { json: exported.json });
      expect(await page.locator('output').textContent()).toBe('finish\ncredential\nfinish\n');
      expect.soft(Number(await field.getAttribute('data-revealed-reads')), 'reads after reveal').toBe(0);
      for (const [name, result] of Object.entries({ stopped, recorded, exported, imported })) {
        expect.soft(JSON.stringify(result).includes(generated), name + ' exposed the revealed value').toBe(false);
      }
      for (const steps of [stopped.events, recorded.steps, imported.steps]) {
        expect.soft(steps.map(step => [step.type, Object.hasOwn(step.params ?? {}, 'value')]))
          .toEqual([['click', false], ['fill', false], ['click', false]]);
      }
    } finally {
      await original?.dispose();
    }
  });

  it('records an edited password field without reading its value getter', async () => {
    async function countReads(record: boolean) {
      await mountPasswordForm();
      const field = page.locator('#credential');
      await field.evaluate(input => {
        const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!;
        let reads = 0;
        Object.defineProperty(input, 'value', {
          configurable: true, set: native.set,
          get() {
            input.dataset.reads = String(++reads);
            return native.get!.call(input);
          },
        });
      });
      if (record) await call('record.start');
      try {
        await field.click();
        await page.keyboard.insertText(randomUUID());
        await page.getByRole('button', { name: 'Finish form' }).click();
      } finally {
        if (record) await call('record.stop');
      }
      expect(await page.locator('output').textContent()).toBe('credential\nfinish\n');
      return Number(await field.getAttribute('data-reads'));
    }

    // Both runs perform the same native gesture with an application that only logs element IDs.
    const controlReads = await countReads(false);
    expect(controlReads, 'the fixture and driver do not read the value').toBe(0);
    expect(await countReads(true), 'recorder added password value getter calls').toBe(controlReads);
  });
});
