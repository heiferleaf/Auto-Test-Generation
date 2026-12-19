import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { _electron, chromium, type BrowserContext, type ElectronApplication, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sourceRoot } from './helpers/independent-rd0305-source';

const title = 'Local draft preview';
const files = ['documents/zeta.txt', 'documents/备注.txt'];
const preview = 'zeta.txt=blue paper | 备注.txt=测试附件';
const draft = `<!doctype html><title>Local draft preview</title>
  <meta http-equiv="Content-Security-Policy" content="connect-src 'none'; form-action 'none'">
  <button id="publish">Publish</button><button id="remove">Remove</button>
  <button id="other-action" aria-label="Proof">Details</button>
  <input id="notes" aria-label="Proof" value="Unchanged">
  <input type="file" id="attachments" aria-label="Proof" hidden multiple>
  <output>Empty</output>
  <script>
    window.actions = {publish: 0, remove: 0, events: [], unexpected: 0};
    const input = document.querySelector('#attachments');
    const preview = document.querySelector('output');
    // Never allow a fallback click to open a system chooser.
    document.addEventListener('click', event => {
      if (!['publish', 'remove'].includes(event.target.id)) {
        event.preventDefault();
        actions.unexpected++;
      }
    }, true);
    for (const name of ['input', 'change']) document.addEventListener(name, event => {
      if (event.target !== input) actions.unexpected++;
    }, true);
    input.oninput = () => actions.events.push('input');
    input.onchange = async () => {
      actions.events.push('change');
      const parts = await Promise.all(Array.from(input.files, async file => file.name + '=' + await file.text()));
      preview.textContent = parts.join(' | ');
    };
    document.querySelector('#publish').onclick = () => actions.publish++;
    document.querySelector('#remove').onclick = () => {
      actions.remove++;
      input.value = '';
      preview.textContent = 'Empty';
    };
  </script>`;

type Receipt = { ok: boolean; error?: string; failedStepId?: string; progress?: Record<string, string> };

const electronPath = process.env.ATG_RENDERED_TEXT_ELECTRON;
for (const engine of ['Chromium', 'Electron']) {
  const enabled = engine === 'Chromium' ? process.env.GENERIC_OBSERVATION_LIVE === '1' : !!electronPath;
  describe.runIf(enabled)('selectFile on an isolated ' + engine + ' draft', () => draftSuite(engine));
}

function draftSuite(engine: string) {
  let profile: string;
  let root: string;
  let context: BrowserContext;
  let app: ElectronApplication;
  let page: Page;
  let target: string;
  let cdpPort: number;
  const mcp = localWorkbench();
  const { call } = mcp;

  beforeAll(async () => {
    profile = await mkdtemp(join(tmpdir(), 'atg-attachment-'));
    root = join(profile, 'specimens');
    await mkdir(join(root, 'documents'), { recursive: true });
    await writeFile(join(root, files[0]), 'blue paper');
    await writeFile(join(root, files[1]), '测试附件');
    if (engine === 'Electron') {
      app = await _electron.launch({
        executablePath: electronPath,
        args: [join(sourceRoot, 'test/helpers/select-file-main.cjs'), '--user-data-dir=' + profile],
      });
      page = await app.firstWindow();
    } else {
      context = await chromium.launchPersistentContext(profile, {
        executablePath: process.env.INDEPENDENT_CHROME_EXE, headless: true, args: ['--remote-debugging-port=0'],
      });
      page = context.pages()[0];
    }
    await page.setContent(draft);
    cdpPort = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    await mcp.start(cdpPort, root);
    const targets = await call<{ type: string; title: string; id: string }[]>('app.list_targets');
    const owned = targets.filter(t => t.type === 'page' && t.title === title);
    expect(owned).toHaveLength(1);
    target = owned[0].id;
  }, 45_000);

  afterAll(async () => {
    try { await mcp.close(); }
    finally {
      try { if (app) await app.close(); else await context?.close(); }
      finally { if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 5 }); }
    }
  }, 30_000);

  beforeEach(async () => {
    await page.goto('about:blank');
    await page.setContent(draft);
  });

  const script = (...steps: object[]) => ({ schema: 'electron-auto-test/step/v2', app: { name: title }, steps });
  const attach = (refs: unknown = files) => ({
    id: 'attach-proof', type: 'selectFile', source: 'agent', target, locator: { css: '#attachments' }, params: { files: refs },
  });
  const click = (id: string) => ({ id, type: 'click', source: 'agent', target, locator: { css: '#' + id } });
  const success = () => script(attach(), {
    id: 'inspect', type: 'waitUntil', source: 'agent', target,
    params: { timeoutMs: 1500, assertion: { kind: 'textContains', locator: { css: 'output' }, value: preview } },
  });
  const optional = (refs: unknown) => script(click('publish'), {
    id: 'optional', type: 'snapshot', source: 'agent', target, children: [attach(refs)],
    control: { kind: 'if', condition: { kind: 'exists', locator: { css: '#absent' } } },
  });

  const evidence = () => page.evaluate(`({
    ...window.actions, count: [...document.querySelectorAll('input[type=file]')].reduce((sum, node) => sum + node.files.length, 0),
    notes: document.querySelector('#notes').value, text: document.querySelector('output').textContent
  })`);
  const empty = { publish: 0, remove: 0, unexpected: 0, events: [], count: 0, notes: 'Unchanged', text: 'Empty' };
  const attached = { ...empty, events: ['input', 'change'], count: 2, text: preview };

  async function cli(body: object) {
    const file = join(profile, 'draft.json');
    await writeFile(file, JSON.stringify(body));
    return new Promise<{ code: number | string; stderr: string }>((resolve, reject) => {
      execFile(process.execPath, ['--import', 'tsx', 'src/cli-main.ts', 'replay', '--script', file, '--port', String(cdpPort)],
        { cwd: sourceRoot, windowsHide: true, timeout: 20_000, env: { ...process.env, ATG_TEST_FILE_ROOT: root } },
        (error, _stdout, stderr) => {
          if (error && (error.killed || typeof error.code !== 'number')) return reject(error);
          resolve({ code: error?.code ?? 0, stderr });
        });
    });
  }

  it('imports, opens, previews in order and removes using public stdio MCP', async () => {
    const body = success();
    const imported = await call('script.import', { json: JSON.stringify(body) });
    expect(imported).toEqual(body);
    expect(await call('script.open', { script: imported })).toMatchObject({ opened: true });
    expect(await evidence()).toEqual(empty);
    const result = await call<Receipt>('actions.execute_steps', { script: imported, includeProgress: true });
    expect.soft(result, result.error).toMatchObject({ ok: true, progress: { 'attach-proof': 'pass', inspect: 'pass' } });
    expect(await evidence()).toEqual(attached);
    const removal = script(click('remove'));
    expect(await call('script.open', { script: removal })).toMatchObject({ opened: true });
    expect(await call('actions.execute_steps', { script: removal })).toMatchObject({ ok: true });
    expect(await evidence()).toEqual({ ...empty, events: attached.events, remove: 1 });
  }, 20_000);

  it('preflights an unselected branch before Publish in public MCP', async () => {
    const body = optional(['documents/missing.txt']);
    expect(await call('script.open', { script: body })).toMatchObject({ opened: true });
    const error = await call<Receipt>('actions.execute_steps', { script: body })
      .then(result => { expect(result.ok).toBe(false); return JSON.stringify(result); }, (cause: Error) => cause.message);
    expect(await evidence()).toEqual(empty);
    expect(error).toContain('attach-proof');
    expect(error).toContain('documents/missing.txt');
    expect(error).not.toContain('atg-attachment-');
  }, 20_000);

  it('opens and exports portable scripts without a configured root, but prevents Publish', async () => {
    const unconfigured = localWorkbench();
    try {
      await unconfigured.start(cdpPort);
      const body = optional(files);
      const imported = await unconfigured.call('script.import', { json: JSON.stringify(body) });
      expect(imported).toEqual(body);
      expect(await unconfigured.call('script.open', { script: imported })).toMatchObject({ opened: true });
      const { json } = await unconfigured.call<{ json: string }>('script.export', { script: imported });
      expect(JSON.parse(json)).toEqual(body);
      const error = await unconfigured.call<Receipt>('actions.execute_steps', { script: imported })
        .then(result => { expect(result.ok).toBe(false); return JSON.stringify(result); }, (cause: Error) => cause.message);
      expect(await evidence()).toEqual(empty);
      expect(error).toContain('attach-proof');
      expect(error).toContain(files[0]);
      expect(error).not.toContain('atg-attachment-');
    } finally {
      await unconfigured.close();
    }
  }, 45_000);

  it('publishes locally once when the same unselected branch has valid references', async () => {
    const body = optional(files);
    expect(await call('script.open', { script: body })).toMatchObject({ opened: true });
    expect(await call('actions.execute_steps', { script: body })).toMatchObject({ ok: true });
    expect(await evidence()).toEqual({ ...empty, publish: 1 });
  }, 20_000);

  it('places one file on a visible single input without changing neighbors with the same name', async () => {
    await page.locator('#attachments').evaluate((input: HTMLInputElement) => {
      input.hidden = false;
      input.multiple = false;
    });
    const body = script(attach([files[0]]));
    expect(await call('script.open', { script: body })).toMatchObject({ opened: true });
    expect(await call('actions.execute_steps', { script: body })).toMatchObject({ ok: true });
    await page.waitForFunction(() => document.querySelector('output')!.textContent !== 'Empty', null, { timeout: 3000 });
    expect(await evidence()).toEqual({ ...attached, count: 1, text: 'zeta.txt=blue paper' });
  }, 20_000);

  async function showAttachments(mode: 'show' | 'showModal', hidden = false) {
    await page.setContent(`<title>Local draft preview</title>
      <meta http-equiv="Content-Security-Policy" content="connect-src 'none'; form-action 'none'">
      <input id="attachments" type="file" aria-label="Proof">
      <dialog><input id="proof" type="file" aria-label="Proof"><button id="publish">Publish</button></dialog>
      <output></output>`);
    await page.evaluate(({ mode, hidden }) => {
      document.getElementById('attachments')!.hidden = hidden;
      const panel = document.querySelector('dialog')!;
      const log = document.querySelector('output')!;
      for (const type of ['input', 'change', 'click']) document.addEventListener(type, event => {
        if (type === 'click') event.preventDefault();
        log.append((event.target as Element).id + ':' + type + '\n');
      }, true);
      panel[mode]();
      new MutationObserver(() => log.append('dialog:toggle\n')).observe(panel, { attributeFilter: ['open'] });
    }, { mode, hidden });
  }

  const attachmentState = () => page.evaluate(async () => {
    const filesAt = (id: string) => Promise.all(Array.from(
      document.querySelector<HTMLInputElement>('#' + id)!.files!, async file => file.name + '=' + await file.text(),
    ));
    return {
      open: document.querySelector('dialog')!.open, modal: !!document.querySelector('dialog:modal'),
      background: await filesAt('attachments'), foreground: await filesAt('proof'),
      events: document.querySelector('output')!.textContent!.split('\n').filter(Boolean),
    };
  });
  const untouched = { open: true, modal: true, background: [], foreground: [], events: [] };
  const background = { css: '#attachments' };
  const dispatched = /已(?:经)?(?:发出|发送|派发|上传|交接|提交|触发)|结果(?:未确认|不确定|未知)|(?:was|already) dispatched|(?:outcome|result).{0,16}(?:unknown|uncertain|unconfirmed)/i;
  async function deliver(locator: { css: string } | { xpath: string }, ref: string, ...next: object[]) {
    const body = script({ ...attach([ref]), locator }, ...next);
    expect(await call('script.open', { script: body })).toMatchObject({ opened: true });
    return call<Receipt>('actions.execute_steps', { script: body, includeProgress: true });
  }

  it.each([false, true])('blocks background file delivery under a modal (hidden=%s) before Publish', async hidden => {
    await showAttachments('showModal', hidden);
    expect(await attachmentState()).toEqual(untouched);
    const result = await deliver(background, files[0], click('publish'));
    expect.soft(await attachmentState()).toEqual(untouched);
    expect(result).toMatchObject({
      ok: false, failedStepId: 'attach-proof', progress: { 'attach-proof': 'fail' },
      error: expect.stringMatching(/模态|弹窗|弹框|对话框|弹出窗口|modal|dialog/i),
    });
    expect(result.error).not.toMatch(dispatched);
    expect(result.progress?.publish).not.toBe('pass');
  }, 20_000);

  it.each([
    { css: 'input[aria-label="Proof"]' },
    { xpath: '//input[@aria-label="Proof"]' },
  ])('delivers to the modal only for %j, then restores the background after close', async locator => {
    await showAttachments('showModal');
    const result = await deliver(locator, files[1]);
    expect(result, result.error).toMatchObject({ ok: true });
    const front = { ...untouched, foreground: ['备注.txt=测试附件'], events: ['proof:input', 'proof:change'] };
    expect(await attachmentState()).toEqual(front);
    await page.locator('dialog').evaluate(dialog => (dialog as HTMLDialogElement).close());
    expect(await deliver(background, files[0])).toMatchObject({ ok: true });
    expect(await attachmentState()).toEqual({
      ...front, open: false, modal: false, background: ['zeta.txt=blue paper'],
      events: [...front.events, 'dialog:toggle', 'attachments:input', 'attachments:change'],
    });
  }, 20_000);

  it('allows actual background file delivery alongside a non-modal panel', async () => {
    await showAttachments('show');
    expect(await deliver(background, files[0])).toMatchObject({ ok: true });
    expect(await attachmentState()).toEqual({
      ...untouched, modal: false, background: ['zeta.txt=blue paper'], events: ['attachments:input', 'attachments:change'],
    });
  }, 20_000);

  it.each([
    { scenario: 'ambiguous', css: 'input[type=file]' },
    { scenario: 'disabled', css: '#attachments' },
    { scenario: 'disabled fieldset', css: '#attachments' },
    { scenario: 'single file only', css: '#attachments' },
    { scenario: 'button', css: '#other-action' },
    { scenario: 'ordinary text field', css: '#notes' },
    { scenario: 'absent', css: '#missing' },
  ])('rejects $scenario without touching any control or clicking Publish', async ({ scenario, css }) => {
    await page.locator('#attachments').evaluate((input: HTMLInputElement, scenario) => {
      input.hidden = false;
      if (scenario === 'ambiguous') {
        const duplicate = input.cloneNode() as HTMLInputElement;
        duplicate.id = 'duplicate';
        input.after(duplicate);
      }
      if (scenario === 'disabled') input.disabled = true;
      if (scenario === 'disabled fieldset') {
        const group = document.createElement('fieldset');
        group.disabled = true;
        input.after(group);
        group.append(input);
      }
      if (scenario === 'single file only') input.multiple = false;
    }, scenario);
    const refs = scenario === 'single file only' ? files : [files[0]];
    const body = script({ ...attach(refs), locator: { css } }, click('publish'));
    expect(await call('script.open', { script: body })).toMatchObject({ opened: true });
    const result = await call<Receipt>('actions.execute_steps', { script: body, includeProgress: true });
    expect(await evidence()).toEqual(empty);
    expect(result).toMatchObject({ ok: false, failedStepId: 'attach-proof', progress: { 'attach-proof': 'fail' } });
    expect(result.error).toBeTruthy();
    expect(result.error).not.toContain('atg-attachment-');
  }, 20_000);

  it('does not resend an attachment after a failed business postcondition', async () => {
    const body = script({
      ...attach(), expect: { kind: 'textContains', locator: { css: 'output' }, value: 'Approved' },
    }, click('publish'));
    expect(await call('script.open', { script: body })).toMatchObject({ opened: true });
    const result = await call<Receipt>('actions.execute_steps', { script: body, includeProgress: true });
    expect.soft(result).toMatchObject({ ok: false, failedStepId: 'attach-proof', progress: { 'attach-proof': 'fail' } });
    await page.waitForFunction(() => document.querySelector('output')!.textContent !== 'Empty', null, { timeout: 3000 });
    expect(await evidence()).toEqual(attached);
  }, 20_000);

  it('delivers the same ordered payload through the production CLI', async () => {
    const result = await cli(success());
    expect.soft(result.code, result.stderr).toBe(0);
    expect(await evidence()).toEqual(attached);
  }, 25_000);

  it('CLI reports a missing reference and sends no prior action', async () => {
    const result = await cli(optional(['documents/missing.txt']));
    expect(await evidence()).toEqual(empty);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('attach-proof');
    expect(result.stderr).toContain('documents/missing.txt');
    expect(result.stderr).not.toContain('atg-attachment-');
  }, 25_000);
}

function localWorkbench() {
  const client = new Client({ name: 'local-draft', version: '1' });
  let ownsWorkbench = false;
  async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { type: string; text?: string }[]).find(item => item.type === 'text')?.text;
    if (result.isError || !text) throw new Error(name + ': ' + text);
    return JSON.parse(text) as T;
  }
  return {
    call,
    async start(cdpPort: number, root?: string) {
      await client.connect(new StdioClientTransport({
        command: process.execPath, cwd: sourceRoot, args: ['--import', 'tsx', 'src/mcp/main.ts'],
        env: root ? { ATG_TEST_FILE_ROOT: root } : {},
      }));
      const reservation = createServer();
      await new Promise<void>((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
      const port = (reservation.address() as AddressInfo).port;
      await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
      const wb = await call<{ reused: boolean; url: string }>('workbench.start', { port, cdpPort });
      ownsWorkbench = !wb.reused;
      expect(ownsWorkbench).toBe(true);
      expect(Number(new URL(wb.url).port)).toBe(port);
      await call('app.connect', { port: cdpPort });
    },
    async close() {
      try { if (ownsWorkbench) await call('workbench.stop'); }
      finally { await client.close(); }
    },
  };
}
