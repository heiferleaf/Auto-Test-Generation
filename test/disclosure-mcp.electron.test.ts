import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { _electron, type ElectronApplication, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SerializedNode, TargetInfo } from '../src/cdp/adapter';
import { SCRIPT_SCHEMA, type Locator, type Script, type Step } from '../src/types/step';
import { sourceRoot } from './helpers/independent-rd0305-source';

const root = fileURLToPath(new URL('../', import.meta.url));
const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const title = 'Order disclosures';
const receipt = 'Carrier accepted parcel 4302';

// These scripts run inside the fixture's real Electron webview through its embedder.
const rawGuestHelp = `
  document.querySelector('main').innerHTML = '<details><summary data-testid="shipping" style="position:relative;display:block;width:320px;height:60px">Shipping<button aria-label="Help" style="position:absolute;left:110px;top:10px;width:100px;height:40px;margin:0"></button></summary></details><output></output>';
  const heading = document.querySelector('summary');
  const help = heading.querySelector('button');
  const output = document.querySelector('output');
  help.onpointerdown = () => output.append('Help pressed\\n');
  help.onclick = () => output.append('Help clicked\\n');
  heading.parentElement.ontoggle = () => output.append('Opened\\n');
  const box = heading.getBoundingClientRect();
  document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === help;
`;

const rawGuestReorder = `
  document.querySelector('main').innerHTML = '<div style="height:90px"></div><section><details><summary>Ship today</summary></details><details><summary>Delete order</summary></details></section><output></output>';
  const section = document.querySelector('section');
  for (const heading of section.querySelectorAll('summary')) {
    for (const type of ['pointerdown', 'click']) heading.addEventListener(type, () => {
      document.querySelector('output').append(heading.textContent + ' ' + type + '\\n');
    });
  }
  section.querySelector('summary').addEventListener('mouseenter', () => section.prepend(section.lastElementChild), { once: true });
`;
const rawGuestState = `({
  order: [...document.querySelectorAll('summary')].map(node => node.textContent),
  events: document.querySelector('output').textContent,
  open: [...document.querySelectorAll('details[open] summary')].map(node => node.textContent)
})`;

describe.runIf(!!executablePath)('native disclosure through public MCP in Electron', () => {
  const client = new Client({ name: 'disclosure-contract', version: '1' });
  let app: ElectronApplication;
  let page: Page;
  let profile: string;
  let cdpPort: number;
  let targetId: string;
  let ownsWorkbench = false;

  async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await client.callTool({ name, arguments: args });
    const block = (result.content as { type: string; text?: string }[]).find(item => item.type === 'text');
    if (result.isError || !block?.text) throw new Error(name + ': ' + (block?.text ?? 'missing response'));
    return JSON.parse(block.text) as T;
  }

  beforeAll(async () => {
    profile = await mkdtemp(join(tmpdir(), 'disclosure-contract-'));
    app = await _electron.launch({ executablePath, args: [
      join(root, 'test/fixtures/scoped-click/main.cjs'), '--force-device-scale-factor=1', '--user-data-dir=' + profile,
    ] });
    page = await app.firstWindow();
    await page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    await page.evaluate(title => { document.title = title; }, title);
    cdpPort = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    await client.connect(new StdioClientTransport({
      cwd: sourceRoot, command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'],
    }));
    const reservation = createServer();
    await new Promise<void>((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = (reservation.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const workbench = await call<{ url: string; reused: boolean }>('workbench.start', { port, cdpPort });
    ownsWorkbench = !workbench.reused;
    expect(ownsWorkbench).toBe(true);
    expect(Number(new URL(workbench.url).port)).toBe(port);
    await call('app.connect', { port: cdpPort });
    const matches = (await call<TargetInfo[]>('app.list_targets')).filter(target => target.title === title && target.type === 'page');
    expect(matches).toHaveLength(1);
    targetId = matches[0].id;
  }, 45_000);

  afterAll(async () => {
    try {
      if (ownsWorkbench) await call('workbench.stop');
    } finally {
      try { await client.close(); }
      finally {
        try { await app?.close(); }
        finally { if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 4 }); }
      }
    }
  }, 30_000);

  async function mount(shadow: boolean) {
    // Navigation installs a fresh document and recording environment for each case.
    await page.reload();
    await page.setContent('<title>' + title + '</title><main></main><output></output>');
    await page.evaluate(({ shadow, receipt }) => {
      const host = document.querySelector('main')!;
      const container = shadow ? host.attachShadow({ mode: 'open' }) : host;
      container.innerHTML = '<button>Current order</button><details><summary><span>Archived order</span></summary></details>' +
        '<details><p>Contents</p><summary><strong>Current order</strong></summary><p>' + receipt + '</p>' +
        '<summary>Supplementary note</summary><div><summary>Nested note</summary></div></details>' +
        '<summary>Static note</summary><summary>Read guide</summary>';
      const trace = document.querySelector('output')!;
      container.querySelector('button')!.onclick = () => trace.append('Wrong button clicked\n');
      for (const detail of container.querySelectorAll('details')) {
        detail.addEventListener('toggle', () => {
          trace.append(detail.querySelector('summary')!.textContent + (detail.open ? ' opened\n' : ' closed\n'));
        });
      }
      const guide = Array.from(container.querySelectorAll('summary')).find(node => node.textContent === 'Read guide')!;
      guide.onclick = () => trace.append('Guide read\n');
    }, { shadow, receipt });
  }

  const snapshot = () => call<SerializedNode[]>('page.snapshot', { targetId });
  const trace = () => page.locator('output').textContent();
  const expectTrace = (expected: string) => vi.waitFor(async () => expect(await trace()).toBe(expected));
  const opened = 'Current order opened\n';
  const roundTrip = opened + 'Current order closed\n';

  async function run(steps: Step[]) {
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: title }, steps };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    return call<{ ok: boolean; error?: string }>('actions.execute_steps', { script });
  }

  function observedLocator(node: SerializedNode): Locator {
    // Prefer a published role/name when available, otherwise bind the observed tag and exact title.
    return node.role && node.name ? { role: node.role, name: node.name } :
      { css: node.tag, text: node.text, textExact: true };
  }

  async function guest<T>(source: string): Promise<T> {
    return page.evaluate(source => {
      const view = document.querySelector<HTMLElement & { executeJavaScript: (code: string) => Promise<T> }>('webview')!;
      return view.executeJavaScript(source);
    }, source);
  }

  async function freshGuest(): Promise<string> {
    await page.reload();
    await page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    await call('app.connect', { port: cdpPort });
    const guests = (await call<TargetInfo[]>('app.list_targets')).filter(target => target.type === 'webview' && target.title === 'Scoped guest ledger');
    expect(guests).toHaveLength(1);
    return guests[0].id;
  }

  async function mountRewritingOrderForm() {
    await page.reload();
    const secondForm = '<!doctype html><title>' + title + '</title>' +
      '<details><summary>Pickup details</summary></details><details><summary>Delivery details</summary></details><output></output>';
    await page.evaluate(({ title, secondForm }) => {
      document.title = title;
      document.body.innerHTML = '<details><summary>Pickup details</summary></details><button>Change order</button><output></output>';
      document.querySelector('summary')!.onclick = () => document.querySelector('output')!.append('Pickup\n');
      document.querySelector('button')!.onclick = () => {
        document.open();
        document.write(secondForm);
        document.close();
        for (const summary of document.querySelectorAll('summary')) {
          summary.onclick = () => document.querySelector('output')!.append(summary.textContent + '\n');
        }
      };
    }, { title, secondForm });
  }

  it('captures a new recording after the order form rewrites its document in the same window', async () => {
    await mountRewritingOrderForm();
    const originalWindow = await page.evaluateHandle(() => window);
    try {
      await call('record.start');
      try { await page.getByText('Pickup details', { exact: true }).click(); }
      finally { await call('record.stop'); }
      expect(await trace()).toBe('Pickup\n');
      const first = await call<Pick<Script, 'steps'>>('record.get_steps');
      expect(first.steps.map(step => [step.type, step.source])).toEqual([['click', 'recorded']]);

      // The application's button replaces the document between recording sessions.
      await page.getByRole('button', { name: 'Change order' }).click();
      expect(await page.evaluate(original => original === window, originalWindow)).toBe(true);
      const targets = await call<TargetInfo[]>('app.list_targets');
      expect(targets.filter(entry => entry.type === 'page' && entry.title === title).map(entry => entry.id))
        .toEqual([targetId]);
      expect(await trace()).toBe('');
      await call('record.start');
      try { await page.getByText('Delivery details', { exact: true }).click(); }
      finally { await call('record.stop'); }
      expect(await trace()).toBe('Delivery details\n');
      expect(await page.locator('details[open] summary').allTextContents()).toEqual(['Delivery details']);

      const second = await call<Pick<Script, 'steps'>>('record.get_steps');
      expect.soft(second.steps.map(step => [step.type, step.source]), 'only the new click is recorded')
        .toEqual([['click', 'recorded']]);
      const draft: Script = { schema: SCRIPT_SCHEMA, app: { name: title }, steps: second.steps };
      const { json } = await call<{ json: string }>('script.export', { script: draft });
      const imported = await call<Script>('script.import', { json });
      expect(await call('script.open', { script: imported })).toMatchObject({ opened: true });
      const replay = await call<{ ok: boolean; error?: string }>('actions.execute_steps', { script: imported });
      expect.soft(replay.ok, replay.error).toBe(true);
      expect.soft(await trace(), 'replay adds one Delivery click and leaves Pickup untouched')
        .toBe('Delivery details\nDelivery details\n');
      expect(await page.locator('details[open]').count()).toBe(0);
    } finally {
      await originalWindow.dispose();
    }
  }, 30_000);

  it('continues recording through the order form rewrite in one active session', async () => {
    await mountRewritingOrderForm();
    const originalWindow = await page.evaluateHandle(() => window);
    try {
      await call('record.start');
      try {
        await page.getByText('Pickup details', { exact: true }).click();
        expect(await trace()).toBe('Pickup\n');
        await page.getByRole('button', { name: 'Change order' }).click();
        expect(await page.evaluate(original => original === window, originalWindow)).toBe(true);
        await page.getByText('Delivery details', { exact: true }).click();
      } finally {
        await call('record.stop');
      }
      expect(await trace()).toBe('Delivery details\n');
      expect(await page.locator('details[open] summary').allTextContents()).toEqual(['Delivery details']);
      const { steps } = await call<Pick<Script, 'steps'>>('record.get_steps');
      expect.soft(steps.map(step => [step.type, step.source]))
        .toEqual([['click', 'recorded'], ['click', 'recorded'], ['click', 'recorded']]);

      await mountRewritingOrderForm();
      const replay = await run(steps);
      expect.soft(replay.ok, replay.error).toBe(true);
      expect.soft(await trace(), 'Delivery is clicked once after the replay changes the order').toBe('Delivery details\n');
      expect(await page.locator('details[open] summary').allTextContents()).toEqual(['Delivery details']);
    } finally {
      await originalWindow.dispose();
    }
  }, 30_000);

  async function resetGiftWrapForm() {
    // Each recording and replay starts a new document, as when reopening the order form.
    await page.reload();
    await page.evaluate(() => {
      document.body.innerHTML = '<details><summary>Order options <label for="extras">Gift wrap</label></summary></details>' +
        '<input id="extras" type="checkbox"><output></output>';
    });
  }

  it('keeps a label inside the summary independent when its external checkbox receives the forwarded click', async () => {
    async function mountLabel() {
      await resetGiftWrapForm();
      await page.evaluate(() => {
        const output = document.querySelector('output')!;
        document.querySelector('details')!.ontoggle = () => output.append('Disclosure toggled\n');
        document.querySelector('input')!.onchange = () => output.append('Gift wrap changed\n');
      });
    }
    async function expectGiftWrap() {
      expect(await page.locator('input').isChecked()).toBe(true);
      expect(await page.locator('details[open]').count()).toBe(0);
      expect(await trace()).toBe('Gift wrap changed\n');
    }

    await mountLabel();
    await call('record.start');
    try { await page.locator('label').click(); }
    finally { await call('record.stop'); }
    await expectGiftWrap();
    const { steps } = await call<Pick<Script, 'steps'>>('record.get_steps');
    const draft: Script = { schema: SCRIPT_SCHEMA, app: { name: title }, steps };
    const { json } = await call<{ json: string }>('script.export', { script: draft });
    await mountLabel();
    const imported = await call<Script>('script.import', { json });
    expect(await call('script.open', { script: imported })).toMatchObject({ opened: true });
    expect(await call('actions.execute_steps', { script: imported })).toMatchObject({ ok: true });
    await expectGiftWrap();
    expect(steps.map(step => [step.type, step.source])).toEqual([['click', 'recorded']]);
  }, 30_000);

  it('preserves the label handler and a later direct checkbox click when replaying the exported recording', async () => {
    async function mount() {
      await resetGiftWrapForm();
      await page.evaluate(() => {
        const log = document.querySelector('output')!;
        const checkbox = document.querySelector('input')!;
        document.querySelector('label')!.onclick = () => log.append('Label acknowledged\n');
        checkbox.onchange = () => log.append(checkbox.checked ? 'Gift wrap on\n' : 'Gift wrap off\n');
        document.querySelector('details')!.ontoggle = () => log.append('Disclosure toggled\n');
      });
    }

    const labelEffect = 'Label acknowledged\nGift wrap on\n';
    const bothEffects = labelEffect + 'Gift wrap off\n';
    await mount();
    await call('record.start');
    try {
      await page.locator('label').click();
      expect(await trace()).toBe(labelEffect);
      expect(await page.locator('input').isChecked()).toBe(true);
      await page.locator('input').click();
    } finally {
      await call('record.stop');
    }
    expect(await trace()).toBe(bothEffects);
    expect(await page.locator('input').isChecked()).toBe(false);
    expect(await page.locator('details[open]').count()).toBe(0);
    const { steps } = await call<Pick<Script, 'steps'>>('record.get_steps');
    const original: Script = { schema: SCRIPT_SCHEMA, app: { name: title }, steps };
    const { json } = await call<{ json: string }>('script.export', { script: original });
    await mount();
    const imported = await call<Script>('script.import', { json });
    expect(await call('script.open', { script: imported })).toMatchObject({ opened: true });
    expect(await call('actions.execute_steps', { script: imported })).toMatchObject({ ok: true });
    expect.soft(await trace(), 'replayed application events').toBe(bothEffects);
    expect.soft(await page.locator('input').isChecked()).toBe(false);
    expect.soft(await page.locator('details[open]').count()).toBe(0);
    expect(steps.map(step => step.type)).toEqual(['click', 'click']);
  }, 30_000);

  it('opens the disclosure selected by a slotted caption without pressing its centered Help button', async () => {
    await page.setContent('<main><span><strong>Slotted caption</strong></span></main><output></output>');
    const geometry = await page.evaluate(() => {
      const host = document.querySelector('main')!;
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<style>summary{position:relative;width:320px;height:60px;display:block}' +
        'button{position:absolute;left:110px;top:10px;width:100px;height:40px}</style>' +
        '<details><summary><slot></slot><button aria-label="Help"></button></summary></details>';
      const caption = document.querySelector('strong')!;
      caption.style.cssText = 'display:block;width:320px;height:60px';
      const button = shadow.querySelector('button')!;
      const output = document.querySelector('output')!;
      button.onpointerdown = () => output.append('Help pressed\n');
      button.onclick = () => output.append('Help clicked\n');
      shadow.querySelector('details')!.ontoggle = () => output.append('Opened\n');
      const rect = caption.getBoundingClientRect();
      return { centerHitsHelp: shadow.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === button,
        nestedCaption: !caption.assignedSlot && !!caption.parentElement!.assignedSlot };
    });
    expect(geometry).toEqual({ centerHitsHelp: true, nestedCaption: true });
    const result = await run([{ id: 'open-caption', type: 'click', target: targetId, source: 'agent',
      locator: { text: 'Slotted caption', textExact: true } }]);
    expect(result.ok, result.error).toBe(true);
    await expectTrace('Opened\n');
    expect(await page.locator('details[open]').count()).toBe(1);
  }, 30_000);

  it.each([{ xpath: '//summary' }, { testId: 'shipping' }])('opens a webview disclosure without pressing Help with %j', async locator => {
    const target = await freshGuest();
    const centerHitsHelp = await guest<boolean>(rawGuestHelp);
    expect(centerHitsHelp).toBe(true);
    const result = await run([{ id: 'open-shipping', type: 'click', target, source: 'agent', locator }]);
    expect(result.ok, result.error).toBe(true);
    expect.soft(await guest('document.querySelector("details").open')).toBe(true);
    await vi.waitFor(async () => expect(await guest('document.querySelector("output").textContent')).toBe('Opened\n'));
  }, 30_000);

  it('preserves the recorded shipping target when hovering moves Delete order into its former position', async () => {
    const target = await freshGuest();
    await guest(rawGuestReorder);
    const result = await run([{ id: 'ship-order', type: 'click', source: 'recorded', target,
      locator: { css: 'html > body > main > section > details:nth-of-type(1) > summary', name: 'Ship today' } }]);
    const observed = await guest<{ order: string[]; events: string; open: string[] }>(rawGuestState);
    expect(observed.order).toEqual(['Delete order', 'Ship today']);
    expect(observed.events).toBe(result.ok ? 'Ship today pointerdown\nShip today click\n' : '');
    expect(observed.open).toEqual(result.ok ? ['Ship today'] : []);
  }, 30_000);

  for (const shadow of [false, true]) {
    describe(shadow ? 'open shadow root' : 'document', () => {
      it('opens the observed disclosure, reads its contents and closes it', async () => {
        await mount(shadow);
        const nodes = await snapshot();
        const summaries = nodes.filter(node => node.visible && node.tag === 'summary');
        expect(summaries.map(node => node.text ?? node.name), 'observable summary actions in the closed view')
          .toEqual(['Archived order', 'Current order', 'Read guide']);
        expect(await trace()).toBe('');
        const current = summaries.find(node => (node.text ?? node.name) === 'Current order')!;
        const locator = observedLocator(current);
        const click = (id: string): Step => ({ id, type: 'click', target: targetId, source: 'agent', locator });
        const read: Step = { id: 'read-receipt', type: 'assert', target: targetId, source: 'agent',
          expect: { kind: 'textContains', value: receipt } };
        const result = await run([click('open'), read, click('close')]);
        expect(result.ok, result.error).toBe(true);
        await expectTrace(roundTrip);
        expect(await page.locator('details[open]').count()).toBe(0);
        expect(await run([read])).toMatchObject({ ok: false });
        expect(await trace()).toBe(roundTrip);
      }, 30_000);

      it('keeps a separate summary click handler and omits visible static summaries', async () => {
        await mount(shadow);
        await page.locator('strong').click();
        await expectTrace(opened);
        const nodes = await snapshot();
        const summaries = nodes.filter(node => node.visible && node.tag === 'summary');
        expect(summaries.map(node => node.text ?? node.name)).toEqual(['Archived order', 'Current order', 'Read guide']);
        const guide = summaries.find(node => (node.text ?? node.name) === 'Read guide')!;
        const result = await run([{ id: 'read-guide', type: 'click', source: 'agent', target: targetId, locator: observedLocator(guide) }]);
        expect(result.ok, result.error).toBe(true);
        expect(await trace()).toBe(opened + 'Guide read\n');
      }, 30_000);

      it('records one title click and replays the exported draft with the same application effect', async () => {
        await mount(shadow);
        await call('record.start');
        try {
          await page.locator('summary strong').click();
          await expectTrace(opened);
          // These three visible summaries belong to no native action. Actual clicks leave the disclosure open.
          for (const text of ['Supplementary note', 'Nested note', 'Static note']) {
            await page.getByText(text, { exact: true }).click();
          }
        } finally {
          await call('record.stop');
        }
        expect(await trace()).toBe(opened);
        const { steps } = await call<Pick<Script, 'steps'>>('record.get_steps');
        expect(steps.map(step => [step.type, step.source])).toEqual([['click', 'recorded']]);
        const draft: Script = { schema: SCRIPT_SCHEMA, app: { name: title }, steps };
        const { json } = await call<{ json: string }>('script.export', { script: draft });
        await mount(shadow);
        const imported = await call<Script>('script.import', { json });
        expect(imported.steps).toEqual(steps);
        expect(await call('script.open', { script: imported })).toMatchObject({ opened: true });
        expect(await call('actions.execute_steps', { script: imported })).toMatchObject({ ok: true });
        await expectTrace(opened);
        expect(await page.locator('details[open] > summary').first().textContent()).toBe('Current order');
      }, 30_000);
    });
  }
});
