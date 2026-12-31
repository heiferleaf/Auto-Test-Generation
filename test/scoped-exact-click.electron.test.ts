import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer as createHttpServer, type Server } from 'node:http';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { _electron, type ElectronApplication, type Page } from 'playwright';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { SerializedNode } from '../src/cdp/adapter';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { SCRIPT_SCHEMA, type Locator, type Step } from '../src/types/step';
import { sourceRoot } from './helpers/independent-rd0305-source';

const root = fileURLToPath(new URL('../', import.meta.url));
const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const exact: Locator = { css: 'section button', text: 'Cobalt', textExact: true };
const none = { first: 0, second: 0, outside: 0 };
type Surface = 'page' | 'webview' | 'frame';
type Guest = HTMLElement & { executeJavaScript: (source: string) => Promise<unknown> };
type Target = { id: string; type: string; title: string };

async function closeDiscoveryEndpoint(endpoint?: Server) {
  if (!endpoint?.listening) return;
  const closed = new Promise<void>((resolve, reject) => endpoint.close(error => error ? reject(error) : resolve()));
  // Stop accepting connections first, then release even a client which connected without sending HTTP headers.
  endpoint.closeAllConnections();
  await closed;
}

it('releases the private discovery endpoint with an outstanding TCP preconnection', async () => {
  const server = createHttpServer();
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const accepted = once(server, 'connection');
  const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
  try {
    await accepted;
    const peerClosed = once(socket, 'close', { signal: AbortSignal.timeout(2000) });
    await Promise.all([peerClosed, closeDiscoveryEndpoint(server)]);
    expect(server.listening).toBe(false);
  } finally {
    socket.destroy();
    await closeDiscoveryEndpoint(server);
  }
});

describe.runIf(!!executablePath)('scoped exact clicks through public MCP in Electron', () => {
  const client = new Client({ name: 'ledger-regression', version: '1' });
  const targets: Record<Surface, string> = { page: '', webview: '', frame: '' };
  let app: ElectronApplication;
  let page: Page;
  let profile: string;
  let workbenchOwned = false;
  let rpc: RpcClient;
  let fallbackEndpoint: Server | undefined;
  let port: number;

  async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const reply = await client.callTool({ name, arguments: args });
    const message = (reply.content as { type: string; text: string }[]).find(part => part.type === 'text')?.text;
    if (reply.isError || !message) throw new Error(name + ': ' + message);
    return JSON.parse(message) as T;
  }

  // Read and arrange the independent fixture through Electron, apart from the MCP being tested.
  async function inspect<T>(surface: Surface, source: string): Promise<T> {
    if (surface === 'frame') return page.frame({ name: 'fallback-ledger' })!.evaluate(source);
    return page.evaluate(async ({ surface, source }) => surface === 'page'
      ? (0, eval)(source) : (document.querySelector('webview') as Guest).executeJavaScript(source), { surface, source });
  }

  beforeAll(async () => {
    profile = await mkdtemp(join(tmpdir(), 'ledger-electron-'));
    app = await _electron.launch({ executablePath, args: [
      join(root, 'test/fixtures/scoped-click/main.cjs'), '--force-device-scale-factor=1', '--user-data-dir=' + profile,
    ] });
    page = await app.firstWindow();
    await page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    const raw = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json() as Target[];
    await client.connect(new StdioClientTransport({
      command: process.execPath, cwd: sourceRoot, args: ['--import', 'tsx', 'src/mcp/main.ts'],
    }));
    const reservation = createServer();
    await new Promise<void>((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
    const wbPort = (reservation.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(err => err ? reject(err) : resolve()));
    const wb = await call<{ url: string; reused: boolean }>('workbench.start', { port: wbPort, cdpPort: port });
    workbenchOwned = !wb.reused;
    expect(workbenchOwned).toBe(true);
    rpc = new RpcClient(httpToKernelWs(wb.url), { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    await call('app.connect', { port });
    const listed = await call<Target[]>('app.list_targets', {});
    for (const [surface, title] of Object.entries({ page: 'Scoped ledger', webview: 'Scoped guest ledger' })) {
      const hits = raw.filter(t => t.title === title);
      expect(hits, JSON.stringify(raw)).toHaveLength(1);
      expect(hits[0].type).toBe(surface);
      expect(listed).toContainEqual(expect.objectContaining({ id: hits[0].id, type: surface }));
      targets[surface as Surface] = hits[0].id;
    }
  }, 45_000);

  afterAll(async () => {
    // Close the observers and workbench before its discovery endpoint; still release later resources on an error.
    const cleanup = [
      () => rpc?.close(),
      () => workbenchOwned ? call('workbench.stop', {}) : undefined,
      () => client.close(),
      () => closeDiscoveryEndpoint(fallbackEndpoint),
      async () => {
        await app?.close();
        if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 4 });
      },
    ];
    const failures = [];
    for (const close of cleanup) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Scoped ledger fixture cleanup failed');
  }, 30_000);

  async function replay(surface: Surface, ...steps: Step[]) {
    const script = { schema: SCRIPT_SCHEMA, app: { name: 'Scoped ledger' }, steps: steps.map(step => ({ ...step, target: targets[surface] })) };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    return call<{ ok: boolean; error?: string; failedStepId?: string }>('actions.execute_steps', { script });
  }

  it.each(['', ' \t '])('an invalid explicit starting step %j sends no input', async fromStepId => {
    await inspect('page', "reset('normal')");
    const script = { schema: SCRIPT_SCHEMA, app: { name: 'Scoped ledger' }, steps: [
      { id: 'post-payment', type: 'click', source: 'agent', target: targets.page, locator: { css: '#first' } },
    ] };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    const result = await call<{ ok: boolean }>('actions.execute_steps', { script, fromStepId })
      .catch((error: Error) => {
        expect(error.message).toMatch(/fromStepId|起点/);
        return { ok: false };
      });
    expect.soft(await inspect('page', 'window.counts')).toEqual(none);
    expect.soft(await inspect('page', 'window.presses')).toEqual(none);
    expect(result.ok).toBe(false);
  });

  it('lists a new native guest alongside an accessible blank iframe without a one-second stall', async () => {
    await inspect('page', "reset('normal')");
    await inspect('webview', "reset('normal')");
    try {
      await page.evaluate(async () => {
        const blank = document.createElement('iframe');
        blank.id = 'draft-ledger';
        document.querySelector('webview')!.before(blank);
        const button = blank.contentDocument!.createElement('button');
        button.textContent = 'Save draft';
        button.dataset.clicks = '0';
        button.addEventListener('click', event => {
          if (event.isTrusted) button.dataset.clicks = String(Number(button.dataset.clicks) + 1);
        });
        blank.contentDocument!.body.append(button);
        const guest = document.createElement('webview') as Guest;
        guest.id = 'delivery-ledger';
        guest.style.cssText = 'position:fixed;right:20px;top:20px;width:350px;height:180px';
        const ready = new Promise<void>(resolve => guest.addEventListener('dom-ready', () => resolve(), { once: true }));
        guest.setAttribute('src', 'ledger.html?delivery');
        document.body.append(guest);
        await ready;
        await guest.executeJavaScript("document.querySelector('#first').textContent = 'Send delivery'");
      });
      const native = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json() as Array<Target & { url: string }>;
      const delivery = native.filter(t => t.type === 'webview' && t.url.endsWith('?delivery'));
      expect(delivery).toHaveLength(1);
      const started = performance.now();
      const list = await call<Target[]>('app.list_targets', {});
      expect.soft(performance.now() - started, 'one refresh with both documents ready').toBeLessThan(1000);
      const children = list.filter(t => t.type === 'webview');
      expect(children).toHaveLength(3);
      expect(children.map(t => t.id)).toEqual(expect.arrayContaining([targets.webview, delivery[0].id]));
      const draft = children.filter(t => t.id !== targets.webview && t.id !== delivery[0].id);
      expect(draft).toHaveLength(1);
      const steps: Step[] = [];
      for (const [target, name] of [[draft[0].id, 'Save draft'], [delivery[0].id, 'Send delivery']]) {
        const nodes = await call<SerializedNode[]>('page.snapshot', { targetId: target });
        const locator = { role: 'button', name };
        expect(nodes).toContainEqual(expect.objectContaining({ ...locator, visible: true }));
        steps.push({ id: 'ledger-' + steps.length, type: 'click', source: 'agent', target, locator });
      }
      const script = { schema: SCRIPT_SCHEMA, app: { name: 'Scoped ledger' }, steps };
      expect(await call('script.open', { script })).toMatchObject({ opened: true });
      const result = await call('actions.execute_steps', { script });
      expect.soft(await page.frameLocator('#draft-ledger').locator('button').getAttribute('data-clicks')).toBe('1');
      const sent = await page.locator('#delivery-ledger').evaluate(el => (el as Guest).executeJavaScript('window.counts'));
      expect.soft(sent).toEqual({ ...none, first: 1 });
      expect.soft(await inspect('webview', 'window.counts')).toEqual(none);
      expect.soft(await inspect('page', 'window.counts')).toEqual(none);
      expect(result).toMatchObject({ ok: true });
    } finally {
      await page.evaluate(() => {
        document.getElementById('delivery-ledger')?.remove();
        document.getElementById('draft-ledger')?.remove();
      });
    }
  }, 30_000);

  it.each(['confirm-receipt', ' approve '])('resumes at %j after a retired guest without reposting the payment', async receiptId => {
    await inspect('page', "reset('normal')");
    await inspect('webview', "reset('normal')");
    await page.evaluate(() => new Promise<void>(resolve => {
      const retired = document.createElement('webview');
      retired.id = 'retired-guest';
      retired.addEventListener('dom-ready', () => resolve(), { once: true });
      retired.setAttribute('src', new URL('ledger.html?retired', location.href).href);
      document.body.append(retired);
    }));
    const native = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json() as Array<Target & { url: string }>;
    const retired = native.filter(t => t.type === 'webview' && t.url.endsWith('?retired'));
    expect(retired).toHaveLength(1);
    const oldId = retired[0].id;
    expect(await call<Target[]>('app.list_targets', {})).toContainEqual(expect.objectContaining({ id: oldId, type: 'webview' }));
    await page.locator('#retired-guest').evaluate(node => node.remove());
    await vi.waitFor(async () => {
      const current = await call<Target[]>('app.list_targets', {});
      expect(current.filter(t => t.type === 'webview').map(t => t.id)).toEqual([targets.webview]);
    });

    const payment: Step = { id: 'approve', type: 'click', source: 'agent', locator: { css: '#first' }, target: targets.page };
    const receipt: Step = { id: receiptId, type: 'click', source: 'agent', locator: { css: '#second' }, target: oldId };
    const optional: Step = {
      id: 'optional-routing', type: 'snapshot', source: 'agent', target: targets.page,
      control: { kind: 'if', condition: { kind: 'exists', locator: { css: '#exceptional-case' } } },
      children: [{ ...receipt, id: 'unselected-guest-click' }],
    };
    const finish: Step = { ...payment, id: 'finish', locator: { css: '#outside' } };
    const script = { schema: SCRIPT_SCHEMA, app: { name: 'Scoped ledger' }, steps: [payment, receipt, optional, finish] };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    const failed = await call<{ ok: boolean; failedStepId?: string }>('actions.execute_steps', { script });
    expect(failed).toMatchObject({ ok: false, failedStepId: receiptId });
    expect(await inspect('page', 'window.counts')).toEqual({ ...none, first: 1 });
    expect(await inspect('webview', 'window.counts')).toEqual(none);

    // After confirming the original payment, identify the replacement and fix only the failed step.
    const observation = await call<SerializedNode[]>('page.snapshot', { targetId: targets.webview });
    expect(observation).toContainEqual(expect.objectContaining({ testId: 'cobalt', visible: true }));
    const revised = { ...script, steps: [payment, { ...receipt, target: targets.webview }, optional, finish] };
    expect(await call('script.open', { script: revised })).toMatchObject({ opened: true });
    expect(await inspect('page', 'window.counts')).toEqual({ ...none, first: 1 });
    const resumed = await call<{ ok: boolean; error?: string }>('actions.execute_steps', { script: revised, fromStepId: receiptId });
    expect(resumed.ok, resumed.error).toBe(true);
    for (const ledger of ['window.presses', 'window.counts']) {
      expect.soft(await inspect('page', ledger)).toEqual({ ...none, first: 1, outside: 1 });
      expect.soft(await inspect('webview', ledger)).toEqual({ ...none, second: 1 });
    }
  }, 30_000);

  it.each([
    { scenario: 'acknowledgment timeout after click', css: '#first', clicks: 1, status: 'unknown' },
    { scenario: 'missing control before click', css: '#missing', clicks: 0, status: 'failed' },
  ])('native Page $scenario preserves the cause and stops the script', async ({ css, clicks, status }) => {
    await inspect('page', "reset('normal')");
    let receipts = 0;
    // The app waits for a local receipt inside its click handler. The OS wait leaves the CPU free.
    const server = createHttpServer((_request, response) => {
      receipts++;
      const delay = setTimeout(() => response.writeHead(200, { 'Access-Control-Allow-Origin': '*' }).end('saved'), 6500);
      response.once('close', () => clearTimeout(delay));
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    try {
      await listening;
      const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/receipt';
      await page.evaluate(url => {
        document.querySelector('#first')!.addEventListener('click', event => {
          if (!event.isTrusted) return;
          const receipt = new XMLHttpRequest();
          receipt.open('GET', url, false);
          receipt.send();
        });
      }, endpoint);
      const id = 'save-changes';
      const result = await replay('page',
        { id, type: 'click', source: 'agent', locator: { css } },
        { id: 'open-search', type: 'click', source: 'agent', locator: { css: '#second' } },
      );
      const expected = { ...none, first: clicks };
      expect(await inspect('page', 'window.presses'), 'physical pointerdowns').toEqual(expected);
      expect(await inspect('page', 'window.counts'), 'application click effects').toEqual(expected);
      expect(receipts, 'one receipt per trusted click').toBe(clicks);
      expect(result).toMatchObject({ ok: false, failedStepId: id });
      const { run } = await rpc.call<{ run: { status: string } }>('session.state');
      expect.soft(run.status).toBe(status);
      if (clicks) {
        expect.soft(result.error).toMatch(/Timeout \d+ms exceeded/i);
        expect.soft(result.error).toMatch(/未确认|不确定/);
        expect(result.error).toMatch(/(?:勿|不要|不可|禁止|不能)[^。；\n]*(?:重试|重发)/);
      } else {
        expect(result.error).toMatch(/未找到|找不到|not found/i);
        expect(result.error).not.toMatch(/已(?:经)?(?:发出|发送|派发)|结果未确认|结果不确定/);
      }
    } finally {
      await closeDiscoveryEndpoint(server);
    }
  }, 30_000);

  async function checkDelegatedCard(surface: Surface, covered: boolean,
    locator: Locator = { css: 'section article', text: 'Cobalt', textExact: true }) {
    const geometry = await inspect(surface, 'resetDelegatedCards(' + covered + ')');
    expect(geometry).toEqual({ centerHitsArchive: true, cornerHitsCard: !covered });
    const result = await replay(surface, { id: 'open-delegated-row', type: 'click', locator, source: 'agent' });
    const expected = covered ? [] : ['open:second'];
    expect.soft(result.ok, result.error).toBe(!covered);
    expect(await inspect(surface, 'window.delegatedEvents')).toEqual({ pointerdown: expected, click: expected });
  }

  function checkLongCaptions(surface: Surface) {
    // The first 200 UTF-16 code units are identical, including the snapshot's entire text preview.
    const prefix = 'Quarterly review of coastal monitoring stations, '.repeat(5).slice(0, 200);
    const intended = prefix + 'group 002';
    const neighbor = prefix + 'group 001';
    const absent = prefix + 'group 003';
    it.each([
      { label: 'selects one nested title and its owning button', first: neighbor, requested: intended, accepted: true },
      { label: 'rejects a wrong suffix even when the accessible name matches', first: neighbor, requested: absent, accepted: false },
      { label: 'rejects two distinct buttons with the same visible title', first: intended, requested: intended, accepted: false },
    ])('long exact caption $label', async ({ first, requested, accepted }) => {
      const args = [first, intended, requested].map(value => JSON.stringify(value)).join(',');
      expect(await inspect(surface, 'resetLongCaptions(' + args + ')')).toEqual([first, intended, 'Other action']);
      const result = await replay(surface, {
        id: 'open-by-full-caption', type: 'click', source: 'agent', locator: { text: requested, textExact: true },
      });
      const expected = accepted ? { ...none, second: 1 } : none;
      expect.soft(result.ok, result.error).toBe(accepted);
      expect.soft(await inspect(surface, 'window.presses'), 'application pointerdown counts').toEqual(expected);
      expect(await inspect(surface, 'window.counts'), 'application click counts').toEqual(expected);
    }, 30_000);

    it.each([
      { label: 'rejects the first inline span', requested: prefix, accepted: false },
      { label: 'accepts the whole button across both inline spans', requested: intended, accepted: true },
    ])('long exact caption $label', async ({ requested, accepted }) => {
      const args = [prefix, 'group 002'].map(value => JSON.stringify(value)).join(',');
      expect(await inspect(surface, 'resetSplitCaption(' + args + ')')).toBe(intended);
      const result = await replay(surface, {
        id: 'open-split-caption', type: 'click', source: 'agent', locator: { text: requested, textExact: true },
      });
      const expected = accepted ? { ...none, second: 1 } : none;
      expect.soft(result.ok, result.error).toBe(accepted);
      expect.soft(await inspect(surface, 'window.presses')).toEqual(expected);
      expect(await inspect(surface, 'window.counts')).toEqual(expected);
    });

    it('long exact caption on a card label toggles its associated checkbox', async () => {
      const reset = () => inspect(surface, 'resetLabelCard(' + JSON.stringify(intended) + ')');
      const effects = () => inspect(surface, '({ ...window.approvalEvents, checked: document.querySelector("#approval").checked })');
      for (const selector of ['article', 'label']) {
        await reset();
        if (surface === 'webview') {
          const point = await inspect<{ x: number; y: number }>(surface,
            '(() => { const r = document.querySelector(' + JSON.stringify(selector) +
            ').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()');
          await app.evaluate(({ webContents }, point) => {
            const guest = webContents.getAllWebContents().find((wc: { getType(): string; getURL(): string }) =>
              wc.getType() === 'webview' && wc.getURL().endsWith('?guest'));
            guest.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 });
            guest.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 });
          }, point);
        } else {
          const scope = surface === 'page' ? page : page.frame({ name: 'fallback-ledger' })!;
          await scope.locator(selector).click();
        }
        const label = selector === 'label';
        await vi.waitFor(async () => expect(await effects()).toEqual({
          opens: label ? 0 : 1, changes: label ? 1 : 0, presses: 1, checked: label,
        }));
      }
      await reset();
      const result = await replay(surface, {
        id: 'approve-by-label', type: 'click', source: 'agent', locator: { text: intended, textExact: true },
      });
      expect.soft(result.ok, result.error).toBe(true);
      expect(await effects()).toEqual({ opens: 0, changes: 1, presses: 1, checked: true });
    });
  }

  function checkHoverAndName(surface: Surface) {
    it('refuses the Archive button revealed only on hover', async () => {
      await page.mouse.move(1, 1);
      const beforeHover = await inspect(surface, "resetDelegatedCards('hover')");
      expect(beforeHover).toEqual({ centerHitsArchive: false, cornerHitsCard: true });
      const locator: Locator = { css: 'section article', text: 'Cobalt', textExact: true };
      const result = await replay(surface, { id: 'open-hover-card', type: 'click', locator, source: 'agent' });
      expect.soft(result.ok, result.error).toBe(false);
      expect(await inspect(surface, 'window.delegatedEvents')).toEqual({ pointerdown: [], click: [] });
    });

    it.each([
      { name: 'Cobalt', accepted: true },
      { name: 'Open another task', accepted: false },
    ])('checks the native button name $name against its content and title', async ({ name, accepted }) => {
      await inspect(surface, "reset('button-title')");
      if (surface !== 'webview') {
        const scope = surface === 'page' ? page : page.frame({ name: 'fallback-ledger' })!;
        const byName = scope.locator('section').getByRole('button', { name, exact: true });
        expect(await byName.count(), 'independent accessibility lookup').toBe(accepted ? 1 : 0);
      }
      const locator: Locator = { ...exact, role: 'button', name };
      const result = await replay(surface, { id: 'open-named-button', type: 'click', locator, source: 'agent' });
      const expected = accepted ? { ...none, second: 1 } : none;
      expect.soft(result.ok, result.error).toBe(accepted);
      expect.soft(await inspect(surface, 'window.presses')).toEqual(expected);
      expect(await inspect(surface, 'window.counts')).toEqual(expected);
    });
  }

  let sceneNumber = 0;
  function checkBroadCss(surface: Surface) {
    const css = 'section button';
    const partial = { css, text: 'Coba', textExact: false };
    const peers = (['page', 'webview'] as const).filter(other => other !== surface);
    const ambiguous = /歧义|不唯一|多个|多项|多处|ambiguous|multiple|not unique/i;
    const missing = /找不到|未找到|无匹配|没有匹配|未匹配|不匹配|冲突|不一致|not[ _]found|no match|mismatch|conflict/i;
    const inaccessible = /隐藏|不可见|不可操作|不可访问|找不到|未找到|无匹配|未匹配|hidden|not visible|not[ _]found|no match/i;
    const cases: { mode: string; locator: Locator; failure?: RegExp }[] = [
      { mode: 'normal', locator: partial },
      { mode: 'reversed', locator: { css, text: 'Coba' } },
      { mode: 'normal', locator: { css }, failure: ambiguous },
      { mode: 'similar', locator: partial, failure: ambiguous },
      { mode: 'similar', locator: { css, text: 'Cobalt' }, failure: ambiguous },
      { mode: 'outside-match', locator: partial, failure: missing },
    ];

    async function arrange(mode: string) {
      // Start each pointer off the rows. A stationary pointer over a remounted button can cause a layout-only enter.
      await page.mouse.move(825, 680);
      await page.locator('webview').evaluate(el =>
        (el as HTMLElement & { sendInputEvent(event: object): Promise<void> })
          .sendInputEvent({ type: 'mouseMove', x: 700, y: 240 }));
      // A second dispatch on a different ledger would otherwise be invisible to the intended recipient.
      const observe = `(() => {
        window.rowEvents = [];
        window.rowVisits = [];
        for (const button of document.querySelectorAll('main button')) {
          for (const type of ['pointerenter', 'pointermove']) {
            button.addEventListener(type, event => window.rowVisits.push(event.target.id));
          }
          for (const type of ['pointerdown', 'click']) {
            button.addEventListener(type, event => window.rowEvents.push([event.target.id, type, event.isTrusted]));
          }
        }
      })()`;
      await Promise.all(peers.map(other => inspect(other, "reset('normal');" + observe)));
      // Keep a matching button outside the CSS scope, ahead of both scoped buttons.
      await inspect(surface, `(() => {
        reset(${JSON.stringify(mode)});
        const main = document.querySelector('main');
        main.prepend(main.querySelector('aside'));
        if ('${mode}' === 'reversed') main.querySelector('section').prepend(main.querySelector('#second'));
        if ('${mode}' === 'outside-match') main.querySelector('#second').textContent = 'Jasper';
        ${observe};
      })()`);
    }

    async function verifyInput(accepted: boolean) {
      const expected = accepted ? { ...none, second: 1 } : none;
      const read = '[[...new Set(window.rowVisits)], window.rowEvents, window.presses, window.counts]';
      expect.soft(await inspect(surface, read), surface).toEqual([
        accepted ? ['second'] : [], accepted ? [['second', 'pointerdown', true], ['second', 'click', true]] : [], expected, expected,
      ]);
      for (const other of peers) {
        expect.soft(await inspect(other, read), other).toEqual([[], [], none, none]);
      }
    }

    async function probe(locator: Locator, failure?: RegExp) {
      const reply = await client.callTool({ name: 'page.click', arguments: { targetId: targets[surface], locator } });
      await verifyInput(!failure);
      const text = (reply.content as { type: string; text?: string }[]).find(part => part.type === 'text')?.text ?? '';
      expect.soft(!!reply.isError, text).toBe(!!failure);
      if (failure) expect.soft(text).toMatch(failure);
      else if (!reply.isError) expect(JSON.parse(text)).toMatchObject({ ok: true });
    }

    it.each(['aria-hidden=true', 'aria-hidden=TRUE', 'content-visibility:hidden'])(
      'broad CSS excludes a copy under %s and rejects that copy alone', async hidden => {
        await arrange('duplicates');
        const setup = await inspect(surface, `(() => {
          const copy = document.querySelector('#first');
          const wrapper = document.createElement('span');
          wrapper.style.cssText = 'display:inline-block;width:162px;height:38px;vertical-align:top';
          copy.before(wrapper);
          wrapper.append(copy);
          const hidden = ${JSON.stringify(hidden)};
          if (hidden.startsWith('aria-')) wrapper.setAttribute('aria-hidden', hidden.split('=')[1]);
          else wrapper.style.contentVisibility = 'hidden';
          return [wrapper.getAttribute('aria-hidden'), getComputedStyle(wrapper).contentVisibility,
            [...document.querySelectorAll('section button')].map(b => [b.id, b.textContent])];
        })()`);
        expect(setup).toEqual([hidden.split('=')[1] ?? null, hidden.startsWith('aria-') ? 'visible' : 'hidden',
          [['first', 'Cobalt'], ['second', 'Cobalt']]]);
        await probe({ css: '#first' }, inaccessible);
        await probe({ css });
      }, 30_000);

    it.each(cases.concat([
      { mode: 'hidden-duplicate', locator: partial },
      { mode: 'hidden-duplicate', locator: { css } },
    ]))('broad CSS page.click in $mode with $locator', async ({ mode, locator, failure }) => {
      await arrange(mode);
      await probe(locator, failure);
    }, 30_000);

    it.each(cases)('broad CSS script and step image in $mode with $locator', async ({ mode, locator, failure }) => {
      await arrange(mode);
      // A previous scene can have identical geometry. Mark each fresh fixture independently of the overlay.
      const stamp = [30 + ++sceneNumber, 116, 87, 255];
      await inspect(surface, `document.getElementById('outside').style.background = 'rgb(${stamp.slice(0, 3).join(',')})'`);
      const reference = await call<{ pngBase64: string }>('page.screenshot', { targetId: targets[surface] });
      const boxes = await inspect<RowBox[]>(surface, `['first', 'second', 'outside'].map(id => {
        const { x, y, width, height } = document.getElementById(id).getBoundingClientRect();
        return { x, y, width, height };
      })`);
      const result = await replay(surface, { id: 'scene', type: 'click', source: 'agent', locator });
      await verifyInput(!failure);
      expect.soft(result, result.error).toMatchObject(failure
        ? { ok: false, failedStepId: 'scene', error: expect.stringMatching(failure) } : { ok: true });
      const { script, run } = await rpc.call<import('../src/session/shared-state').SessionSnapshot>('session.state');
      const shot = script?.shots?.scene;
      if (!failure) expect(shot).toMatch(/^data:image\/png;base64,/);
      if (shot) expect.soft(framedRows(shot.split(',')[1], reference.pngBase64, boxes, stamp))
        .toEqual([false, !failure, false]);
      if (failure) {
        expect.soft(run?.failure).toMatchObject({ stepId: 'scene', target: targets[surface] });
        expect.soft(run?.failure?.rect).toBeUndefined();
        expect(run?.failure?.pngBase64).toBeTruthy();
        expect(framedRows(run!.failure!.pngBase64!, reference.pngBase64, boxes, stamp)).toEqual([false, false, false]);
      }
    }, 30_000);
  }

  for (const surface of ['page', 'webview'] as const) {
    describe(surface, () => {
      checkBroadCss(surface);
      checkLongCaptions(surface);
      checkHoverAndName(surface);
      it.each([
        { mode: 'add-symbol', text: '+Add', realName: 'Add', name: 'Add', accepted: true },
        { mode: 'add-symbol', text: '+Add', realName: 'Add', name: '+Add', accepted: false },
        { mode: 'draft-image', text: 'Open', realName: 'DraftOpen', name: 'DraftOpen', accepted: true },
        { mode: 'draft-image', text: 'Open', realName: 'DraftOpen', name: 'Open', accepted: false },
      ])('reports and clicks the icon button in $mode with name $name', async ({ mode, text, realName, name, accepted }) => {
        await inspect(surface, 'reset(' + JSON.stringify(mode) + ')');
        expect(await inspect(surface, 'document.querySelector("#second").innerText')).toBe(text);
        if (surface === 'page') {
          const byName = page.locator('section').getByRole('button', { name, exact: true });
          expect(await byName.count(), 'independent accessibility lookup').toBe(accepted ? 1 : 0);
        }
        const snapshot = await call<SerializedNode[]>('page.snapshot', { targetId: targets[surface] });
        const selected = snapshot.filter(node => node.testId === 'cobalt');
        expect.soft(selected, 'visible text and accessible name in the snapshot').toEqual([
          expect.objectContaining({ role: 'button', text, name: realName, visible: true }),
        ]);
        const locator: Locator = { ...exact, role: 'button', text, name };
        const result = await replay(surface, { id: 'open-icon-button', type: 'click', locator, source: 'agent' });
        const expected = accepted ? { ...none, second: 1 } : none;
        expect.soft(result.ok, result.error).toBe(accepted);
        expect.soft(await inspect(surface, 'window.presses')).toEqual(expected);
        expect(await inspect(surface, 'window.counts')).toEqual(expected);
      });
      it.each([false, true])('delegated card with an independent Archive button (fully covered=%s)',
        covered => checkDelegatedCard(surface, covered));
      it.each([false, true])('opens a row by test id without pressing Archive (fully covered=%s)',
        covered => checkDelegatedCard(surface, covered, { testId: 'cobalt-row' }));
      it.each([
        { name: 'only the second row matches', mode: 'normal', loc: exact, recipient: 'second' },
        { name: 'similar longer label beside the exact row', mode: 'similar', loc: exact, recipient: 'second' },
        { name: 'only the longer label remains', mode: 'substring-only', loc: exact },
        { name: 'hidden copy is excluded', mode: 'hidden-duplicate', loc: exact, recipient: 'second' },
        { name: 'hidden descendant is absent from visible label', mode: 'hidden-label', loc: exact, recipient: 'second' },
        { name: 'single scoped row renamed', mode: 'renamed', loc: exact },
        { name: 'two visible exact matches', mode: 'duplicates', loc: exact },
        { name: 'matching label outside the empty scope', mode: 'outside-only', loc: exact },
        { name: 'extra accessible name breaks a tie', mode: 'duplicates', loc: { ...exact, role: 'button', name: 'Open Cobalt' }, recipient: 'second' },
        { name: 'extra test ID breaks a tie', mode: 'duplicates', loc: { ...exact, testId: 'cobalt' }, recipient: 'second' },
        { name: 'role differs', mode: 'normal', loc: { ...exact, role: 'link' } },
        { name: 'accessible name differs', mode: 'normal', loc: { ...exact, name: 'Open Archived' } },
        { name: 'test ID differs', mode: 'normal', loc: { ...exact, testId: 'archived' } },
      ])('$name', async ({ mode, loc, recipient }) => {
        await inspect(surface, 'reset(' + JSON.stringify(mode) + ')');
        const result = await replay(surface, { id: 'open-row', type: 'click', locator: loc, source: 'agent' });
        const expected = recipient ? { ...none, [recipient]: 1 } : none;
        expect.soft(result.ok, result.error).toBe(!!recipient);
        expect.soft(await inspect(surface, 'window.presses'), 'application pointerdown counts').toEqual(expected);
        expect(await inspect(surface, 'window.counts'), 'application click counts').toEqual(expected);
      }, 30_000);

      it.each([
        { mode: 'normal', kind: 'textContains', value: 'Cobalt', found: true },
        { mode: 'hidden-duplicate', kind: 'textContains', value: 'Cobalt', found: true },
        { mode: 'renamed', kind: 'exists', found: false },
        { mode: 'duplicates', kind: 'exists', found: false },
        { mode: 'outside-only', kind: 'exists', found: false },
      ] as const)('reads the scoped row in state $mode', async ({ mode, kind, found, ...options }) => {
        await inspect(surface, 'reset(' + JSON.stringify(mode) + ')');
        const result = await replay(surface, { id: 'read-row', type: 'assert', source: 'agent',
          expect: { kind, locator: exact, ...options } });
        expect.soft(result.ok, result.error).toBe(found);
        expect(await inspect(surface, 'window.counts')).toEqual(none);
      });
    });
  }

  it('frames only the selected page row in the actual script step PNG', async () => {
    await inspect('page', "reset('normal')");
    const before = await call<{ pngBase64: string }>('page.screenshot', { targetId: targets.page });
    const boxes = await page.locator('main button').evaluateAll(buttons => buttons.map(button => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return { x, y, width, height };
    }));
    const result = await replay('page', { id: 'scene', type: 'click', source: 'agent', locator: exact });
    expect(result.ok, result.error).toBe(true);
    const { script } = await rpc.call<{ script: { shots: Record<string, string> } }>('session.state');
    expect(script.shots.scene).toMatch(/^data:image\/png;base64,/);
    expect(framedRows(script.shots.scene.split(',')[1], before.pngBase64, boxes), 'first, second, outside')
      .toEqual([false, true, false]);
  });

  type RowBox = { x: number; y: number; width: number; height: number };
  function framedRows(image: string, before: string, boxes: RowBox[], stamp?: number[]) {
    const scene = PNG.sync.read(Buffer.from(image, 'base64'));
    const reference = PNG.sync.read(Buffer.from(before, 'base64'));
    expect([scene.width, scene.height]).toEqual([reference.width, reference.height]);
    if (stamp) {
      const offset = 4 * ((boxes[2].y + 8) * scene.width + boxes[2].x + 8);
      for (const png of [reference, scene]) expect([...png.data.subarray(offset, offset + 4)]).toEqual(stamp);
    }
    // Inspect the perimeter of each row, so an outline without a fill also identifies the pictured object.
    return boxes.map(box => {
      let changed = 0;
      for (let y = Math.ceil(box.y) - 2; y < box.y + box.height + 2; y++) {
        for (let x = Math.ceil(box.x) - 2; x < box.x + box.width + 2; x++) {
          if (x > box.x + 2 && x < box.x + box.width - 2 && y > box.y + 2 && y < box.y + box.height - 2) continue;
          const i = 4 * (y * scene.width + x);
          if ([0, 1, 2].some(c => Math.abs(reference.data[i + c] - scene.data[i + c]) > 12)) changed++;
        }
      }
      return changed > box.width;
    });
  }


  describe('equal button IDs across roots in a native guest', () => {
    const named = { css: '#open', role: 'button', name: 'Open Cobalt', textExact: true };
    const descendant = { ...named, css: 'main #open' };

    it.each([
      { mode: 'separate', locator: named, opens: true },
      { mode: 'separate', locator: { css: '#open' }, opens: false },
      { mode: 'renamed-last', locator: named, opens: false },
      { mode: 'aria-hidden', locator: named, opens: false },
      { mode: 'mixed', locator: named, opens: true },
      { mode: 'mixed', locator: { css: '#open' }, opens: false },
      { mode: 'mixed', locator: { css: '#open', testId: 'cobalt' }, opens: true },
      { mode: 'mixed', locator: { ...named, name: 'Open Jasper' }, opens: false },
      { mode: 'mixed', locator: descendant, opens: true },
      { mode: 'mixed-same-name', locator: descendant, opens: false },
      { mode: 'mixed', locator: { ...descendant, name: 'Open Jasper' }, opens: false },
    ])('checks $locator before pressing in $mode roots', async ({ mode, locator, opens }) => {
      // The host and the guest both have the requested button. Only the guest's second item may open.
      const arrange = `(() => {
        const desk = document.querySelector('main');
        desk.replaceChildren();
        window.openEvents = [];
        for (const item of ['Amber', 'Cobalt', 'Jasper']) {
          const host = document.createElement('section');
          host.id = item;
          desk.append(host);
          const shadow = item === 'Cobalt' || (item === 'Amber' && ${!mode.startsWith('mixed')});
          const button = document.createElement('button');
          (shadow ? host.attachShadow({ mode: 'open' }) : host).append(button);
          button.id = item === 'Jasper' ? 'outside' : 'open';
          const sameName = ${mode === 'mixed-same-name'} && item === 'Amber';
          button.setAttribute('aria-label', 'Open ' + (sameName ? 'Cobalt' : item));
          button.dataset.testid = item.toLowerCase();
          button.textContent = item;
          if (${mode === 'renamed-last'} && item === 'Cobalt') {
            // Use a fresh location and keep it fixed when the other component disappears.
            button.style.cssText = 'position:absolute;top:130px;left:240px';
            button.onpointerenter = event => {
              if (!event.isTrusted) return;
              button.setAttribute('aria-label', 'Archive Cobalt');
              document.getElementById('Amber')?.remove();
            };
          }
          for (const type of ['pointerdown', 'click']) {
            button.addEventListener(type, () => window.openEvents.push(type + '/' + item));
          }
        }
      })()`;
      await inspect('page', arrange);
      await inspect('webview', arrange);
      const snapshot = await call<SerializedNode[]>('page.snapshot', { targetId: targets.webview });
      expect(snapshot.filter(node => node.visible && node.role === 'button').map(node => node.name).sort())
        .toEqual([mode === 'mixed-same-name' ? 'Open Cobalt' : 'Open Amber', 'Open Cobalt', 'Open Jasper']);
      const selected = "document.getElementById('Cobalt').shadowRoot.querySelector('#open')";
      if (mode === 'aria-hidden') await inspect('webview', selected + ".setAttribute('aria-hidden', 'true')");
      const result = await replay('webview', { id: 'open-guest', type: 'click', source: 'agent', locator });
      if (mode === 'renamed-last') {
        expect.soft(await inspect('webview', selected + ".getAttribute('aria-label')")).toBe('Archive Cobalt');
        expect.soft(await inspect('webview', "document.getElementById('Amber') === null")).toBe(true);
      }
      expect.soft(await inspect('page', 'window.openEvents')).toEqual([]);
      expect.soft(await inspect('webview', 'window.openEvents')).toEqual(opens ? ['pointerdown/Cobalt', 'click/Cobalt'] : []);
      if (!opens && locator.css === descendant.css) expect.soft(result.error).toMatch(/\S/);
      expect(result).toMatchObject(opens ? { ok: true } : { ok: false, failedStepId: 'open-guest' });
    }, 30_000);
  });

  describe('native guest implicit role and visible button name', () => {
    const label = 'Release shipment';
    const locator = { role: 'button', name: label };
    const readEvents = 'window.shipmentEvents';
    // Each surface owns its own log. The peer has the same title and button as the selected guest.
    function arrangeSurface(marker: string, wrongRole = false) {
      const control = wrongRole ? '<input name="Release shipment">' : '<button>Release shipment</button>';
      return `(() => {
        const main = document.querySelector('main');
        main.innerHTML = '<p data-testid="manifest"></p>' + ${JSON.stringify(control)};
        main.firstElementChild.textContent = ${JSON.stringify(marker)};
        window.shipmentEvents = [];
        for (const type of ['pointerdown', 'click']) {
          main.lastElementChild.addEventListener(type, event => window.shipmentEvents.push(event.type));
        }
      })()`;
    }

    beforeAll(async () => {
      await page.evaluate(async () => {
        const peer = document.createElement('webview');
        peer.id = 'other-manifest';
        const ready = new Promise<void>(done => peer.addEventListener('dom-ready', () => done(), { once: true }));
        peer.setAttribute('src', 'ledger.html?peer');
        document.body.append(peer);
        await ready;
      });
    });
    afterAll(async () => {
      await page.locator('#other-manifest').evaluate(el => el.remove());
      await inspect('page', "reset('normal')");
      await inspect('webview', "reset('normal')");
    });

    it.each([
      { name: 'clicks only the native button named by the public snapshot', wrongRole: false },
      { name: 'rejects a textbox with the requested HTML name and leaves all surfaces untouched', wrongRole: true },
    ])('$name', async ({ wrongRole }) => {
      const peer = page.locator('#other-manifest');
      await inspect('page', arrangeSurface('Central'));
      await inspect('webview', arrangeSurface('M-17', wrongRole));
      await peer.evaluate((el, code) => (el as Guest).executeJavaScript(code), arrangeSurface('M-44'));
      const views = await call<Target[]>('app.list_targets', {});
      expect(views.filter(t => t.type === 'webview')).toHaveLength(2);
      const snapshots: { target: Target; nodes: SerializedNode[] }[] = [];
      for (const target of views) {
        const nodes = await call<SerializedNode[]>('page.snapshot', { targetId: target.id });
        snapshots.push({ target, nodes });
      }
      const matched = snapshots.filter(row => row.nodes.some(n => n.visible && n.testId === 'manifest' && n.text === 'M-17'));
      expect(matched).toHaveLength(1);
      expect(matched[0].target.id).toBe(targets.webview);
      const hasButton = (nodes: SerializedNode[]) => nodes.some(n => n.visible && n.role === 'button' && n.name === label);
      expect(hasButton(matched[0].nodes)).toBe(!wrongRole);
      expect(snapshots.filter(row => row !== matched[0]).every(row => hasButton(row.nodes))).toBe(true);

      const result = await replay('webview', { id: 'release-shipment', type: 'click', source: 'agent', locator });
      expect.soft(result.ok, JSON.stringify(result)).toBe(!wrongRole);
      if (wrongRole) expect.soft(result.failedStepId).toBe('release-shipment');
      expect.soft(await inspect('webview', readEvents)).toEqual(wrongRole ? [] : ['pointerdown', 'click']);
      expect.soft(await inspect('page', readEvents)).toEqual([]);
      expect(await peer.evaluate((el, code) => (el as Guest).executeJavaScript(code), readEvents)).toEqual([]);
    });
  });

  describe('native guest semantic click visibility', () => {
    const label = 'Post transfer';
    const locator = { role: 'button', name: label };
    const cases = [
      { mode: 'transparent only', secondMatch: false, expected: undefined },
      { mode: 'aria hidden only', secondMatch: false, expected: undefined },
      { mode: 'transparent first', secondMatch: true, expected: 'second' },
      { mode: 'aria hidden first', secondMatch: true, expected: 'second' },
      { mode: 'two visible', secondMatch: true, expected: undefined },
      { mode: 'hide on pointer move', secondMatch: false, expected: undefined },
    ];

    it.each(cases)('$mode', async ({ mode, secondMatch, expected }) => {
      // Keep an actionable, identically named decoy in the host; each surface counts actual input separately.
      await inspect('page', `reset('normal'); document.querySelector('#first').textContent = ${JSON.stringify(label)}`);
      await inspect('webview', `(() => {
        reset('normal');
        const first = document.querySelector('#first'), second = document.querySelector('#second');
        first.textContent = ${JSON.stringify(label)};
        first.setAttribute('aria-label', first.textContent);
        second.removeAttribute('aria-label');
        second.textContent = ${JSON.stringify(secondMatch ? label : 'Save draft')};
        const receipt = document.createElement('output');
        receipt.id = 'transfer-receipt';
        receipt.textContent = 'Pending';
        document.querySelector('main').append(receipt);
        for (const button of [first, second]) {
          button.addEventListener('click', () => { receipt.textContent = 'Posted by ' + button.id; });
        }
        const mode = ${JSON.stringify(mode)};
        if (mode.startsWith('transparent')) first.style.opacity = '0';
        if (mode.startsWith('aria hidden')) first.setAttribute('aria-hidden', 'true');
        window.trustedHides = 0;
        if (mode === 'hide on pointer move') {
          first.style.transform = 'translate(22px, 90px)';
          first.addEventListener('pointermove', event => {
            if (event.isTrusted) { first.style.opacity = '0'; window.trustedHides++; }
          }, { once: true });
        }
      })()`);
      const result = await replay('webview', { source: 'agent', id: 'post-transfer', type: 'click', locator });
      if (mode === 'hide on pointer move') {
        expect(await inspect('webview', "[window.trustedHides, getComputedStyle(document.querySelector('#first')).opacity]")).toEqual([1, '0']);
      }
      const counts = expected ? { ...none, [expected]: 1 } : none;
      expect.soft(result, JSON.stringify(result)).toMatchObject(expected ? { ok: true } : { ok: false, failedStepId: 'post-transfer' });
      expect.soft(await inspect('webview', 'window.presses')).toEqual(counts);
      expect.soft(await inspect('webview', 'window.counts')).toEqual(counts);
      expect.soft(await inspect('webview', "document.querySelector('#transfer-receipt').textContent"))
        .toBe(expected ? 'Posted by ' + expected : 'Pending');
      expect.soft(await inspect('page', 'window.presses')).toEqual(none);
      expect(await inspect('page', 'window.counts')).toEqual(none);
    }, 30_000);
  });

  describe('native guest fill from a labelled textbox snapshot', () => {
    const label = 'Transfer reference';
    const initial = { reference: 'previous reference', copy: 'archived reference', search: 'previous search', inputs: [], receipt: 'Awaiting revision' };
    const installForm = `(() => {
      const form = document.querySelector('main');
      form.innerHTML = '<label for="copy">Archive</label><input id="copy" value="archived reference">' +
        '<label for="reference">Transfer reference</label><input id="reference" value="previous reference">' +
        '<label for="search">Transfer reference</label><input id="search" type="search" value="previous search">' +
        '<output>Awaiting revision</output>';
      window.revisions = [];
      form.oninput = event => {
        const field = event.target;
        window.revisions.push({ field: field.id, value: field.value });
        form.querySelector('output').textContent = field.id + (field.value ? ' saved: ' + field.value : ' cleared');
      };
    })()`;
    const readForm = `(() => ({
      reference: document.querySelector('#reference')?.value ?? null,
      copy: document.querySelector('#copy').value, search: document.querySelector('#search').value,
      inputs: window.revisions, receipt: document.querySelector('main output').textContent
    }))()`;

    it.each([
      { mode: 'replace', value: '  新回执 17  ', matches: 1, succeeds: true },
      { mode: 'clear', value: '', matches: 1, succeeds: true },
      { mode: 'wrong-role attribute collision', value: 'guest only', matches: 1, succeeds: true },
      { mode: 'two visible copies', value: 'ambiguous', matches: 2, succeeds: false },
      { mode: 'hidden first copy', value: 'visible recipient', matches: 1, succeeds: true },
      { mode: 'only the searchbox remains', value: 'no recipient', matches: 0, succeeds: false },
      { mode: 'explicit CSS control', value: 'control receipt', matches: 1, succeeds: true },
    ])('$mode', async ({ mode, value, matches, succeeds }) => {
      await inspect('page', installForm);
      await inspect('webview', installForm);
      const snapshot = () => call<SerializedNode[]>('page.snapshot', { targetId: targets.webview });
      const textboxes = (nodes: SerializedNode[]) => nodes.filter(n => n.visible && n.role === 'textbox' && n.name === label);
      const observed = textboxes(await snapshot());
      expect(observed).toHaveLength(1);
      const locator = mode === 'explicit CSS control' ? { css: '#reference' } : { role: observed[0].role, name: observed[0].name };
      // The guest changes after discovery. A matching form name on a different role is an actual user-editable decoy.
      if (mode === 'two visible copies' || mode === 'hidden first copy') {
        await inspect('webview', `document.querySelector('label[for="copy"]').textContent = ${JSON.stringify(label)};
          for (const selector of ['#copy', '#reference']) document.querySelector(selector).name = ${JSON.stringify(label)};
          document.querySelector('#copy').style.opacity = ${JSON.stringify(mode === 'hidden first copy' ? '0' : '1')}`);
      }
      if (mode === 'wrong-role attribute collision' || mode === 'only the searchbox remains') {
        await inspect('webview', `document.querySelector('#search').name = ${JSON.stringify(label)}`);
      }
      if (mode === 'only the searchbox remains') await inspect('webview', "document.querySelector('#reference').remove()");
      const current = await snapshot();
      expect(textboxes(current)).toHaveLength(matches);
      expect(current).toContainEqual(expect.objectContaining({ role: 'searchbox', name: label, visible: true }));
      const before = { ...initial, reference: mode === 'only the searchbox remains' ? null : initial.reference };
      expect(await inspect('webview', readForm)).toEqual(before);
      expect(await inspect('page', readForm)).toEqual(initial);

      const result = await replay('webview', { id: 'revise-reference', type: 'fill', source: 'agent', locator, params: { value } });
      expect.soft(result, JSON.stringify(result)).toMatchObject(succeeds ? { ok: true } : { ok: false, failedStepId: 'revise-reference' });
      expect.soft(await inspect('webview', readForm)).toEqual(succeeds ? {
        ...before, reference: value, inputs: [{ field: 'reference', value }],
        receipt: value ? 'reference saved: ' + value : 'reference cleared',
      } : before);
      expect(await inspect('page', readForm)).toEqual(initial);
    }, 30_000);

    it.each([
      { mode: 'static role textbox', allowed: false },
      { mode: 'read-only textbox', allowed: false },
      { mode: 'ARIA disabled textbox', allowed: false },
      { mode: 'transparent textbox', allowed: false },
      { mode: 'focus redirected to another field', allowed: false },
      { mode: 'editable rich textbox', allowed: true },
    ])('preserves field ownership for $mode', async ({ mode, allowed }) => {
      const setup = `(() => {
        const form = document.querySelector('main');
        form.innerHTML = '<input id="memo" role="textbox" aria-label="Dispatch memo" value="Original memo">' +
          '<input id="next" aria-label="Private note" value="Private entry"><output>Awaiting revision</output>';
        window.memoInputs = [];
        window.redirects = 0;
        form.oninput = event => {
          const field = event.target;
          const value = field.value ?? field.textContent;
          window.memoInputs.push({ field: field.id, value });
          form.querySelector('output').textContent = field.id + ' saved: ' + value;
        };
      })()`;
      const read = `(() => {
        const memo = document.querySelector('#memo');
        return { memo: memo.value ?? memo.textContent, next: document.querySelector('#next').value,
          inputs: window.memoInputs, receipt: document.querySelector('main output').textContent };
      })()`;
      const original = { memo: 'Original memo', next: 'Private entry', inputs: [], receipt: 'Awaiting revision' };
      await inspect('page', setup);
      await inspect('webview', setup);
      const nodes = await call<SerializedNode[]>('page.snapshot', { targetId: targets.webview });
      const matches = nodes.filter(n => n.visible && n.role === 'textbox' && n.name === 'Dispatch memo');
      expect(matches).toHaveLength(1);
      const locator = { role: matches[0].role, name: matches[0].name };
      await inspect('webview', `(() => {
        const mode = ${JSON.stringify(mode)};
        const memo = document.querySelector('#memo');
        if (mode === 'read-only textbox') memo.readOnly = true;
        else if (mode === 'ARIA disabled textbox') memo.setAttribute('aria-disabled', 'true');
        else if (mode === 'transparent textbox') memo.style.opacity = '0';
        else {
          const box = document.createElement('div');
          box.id = 'memo';
          box.setAttribute('role', 'textbox');
          box.setAttribute('aria-label', 'Dispatch memo');
          box.textContent = memo.value;
          if (mode !== 'static role textbox') box.contentEditable = 'true';
          if (mode === 'focus redirected to another field') box.addEventListener('focus', () => {
            window.redirects++;
            document.querySelector('#next').focus();
          });
          memo.replaceWith(box);
        }
      })()`);
      expect(await inspect('webview', read)).toEqual(original);
      const value = 'Revised memo';
      const result = await replay('webview', { id: 'revise-memo', type: 'fill', source: 'agent', locator, params: { value } });
      expect.soft(result, JSON.stringify(result)).toMatchObject(allowed ? { ok: true } : { ok: false, failedStepId: 'revise-memo' });
      expect.soft(await inspect('webview', read)).toEqual(allowed ? {
        ...original, memo: value, inputs: [{ field: 'memo', value }], receipt: 'memo saved: ' + value,
      } : original);
      if (mode === 'focus redirected to another field') {
        expect.soft(await inspect('webview', '[window.redirects, document.activeElement.id]')).toEqual([1, 'next']);
      }
      expect(await inspect('page', read)).toEqual(original);
    }, 30_000);

    afterAll(async () => {
      await inspect('page', "document.querySelector('main').oninput = null; reset('normal')");
      await inspect('webview', "document.querySelector('main').oninput = null; reset('normal')");
    });
  });

  describe('native guest rich text input receipts', () => {
    it.each([
      { mode: 'accept replacement', value: 'Approved memo', allowed: true },
      { mode: 'accept clear', value: '', allowed: true },
      { mode: 'cancel replacement', value: 'Denied memo', allowed: false },
      { mode: 'cancel clear', value: '', allowed: false },
      { mode: 'application transforms the value', value: 'Typed memo', allowed: false },
    ])('$mode', async ({ mode, value, allowed }) => {
      const initial = 'Existing memo';
      const arrange = `(() => {
        const main = document.querySelector('main');
        main.innerHTML = '<div role="textbox" aria-label="Shipping memo" contenteditable="true">Existing memo</div><output>Pending</output>';
        const field = main.firstElementChild, receipt = main.lastElementChild;
        window.vetoes = [];
        window.savedMemos = [];
        field.addEventListener('beforeinput', event => {
          if (${JSON.stringify(mode.startsWith('cancel'))}) {
            event.preventDefault();
            if (event.defaultPrevented) window.vetoes.push(field.textContent);
          }
        });
        field.addEventListener('input', () => {
          window.savedMemos.push(field.textContent);
          if (${JSON.stringify(mode === 'application transforms the value')}) field.textContent = 'Normalized by application';
          receipt.textContent = 'Saved [' + field.textContent + ']';
        });
      })()`;
      const observe = `(() => ({
        value: document.querySelector('main [contenteditable]').textContent,
        vetoes: window.vetoes, inputs: window.savedMemos, receipt: document.querySelector('main output').textContent
      }))()`;
      const original = { value: initial, vetoes: [], inputs: [], receipt: 'Pending' };
      await inspect('page', arrange);
      await inspect('webview', arrange);
      expect(await inspect('webview', observe)).toEqual(original);
      const nodes = await call<SerializedNode[]>('page.snapshot', { targetId: targets.webview });
      const matches = nodes.filter(node => node.visible && node.role === 'textbox' && node.name === 'Shipping memo');
      expect(matches).toHaveLength(1);
      const locator = { role: matches[0].role, name: matches[0].name };
      const result = await replay('webview', { id: 'set-memo', type: 'fill', locator, source: 'agent', params: { value } });
      expect.soft(result, JSON.stringify(result)).toMatchObject(allowed ? { ok: true } : { ok: false, failedStepId: 'set-memo' });
      if (mode.startsWith('cancel')) {
        // An application veto must see the previous draft intact and produce no input or save.
        expect.soft(await inspect('webview', observe)).toEqual({ ...original, vetoes: [initial] });
      } else {
        // Once the application handled input, its rewritten value and receipt reveal any duplicate dispatch or retry.
        const final = allowed ? value : 'Normalized by application';
        expect.soft(await inspect('webview', observe)).toEqual({ value: final, vetoes: [], inputs: [value], receipt: 'Saved [' + final + ']' });
      }
      expect(await inspect('page', observe)).toEqual(original);
    }, 30_000);

    afterAll(async () => { await inspect('page', "reset('normal')"); await inspect('webview', "reset('normal')"); });
  });

  describe('native guest submission text and deferred application updates', () => {
    it.each([
      { mode: 'two lines', value: '收件人\n仓库', rich: true, rewrite: false },
      { mode: 'blank line and trailing line break', value: '收件人\n\n仓库\n', rich: true, rewrite: false },
      { mode: 'literal markup and spaces', value: '  <b>打包</b> & <i>配送</i>  ', rich: true, rewrite: false },
      { mode: 'ASCII spaces around literal markup and a line break', value: ' A <b>&🙂 \n B  ', rich: true, rewrite: false },
      { mode: 'distinct ordinary and nonbreaking spaces across lines', value: ' A\u00a0B \n C\u00a0 D  ', rich: true, rewrite: false },
      { mode: 'default editor CSS with ASCII spaces and markup', value: ' A <b>&🙂 \n B  ', rich: true, rewrite: false },
      { mode: 'default editor CSS with a deliberate NBSP', value: ' A\u00a0B \n C\u00a0 D  ', rich: true, rewrite: false },
      { mode: 'empty editing area', value: '', rich: true, rewrite: false },
      { mode: 'microtask rewrites a textarea', value: 'Entered reference', rich: false, rewrite: true },
      { mode: 'microtask rewrites rich text', value: 'Entered reference', rich: true, rewrite: true },
    ])('$mode', async ({ mode, value, rich, rewrite }) => {
      const initial = 'Unsent dispatch note';
      const normalized = 'Application revision';
      const prepare = `(() => {
        const main = document.querySelector('main');
        main.oninput = null;
        main.innerHTML = '<output>Draft pending</output>';
        const field = document.createElement(${JSON.stringify(rich ? 'div' : 'textarea')});
        field.id = 'note';
        field.setAttribute('role', 'textbox');
        field.setAttribute('aria-label', 'Dispatch note');
        field.style.cssText = 'font-style:italic; color:rgb(20, 55, 80)';
        if (!${mode.startsWith('default editor CSS')}) field.style.whiteSpace = 'break-spaces';
        if (${rich}) field.contentEditable = 'true';
        field.textContent = ${JSON.stringify(initial)};
        main.prepend(field);
        const receipt = main.querySelector('output');
        window.deliveredNotes = [];
        window.rewrites = 0;
        window.editorStyleChanges = [];
        new MutationObserver(records => {
          for (const record of records) window.editorStyleChanges.push(record.oldValue);
        }).observe(field, { attributes: true, attributeFilter: ['style'], attributeOldValue: true });
        // The application exports its displayed lines. A BR holding an empty editing line is not a second line.
        window.readNote = () => {
          if (field.tagName === 'TEXTAREA') return field.value;
          const copy = field.cloneNode(true);
          copy.removeAttribute('id');
          copy.removeAttribute('contenteditable');
          copy.setAttribute('aria-hidden', 'true');
          copy.style.position = 'absolute';
          copy.style.left = '-10000px';
          // The application's receipt preserves document whitespace even when its editing control uses normal wrapping.
          copy.style.whiteSpace = 'break-spaces';
          for (const br of copy.querySelectorAll('br')) {
            if (br.parentNode.childNodes.length === 1 || (!br.nextSibling && br.previousSibling?.nodeName === 'BR')) {
              // A zero-width marker keeps a blank line measurable after its browser placeholder is removed.
              br.replaceWith(document.createTextNode('\u2063'));
            }
          }
          main.append(copy);
          try { return copy.innerText.replaceAll('\u2063', ''); } finally { copy.remove(); }
        };
        field.addEventListener('input', () => {
          const note = window.readNote();
          window.deliveredNotes.push(note);
          receipt.textContent = 'Saved [' + note + ']';
          if (${rewrite}) queueMicrotask(() => {
            window.rewrites++;
            if (field.tagName === 'TEXTAREA') field.value = ${JSON.stringify(normalized)};
            else field.textContent = ${JSON.stringify(normalized)};
            receipt.textContent = 'Saved [' + window.readNote() + ']';
          });
        });
      })()`;
      const read = `(() => {
        const field = document.getElementById('note');
        return { value: window.readNote(), inputs: window.deliveredNotes, rewrites: window.rewrites,
          receipt: document.querySelector('main output').textContent,
          unexpectedMarkup: [...field.querySelectorAll('*')].filter(el =>
            !['BR', 'P', 'DIV'].includes(el.tagName) || el.attributes.length).map(el => el.outerHTML),
          insertedMarkers: field.textContent.match(/[\u200b\u2060\u2063\ufeff]/g) || [],
          styleChanges: window.editorStyleChanges, style: field.style.cssText };
      })()`;
      await inspect('page', prepare);
      await inspect('webview', prepare);
      const old = await inspect<{ style: string }>('webview', read);
      const original = { value: initial, inputs: [], rewrites: 0, receipt: 'Draft pending', unexpectedMarkup: [], insertedMarkers: [], styleChanges: [], style: old.style };
      expect(old).toEqual(original);
      expect(await inspect('webview', "getComputedStyle(document.getElementById('note')).whiteSpace"))
        .toBe(mode.startsWith('default editor CSS') ? 'normal' : 'break-spaces');
      const nodes = await call<SerializedNode[]>('page.snapshot', { targetId: targets.webview });
      const matches = nodes.filter(node => node.visible && node.role === 'textbox' && node.name === 'Dispatch note');
      expect(matches).toHaveLength(1);
      const locator = { role: matches[0].role, name: matches[0].name };
      const result = await replay('webview', { id: 'save-note', source: 'agent', type: 'fill', locator, params: { value } });
      expect.soft(result, JSON.stringify(result)).toMatchObject(rewrite ? { ok: false, failedStepId: 'save-note' } : { ok: true });
      const final = rewrite ? normalized : value;
      expect.soft(await inspect('webview', read)).toEqual({
        ...original, value: final, inputs: [value], rewrites: rewrite ? 1 : 0, receipt: 'Saved [' + final + ']',
      });
      expect(await inspect('page', read)).toEqual(original);
    }, 30_000);

    afterAll(async () => { await inspect('page', "reset('normal')"); await inspect('webview', "reset('normal')"); });
  });

  describe('public screenshot of a native guest', () => {
    const title = 'Confirm shipment';
    const subjectColor = [36, 83, 124, 255];
    const peerColor = [29, 106, 65, 255];
    const hostColor = [111, 62, 43, 255];
    const box = { x: 154, y: 42, w: 96, h: 44 };
    function draw(background: number[], left: number) {
      return `(() => {
        const surface = document.createElement('div');
        surface.id = 'photo-fixture';
        surface.style.cssText = 'position:fixed;inset:0;z-index:100;background:rgb(${background.slice(0, 3).join(',')})';
        for (const [name, x] of [['Cancel', 10], [${JSON.stringify(title)}, ${left}]]) {
          const button = document.createElement('button');
          button.textContent = name;
          button.style.cssText = 'position:absolute;left:'+x+'px;top:${box.y}px;width:${box.w}px;height:${box.h}px;margin:0;border:0;background:rgb(196,185,160);color:black';
          surface.append(button);
        }
        document.body.append(surface);
      })()`;
    }
    const rgba = (png: PNG, x: number, y: number) => [...png.data.subarray(4 * (y * png.width + x), 4 * (y * png.width + x) + 4)];
    async function screenshot(id: string, highlight?: Locator) {
      const result = await call<{ pngBase64: string; byteLength: number }>('page.screenshot', { targetId: id, ...(highlight ? { highlight } : {}) });
      const bytes = Buffer.from(result.pngBase64, 'base64');
      expect(bytes.length).toBe(result.byteLength);
      return PNG.sync.read(bytes);
    }

    describe('native guest element image identity', () => {
      const open = { role: 'button', name: 'Open Cobalt' };
      // The workbench socket exposes element crops. MCP page.screenshot only takes a highlight.
      const capture = (element: Locator, savePath?: string) =>
        rpc.call<{ __base64: string }>('screenshot', [{ target: targets.webview, element, savePath }]);

      beforeAll(async () => {
        await inspect('webview', `(() => {
          reset('normal');
          document.querySelector('#first').setAttribute('aria-label', 'Open Cobalt');
          document.querySelector('#first').style.background = 'red';
          document.querySelector('#second').style.background = 'blue';
        })()`);
      });
      afterAll(async () => { await inspect('webview', "reset('normal')"); });

      it.each([
        { ...open, css: '#second' }, { ...open, xpath: '//*[@id="second"]' }, exact,
        { css: 'section button', testId: 'cobalt' }, { xpath: '//section/button', testId: 'cobalt' },
      ])('crops the blue button for %j', async locator => {
        const image = PNG.sync.read(Buffer.from((await capture(locator)).__base64, 'base64'));
        expect([image.width, image.height, rgba(image, 5, 5)]).toEqual([150, 38, [0, 0, 255, 255]]);
      });

      it.each([
        { key: 'ambiguous', locator: open },
        { key: 'css-name', locator: { ...open, css: '#outside' } },
        { key: 'xpath-name', locator: { ...open, xpath: '//*[@id="outside"]' } },
        { key: 'css-role', locator: { ...open, css: '#second', role: 'link' } },
        { key: 'xpath-role', locator: { ...open, xpath: '//*[@id="second"]', role: 'link' } },
        { key: 'css-xpath', locator: { css: '#first', xpath: '//*[@id="second"]' } },
      ])('rejects $key without returning or saving a different image', async ({ key, locator }) => {
        const file = join(profile, 'rejected-' + key + '.png');
        await expect.soft(capture(locator, file).then(result => result?.__base64?.length)).rejects.toThrow();
        await expect(readFile(file).then(bytes => bytes.length)).rejects.toMatchObject({ code: 'ENOENT' });
      });

      it('follows a recorded button when its sibling takes its previous position', async () => {
        await inspect('webview', "document.querySelector('#first').removeAttribute('aria-label')");
        try {
          const locator = { ...open, css: 'main > section > button:nth-of-type(1)' };
          const image = PNG.sync.read(Buffer.from((await capture(locator)).__base64, 'base64'));
          expect([image.width, image.height, rgba(image, 5, 5)]).toEqual([150, 38, [0, 0, 255, 255]]);
        } finally {
          await inspect('webview', "document.querySelector('#first').setAttribute('aria-label', 'Open Cobalt')");
        }
      });
    });

    it('keeps simultaneous unmarked host shots free of a guest highlight', async () => {
      const view = page.locator('webview').first();
      const previous = await view.getAttribute('style');
      const grab = async (targetId: string, highlight?: Locator) => {
        const shot = await call<{ pngBase64: string }>('page.screenshot', { targetId, ...(highlight && { highlight }) });
        return PNG.sync.read(Buffer.from(shot.pngBase64, 'base64'));
      };
      const x = 92, y = 45, w = 104, h = 42;
      const guestOrigin = { x: 125, y: 130 };
      const slice = (pic: PNG, left: number, top: number) => {
        const crop = new PNG({ width: w + 8, height: h + 8 });
        PNG.bitblt(pic, crop, left + x - 4, top + y - 4, crop.width, crop.height, 0, 0);
        return crop.data;
      };
      const changed = (before: Buffer, after: Buffer) => {
        let pixels = 0;
        for (let i = 0; i < before.length; i += 4) {
          if (!before.subarray(i, i + 4).equals(after.subarray(i, i + 4))) pixels++;
        }
        return pixels;
      };
      try {
        await view.evaluate(el => el.setAttribute('style', 'position:fixed;left:125px;top:130px;width:360px;height:210px;z-index:101'));
        await inspect('webview', `(() => {
          const palette=document.createElement('section'); palette.id='guest-concurrent-preview';
          palette.style.cssText='position:fixed;inset:0;z-index:100;background:rgb(32,84,107)';
          const badge=document.createElement('button'); badge.dataset.testid='merchandise-preview';
          badge.setAttribute('aria-label','Show merchandise');
          badge.style.cssText='position:absolute;left:92px;top:45px;width:104px;height:42px;border:0;margin:0;background:rgb(204,143,75)';
          palette.append(badge); document.body.append(palette);
        })()`);
        const original = slice(await grab(targets.webview), 0, 0);
        const hostReference = slice(await grab(targets.page), guestOrigin.x, guestOrigin.y);
        expect([...original.subarray(0, 4)]).toEqual([32, 84, 107, 255]);
        const inside = 4 * (10 * (w + 8) + 10);
        expect([...original.subarray(inside, inside + 4)]).toEqual([204, 143, 75, 255]);
        expect(changed(original, hostReference)).toBe(0);
        const locator = { testId: 'merchandise-preview' };
        for (const delay of [0, 8, 20]) {
          const [marked, ...hosts] = await Promise.all([
            grab(targets.webview, locator),
            ...[delay, delay + 5, delay + 10].map(async wait => {
              await new Promise(resolve => setTimeout(resolve, wait));
              return grab(targets.page);
            }),
          ]);
          const markedCrop = slice(marked, 0, 0);
          const edge = 4 * ((h / 2 + 4) * (w + 8) + 4);
          const markColor = markedCrop.subarray(edge, edge + 4);
          expect(markColor.equals(original.subarray(edge, edge + 4))).toBe(false);
          for (const photo of hosts) {
            const hostCrop = slice(photo, guestOrigin.x, guestOrigin.y);
            const altered = changed(hostReference, hostCrop);
            let borderPixels = 0;
            for (let i = 0; i < hostCrop.length; i += 4) if (markColor.equals(hostCrop.subarray(i, i + 4))) borderPixels++;
            expect.soft(altered, `changed pixels in the unmarked host crop (${borderPixels} match the guest border)`).toBe(0);
          }
        }
        const after = slice(await grab(targets.page), guestOrigin.x, guestOrigin.y);
        expect(changed(after, hostReference)).toBe(0);
      } finally {
        await inspect('webview', "document.getElementById('guest-concurrent-preview')?.remove()");
        await view.evaluate((el, style) => { if (style === null) el.removeAttribute('style'); else el.setAttribute('style', style); }, previous);
      }
    }, 30_000);
    it.each(['viewport', 'highlight', 'retired target'])('%s', async mode => {
      const originalGuest = page.locator('webview').first();
      const oldStyle = await originalGuest.getAttribute('style');
      const subject = page.locator('#photo-subject');
      const nativePng = async (id: number) => {
        const data = await app.evaluate(async ({ webContents }, nativeId) => {
          const contents = webContents.fromId(nativeId);
          if (!contents) throw new Error('Missing fixture WebContents');
          return (await contents.capturePage()).toPNG().toString('base64');
        }, id);
        return PNG.sync.read(Buffer.from(data, 'base64'));
      };
      try {
        await inspect('page', draw(hostColor, 42));
        await inspect('webview', draw(peerColor, 110));
        await originalGuest.evaluate(el => { el.setAttribute('style', 'position:fixed;left:445px;top:130px;width:340px;height:220px;z-index:101'); });
        const subjectContents = await page.evaluate(async () => {
          const guest = document.createElement('webview') as Guest & { getWebContentsId(): number };
          guest.id = 'photo-subject';
          guest.style.cssText = 'position:fixed;left:40px;top:130px;width:300px;height:180px;z-index:101';
          const ready = new Promise<void>(done => guest.addEventListener('dom-ready', () => done(), { once: true }));
          guest.setAttribute('src', new URL('ledger.html?photo-subject', location.href).href);
          document.body.append(guest);
          await ready;
          return guest.getWebContentsId();
        });
        await subject.evaluate((el, code) => (el as Guest).executeJavaScript(code), draw(subjectColor, box.x));
        const peerContents = await originalGuest.evaluate(el => (el as Guest & { getWebContentsId(): number }).getWebContentsId());
        const hostContents = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.id);
        const raw = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json() as Array<Target & { url: string }>;
        const native = raw.filter(entry => entry.type === 'webview' && entry.url.endsWith('?photo-subject'));
        expect(native).toHaveLength(1);
        const id = native[0].id;
        await vi.waitFor(async () => expect(await call<Target[]>('app.list_targets', {})).toContainEqual(expect.objectContaining({ id, type: 'webview' })));
        const coordinates = await subject.evaluate((el, name) => (el as Guest).executeJavaScript(`(() => {
          const b = [...document.querySelectorAll('#photo-fixture button')].find(b => b.textContent === ${JSON.stringify(name)}).getBoundingClientRect();
          return [innerWidth, innerHeight, b.x, b.y, b.width, b.height];
        })()`), title);
        expect(coordinates).toEqual([300, 180, box.x, box.y, box.w, box.h]);
        // Sample the independent Electron surfaces before testing MCP, including the two mutually exclusive guest identities.
        await vi.waitFor(async () => {
          for (const [contents, color] of [[hostContents, hostColor], [peerContents, peerColor], [subjectContents, subjectColor]] as const) {
            expect(rgba(await nativePng(contents), 6, 7)).toEqual(color);
          }
        }, { timeout: 5000 });
        const withoutMark = await nativePng(subjectContents);
        const peerSnapshot = await call<SerializedNode[]>('page.snapshot', { targetId: targets.webview });
        expect(peerSnapshot).toContainEqual(expect.objectContaining({ role: 'button', name: title, visible: true }));
        if (mode === 'retired target') {
          await subject.evaluate(el => el.remove());
          await vi.waitFor(async () => expect((await call<Target[]>('app.list_targets', {})).map(t => t.id)).not.toContain(id));
          const reply = await client.callTool({ name: 'page.screenshot', arguments: { targetId: id, highlight: { role: 'button', name: title } } });
          expect(reply.isError).toBe(true);
          expect(rgba(await nativePng(peerContents), 6, 7)).toEqual(peerColor);
          return;
        }
        const marked = mode === 'highlight';
        const png = await screenshot(id, marked ? { role: 'button', name: title } : undefined);
        expect([png.width, png.height]).toEqual([300, 180]);
        expect(rgba(png, 6, 7)).toEqual(subjectColor);
        const midpoints = [[box.x + box.w / 2, box.y], [box.x + box.w / 2, box.y + box.h - 1],
          [box.x, box.y + box.h / 2], [box.x + box.w - 1, box.y + box.h / 2]];
        for (const [x, y] of midpoints) {
          const sample = rgba(png, x, y);
          if (marked) expect(sample, `selected button edge at ${x},${y}`).not.toEqual(rgba(withoutMark, x, y));
          else expect(sample).toEqual(rgba(withoutMark, x, y));
        }
        if (marked) expect(rgba(png, box.x, box.y + 10)).not.toEqual(rgba(png, box.x + 8, box.y + 10));
        expect(rgba(png, 10, box.y + box.h / 2)).toEqual(rgba(withoutMark, 10, box.y + box.h / 2));
        // The captured overlay is transient. After the response every native surface has its own original pixels.
        await vi.waitFor(async () => expect((await nativePng(subjectContents)).data.equals(withoutMark.data)).toBe(true));
        for (const [contents, x] of [[hostContents, 42], [peerContents, 110]] as const) {
          expect(rgba(await nativePng(contents), x, box.y + box.h / 2)).toEqual([196, 185, 160, 255]);
        }
      } finally {
        await page.evaluate(() => document.getElementById('photo-subject')?.remove());
        await inspect('webview', "document.getElementById('photo-fixture')?.remove()");
        await originalGuest.evaluate((el, style) => { if (style === null) el.removeAttribute('style'); else el.setAttribute('style', style); }, oldStyle);
        await inspect('page', "document.getElementById('photo-fixture')?.remove()");
      }
    }, 30_000);
  });

  describe('native guest shipment evidence and capture boundaries', () => {
    const beforeColor = [35, 78, 120, 255], afterColor = [51, 106, 71, 255];
    const peerColor = [141, 76, 43, 255], hostColor = [87, 58, 107, 255];
    const buttonColor = [210, 180, 145, 255], statusColor = [168, 156, 96, 255];
    const rgba = (png: PNG, x: number, y: number) => [...png.data.subarray(4 * (y * png.width + x), 4 * (y * png.width + x) + 4)];
    const png = (photo: string) => PNG.sync.read(Buffer.from(photo.replace(/^data:image\/png;base64,/, ''), 'base64'));
    const peer = () => page.locator('#shipment-photo-peer');
    const onPeer = (code: string) => peer().evaluate((el, source) => (el as Guest).executeJavaScript(source), code);
    let peerTarget: string;
    let originalGuestStyle: string | null;
    function arrange(background: number[], x: number) {
      return `(() => {
        document.getElementById('shipment-photo')?.remove();
        const layer = document.createElement('section');
        layer.id = 'shipment-photo';
        layer.style.cssText = 'position:fixed;inset:0;z-index:100;background:rgb(${background.slice(0,3).join(',')})';
        const submit = document.createElement('button'), status = document.createElement('button');
        submit.textContent = 'Post shipment'; status.textContent = 'Ready';
        status.dataset.testid = 'shipment-receipt';
        submit.style.cssText = 'position:absolute;left:${x}px;top:40px;width:100px;height:46px;margin:0;border:0;background:rgb(${buttonColor.slice(0,3).join(',')})';
        status.style.cssText = 'position:absolute;left:95px;top:121px;width:124px;height:42px;margin:0;border:0;background:rgb(${statusColor.slice(0,3).join(',')})';
        window.postedShipments = 0;
        submit.addEventListener('click', () => {
          window.postedShipments++; submit.remove();
          status.textContent = 'Awaiting carrier';
          layer.style.background = 'rgb(${afterColor.slice(0,3).join(',')})';
        });
        layer.append(submit, status); document.body.append(layer);
      })()`;
    }
    beforeAll(async () => {
      const selected = page.locator('webview').first();
      originalGuestStyle = await selected.getAttribute('style');
      await selected.evaluate(el => el.setAttribute('style', 'position:fixed;left:24px;top:130px;width:400px;height:210px;z-index:101'));
      await page.evaluate(async () => {
        const guest = document.createElement('webview');
        guest.id = 'shipment-photo-peer'; guest.style.cssText = 'position:fixed;left:450px;top:400px;width:310px;height:200px;z-index:101';
        const ready = new Promise<void>(done => guest.addEventListener('dom-ready', () => done(), { once: true }));
        guest.setAttribute('src', new URL('ledger.html?shipment-photo-peer', location.href).href);
        document.body.append(guest); await ready;
      });
      const native = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json() as Array<Target & { url: string }>;
      const matches = native.filter(t => t.type === 'webview' && t.url.endsWith('?shipment-photo-peer'));
      expect(matches).toHaveLength(1);
      peerTarget = matches[0].id;
      await vi.waitFor(async () => expect(await call<Target[]>('app.list_targets', {})).toContainEqual(expect.objectContaining({ id: peerTarget })));
    });
    afterAll(async () => {
      await page.evaluate(() => document.getElementById('shipment-photo-peer')?.remove());
      await page.locator('webview').first().evaluate((el, style) => {
        if (style === null) el.removeAttribute('style'); else el.setAttribute('style', style);
      }, originalGuestStyle);
      await inspect('page', "document.getElementById('shipment-photo')?.remove()");
      await inspect('webview', "document.getElementById('shipment-photo')?.remove()");
    });

    it('saves the disappearing button before dispatch and the failed receipt after dispatch in one Script', async () => {
      await inspect('page', arrange(hostColor, 32)); await onPeer(arrange(peerColor, 60)); await inspect('webview', arrange(beforeColor, 146));
      // Both guest surfaces must be displayed above the independently colored host fixture.
      expect(await page.evaluate(() => [...document.querySelectorAll('webview')].map(el => {
        const bounds = el.getBoundingClientRect();
        return document.elementFromPoint(bounds.x + 10, bounds.y + 10) === el;
      }))).toEqual([true, true]);
      const size = await inspect<number[]>('webview', '[innerWidth, innerHeight]');
      const result = await replay('webview',
        { id: 'post-shipment', source: 'agent', type: 'click', locator: { role: 'button', name: 'Post shipment' } },
        { id: 'verify-carrier', source: 'agent', type: 'assert',
          expect: { kind: 'textContains', locator: { testId: 'shipment-receipt' }, value: 'Accepted by carrier' } });
      expect(result).toMatchObject({ ok: false, failedStepId: 'verify-carrier' });
      expect(await inspect('webview', "[postedShipments, document.querySelector('#shipment-photo button').textContent]")).toEqual([1, 'Awaiting carrier']);
      expect(await inspect('page', 'postedShipments')).toBe(0); expect(await onPeer('postedShipments')).toBe(0);
      const session = await rpc.call<import('../src/session/shared-state').SessionSnapshot>('session.state');
      expect(session.run?.steps).toEqual({ 'post-shipment': 'pass', 'verify-carrier': 'fail' });
      const saved = session.script?.shots?.['post-shipment'];
      const exported = await call<{ json: string }>('script.export', { script: session.script });
      const imported = await call<{ shots?: Record<string, string> }>('script.import', { json: exported.json });
      const failure = session.run?.failure;
      expect.soft(saved).toEqual(expect.stringMatching(/^data:image\/png;base64,/));
      expect.soft(imported.shots?.['post-shipment']).toEqual(saved);
      expect.soft(failure, failure?.error).toMatchObject({ stepId: 'verify-carrier', target: targets.webview,
        rect: { x: 95, y: 121, width: 124, height: 42, viewportWidth: size[0], viewportHeight: size[1] } });
      expect.soft(failure?.pngBase64, failure?.error).toBeTruthy();
      if (saved) {
        const image = png(saved);
        expect([image.width, image.height]).toEqual(size);
        expect(rgba(image, 4, 5)).toEqual(beforeColor);
        for (const [x, y] of [[146, 61], [245, 61], [196, 40], [196, 85]]) expect(rgba(image, x, y)).not.toEqual(buttonColor);
        expect(rgba(image, 146, 48)).not.toEqual(rgba(image, 154, 48));
        expect(rgba(image, 95, 140)).toEqual(statusColor);
      }
      if (failure?.pngBase64) {
        const image = png(failure.pngBase64);
        expect([image.width, image.height]).toEqual(size);
        expect(rgba(image, 4, 5)).toEqual(afterColor);
        expect(rgba(image, 155, 48)).toEqual(afterColor);
        expect(rgba(image, 99, 125)).toEqual(statusColor);
      }
    }, 30_000);

    it('concurrent highlighted captures retain each guest and the current revision', async () => {
      const dimensions = await inspect<number[]>('webview', '[innerWidth, innerHeight]');
      const highlight = { role: 'button', name: 'Post shipment' };
      for (const shift of [0, 27]) {
        const firstColor = [beforeColor[0] + shift, ...beforeColor.slice(1)];
        const secondColor = [peerColor[0] + shift, ...peerColor.slice(1)];
        await inspect('webview', arrange(firstColor, 146 + shift)); await onPeer(arrange(secondColor, 60 + shift));
        const take = (id: string) => call<{ pngBase64: string }>('page.screenshot', { targetId: id, highlight });
        const [first, second] = await Promise.all([take(targets.webview), take(peerTarget)]);
        for (const [photo, color, x, size] of [[first, firstColor, 146 + shift, dimensions], [second, secondColor, 60 + shift, [310, 200]]] as const) {
          const image = png(photo.pngBase64);
          expect([image.width, image.height]).toEqual(size);
          expect(rgba(image, 4, 5)).toEqual(color);
          expect(rgba(image, x, 48)).not.toEqual(buttonColor);
          expect(rgba(image, x, 48)).not.toEqual(rgba(image, x + 8, 48));
          expect(rgba(image, 95, 140)).toEqual(statusColor);
        }
      }
    }, 30_000);

    it('compares the moving guest button itself against the approved pixels', async () => {
      const w = 56, h = 32, y = 60, stops = [25, 150, 275];
      const yellow = [231, 187, 42, 255], background = [34, 57, 82, 255];
      const directory = join(sourceRoot, 'scripts/baselines');
      await mkdir(directory, { recursive: true });
      const folder = await mkdtemp(join(directory, 'moving-guest-'));
      const compare = (baseline: string) => replay('webview', { id: 'check-moving-tag', type: 'assert', source: 'agent',
        expect: { kind: 'screenshotMatches', locator: { testId: 'dispatch-tag' }, value: basename(folder) + '/' + baseline } });
      try {
        for (const [name, rgba] of [['yellow', yellow], ['background', background]] as const) {
          const sample = new PNG({ width: w, height: h });
          for (let i = 0; i < sample.data.length; i += 4) sample.data.set(rgba, i);
          await writeFile(join(folder, name + '.png'), PNG.sync.write(sample));
        }
        await inspect('webview', `(() => {
          const tray = document.createElement('section');
          tray.id='moving-guest-tray'; tray.style.cssText='position:fixed;inset:0;z-index:200;background:rgb(34,57,82)';
          const button=document.createElement('button'); button.dataset.testid='dispatch-tag'; button.setAttribute('aria-label','Dispatch tag');
          button.style.cssText='appearance:none;position:absolute;left:25px;top:60px;width:56px;height:32px;border:0;border-radius:0;margin:0;padding:0;background:rgb(231,187,42)';
          tray.append(button); document.body.append(tray);
          const positions=[25,150,275]; window.dispatchTagMotion={frames:0, positions:[], outside:0};
          window.advanceDispatchTag=() => {
            const motion=window.dispatchTagMotion;
            const x=positions[++motion.frames % positions.length]; button.style.left=x+'px';
            if (!motion.positions.includes(x)) motion.positions.push(x);
            const box=button.getBoundingClientRect();
            if (box.left<0 || box.top<0 || box.right>innerWidth || box.bottom>innerHeight) motion.outside++;
            motion.raf=requestAnimationFrame(window.advanceDispatchTag);
          };
        })()`);
        expect(await compare('yellow')).toMatchObject({ ok: true });
        expect(await compare('background')).toMatchObject({ ok: false, failedStepId: 'check-moving-tag' });
        await inspect('webview', 'window.advanceDispatchTag()');
        const nativeId = await page.locator('webview').first().evaluate(el => (el as Guest & { getWebContentsId(): number }).getWebContentsId());
        for (let n = 0; n < 3; n++) {
          const bytes = await app.evaluate(async ({ webContents }, id) => (await webContents.fromId(id)!.capturePage()).toPNG().toString('base64'), nativeId);
          const photo = png(bytes);
          const centers = stops.map(x => rgba(photo, x + w / 2, y + h / 2));
          expect(centers.filter(pixel => String(pixel) === String(yellow))).toHaveLength(1);
          expect(centers.filter(pixel => String(pixel) === String(background))).toHaveLength(2);
        }
        const falseMatches: number[] = [];
        for (let n = 1; n <= 12; n++) {
          const result = await compare('background');
          if (result.ok) falseMatches.push(n);
          else expect(result.failedStepId).toBe('check-moving-tag');
        }
        const motion = await inspect<{ positions: number[]; frames: number; outside: number }>('webview', 'window.dispatchTagMotion');
        expect(motion.positions.sort((a, b) => a - b)).toEqual(stops);
        expect(motion.frames).toBeGreaterThan(12);
        expect(motion.outside).toBe(0);
        expect(falseMatches, 'runs approving plain background while the yellow button remains visible').toEqual([]);
      } finally {
        await inspect('webview', "cancelAnimationFrame(window.dispatchTagMotion?.raf); document.getElementById('moving-guest-tray')?.remove()");
        await rm(folder, { recursive: true, force: true });
      }
    }, 45_000);
    it('returns the full scrollable guest and its fixed marker once, or explicitly declines without disturbing it', async () => {
      await inspect('webview', `(async () => {
        document.getElementById('shipment-photo')?.remove();
        const section = document.createElement('section');
        section.id = 'shipment-scroll'; section.style.cssText = 'position:absolute;z-index:99;left:0;top:0;width:100%;height:1040px;background:rgb(30,70,110)';
        for (const [position, top, color] of [['absolute',15,'rgb(176,27,94)'],['absolute',990,'rgb(31,165,82)'],['fixed',35,'rgb(199,95,15)']]) {
          const bar = document.createElement('span');
          bar.style.cssText = 'position:'+position+';left:20px;top:'+top+'px;width:26px;height:14px;background:'+color;
          section.append(bar);
        }
        const focus = document.createElement('input'); focus.id='shipping-filter'; focus.value='Unsent';
        focus.style.cssText='position:absolute;left:80px;top:260px'; section.append(focus); document.body.append(section);
        focus.focus({preventScroll:true}); window.scrollTo(0,207);
        window.nextShipmentFrame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await window.nextShipmentFrame();
        window.shipmentSurfaceEvents = [];
        window.onShipmentSurfaceChange = event => window.shipmentSurfaceEvents.push(event.type);
        window.addEventListener('scroll', window.onShipmentSurfaceChange); window.addEventListener('resize', window.onShipmentSurfaceChange);
      })()`);
      const read = "[scrollY, document.activeElement?.id, document.getElementById('shipping-filter').value, ...window.shipmentSurfaceEvents]";
      try {
        const original = await inspect('webview', read);
        expect(original).toEqual([207, 'shipping-filter', 'Unsent']);
        const [w, h, viewportHeight] = await inspect<number[]>('webview', '[document.documentElement.scrollWidth, document.documentElement.scrollHeight, innerHeight]');
        expect(h).toBeGreaterThan(viewportHeight * 2);
        const response = await client.callTool({ name: 'page.screenshot', arguments: { targetId: targets.webview, fullPage: true } });
        await inspect('webview', 'window.nextShipmentFrame()');
        expect.soft(await inspect('webview', read)).toEqual(original);
        const text = (response.content as Array<{ type: string; text?: string }>).find(part => part.type === 'text')?.text;
        expect(text).toBeTruthy();
        if (response.isError) {
          expect(text).toMatch(/full.?page|整页|全页|完整页面/i);
        } else {
          const image = png(JSON.parse(text!).pngBase64);
          expect([image.width, image.height]).toEqual([w, h]);
          expect(rgba(image, 27, 20)).toEqual([176, 27, 94, 255]);
          expect(rgba(image, 27, 995)).toEqual([31, 165, 82, 255]);
          const fixedRows = Array.from({ length: h }, (_, y) => y).filter(y => rgba(image, 27, y).join(',') === '199,95,15,255');
          expect(fixedRows).toHaveLength(14);
          expect(fixedRows[13] - fixedRows[0]).toBe(13);
        }
      } finally {
        await inspect('webview', `window.removeEventListener('scroll',window.onShipmentSurfaceChange); window.removeEventListener('resize',window.onShipmentSurfaceChange);
          document.getElementById('shipment-scroll')?.remove(); window.scrollTo(0,0)`);
      }
    }, 30_000);
  });

  describe('same-origin Playwright Frame fallback', () => {
    beforeAll(async () => {
      await page.evaluate(() => {
        const frame = document.createElement('iframe');
        frame.name = 'fallback-ledger';
        frame.src = 'ledger.html?frame';
        frame.style.cssText = 'width: 760px; height: 250px';
        document.querySelector('webview')!.before(frame);
      });
      const child = page.frameLocator('iframe[name="fallback-ledger"]');
      await child.locator('#first').evaluate(button => { button.textContent = 'Review child ledger'; });
      // Advertise the owned browser's real socket without its optional /json target list.
      // This makes public app.connect enumerate Playwright Frames, including our named child.
      const version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).text();
      fallbackEndpoint = createHttpServer((req, res) => {
        if (req.url?.replace(/\/$/, '') === '/json/version') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(version);
        } else {
          res.writeHead(404).end();
        }
      });
      await new Promise<void>((resolve, reject) => fallbackEndpoint!.once('error', reject).listen(0, '127.0.0.1', resolve));
      const fallbackPort = (fallbackEndpoint.address() as AddressInfo).port;
      await call('app.connect', { port: fallbackPort });
      const list = await call<Target[]>('app.list_targets', {});
      // The iframe and native guest share a document title. Only the iframe offers this action.
      const frames: Target[] = [];
      for (const entry of list.filter(t => t.type === 'webview')) {
        const nodes = await call<SerializedNode[]>('page.snapshot', { targetId: entry.id });
        if (nodes.some(n => n.visible && n.role === 'button' && n.name === 'Review child ledger')) frames.push(entry);
      }
      expect(frames, JSON.stringify(list)).toHaveLength(1);
      targets.frame = frames[0].id;
    });
    it.each(['covered', 'moved'])('keeps Frame input out of the host when hover leaves the frame %s', async mode => {
      const selector = 'iframe[name="fallback-ledger"]';
      const embed = page.locator(selector);
      const previous = await embed.getAttribute('style');
      await page.mouse.move(720, 620);
      try {
        await embed.evaluate(frame => {
          frame.setAttribute('style', 'position:fixed;left:40px;top:35px;width:240px;height:140px;border:0;z-index:600');
          const trap = document.createElement('button');
          trap.id = 'host-delete';
          trap.textContent = 'Delete shipment';
          trap.dataset.events = '';
          trap.style.cssText = 'position:fixed;left:40px;top:35px;width:240px;height:140px;z-index:599;margin:0';
          for (const event of ['pointerdown', 'click']) trap.addEventListener(event, e => {
            if (e.isTrusted) trap.dataset.events += e.type + ' ';
          });
          document.body.append(trap);
        });
        const row = page.frameLocator(selector).locator('main');
        await row.evaluate((main, mode) => {
          main.innerHTML = '<button data-testid="open-shipment">Open shipment 18</button><output></output>';
          const action = main.querySelector('button')!;
          const frame = window.frameElement as HTMLIFrameElement;
          action.addEventListener('pointermove', () => {
            frame.dataset.hoverChange = mode;
            if (mode === 'moved') frame.style.left = '375px';
            else frame.ownerDocument.getElementById('host-delete')!.style.zIndex = '601';
          }, { once: true });
          for (const name of ['pointerdown', 'click']) action.addEventListener(name, e => {
            if (e.isTrusted) main.querySelector('output')!.append(e.type + ' shipment-18 ');
          });
        }, mode);
        const result = await replay('frame', { id: 'open-shipment', type: 'click', source: 'agent', locator: { testId: 'open-shipment' } });
        expect.soft(await embed.getAttribute('data-hover-change')).toBe(mode);
        expect.soft(await page.locator('#host-delete').getAttribute('data-events')).toBe('');
        expect.soft(await row.locator('output').textContent()).toBe(mode === 'moved' ? 'pointerdown shipment-18 click shipment-18 ' : '');
        expect(result).toMatchObject(mode === 'moved' ? { ok: true } : { ok: false, failedStepId: 'open-shipment' });
      } finally {
        await page.locator('#host-delete').evaluate(el => el.remove());
        await embed.evaluate((el, style) => {
          el.removeAttribute('data-hover-change');
          if (style === null) el.removeAttribute('style'); else el.setAttribute('style', style);
        }, previous);
        await inspect('frame', "reset('normal')");
      }
    }, 30_000);
    it.each(['unmarked screenshot', 'marked screenshot', 'failed condition scene'])('uses the selected Frame coordinates for its %s', async mode => {
      const embed = page.locator('iframe[name="fallback-ledger"]');
      const previous = await embed.getAttribute('style');
      const locator = { testId: 'frame-audit' };
      const frameBackground = [37, 78, 130, 255];
      const hostBackground = [96, 48, 32, 255];
      const swatch = [192, 171, 72, 255];
      const rgba = (png: PNG, x: number, y: number) => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4)];
      const layout = (background: number[], color: number[]) => `(() => {
        const layer = document.createElement('div');
        layer.id = 'frame-photograph';
        layer.style.cssText = 'position:fixed;inset:0;z-index:100;background:rgb(${background.slice(0, 3).join(',')})';
        const status = document.createElement('button');
        status.dataset.testid = 'frame-audit';
        status.textContent = 'Awaiting parcel';
        status.style.cssText = 'position:absolute;left:86px;top:56px;width:126px;height:46px;margin:0;padding:0;border:0;background:rgb(${color.slice(0, 3).join(',')})';
        layer.append(status); document.body.append(layer);
      })()`;
      try {
        await inspect('page', layout(hostBackground, [174, 95, 105, 255]));
        await inspect('frame', layout(frameBackground, swatch));
        await embed.evaluate(el => el.setAttribute('style',
          'position:fixed;z-index:101;left:260px;top:180px;width:300px;height:180px;box-sizing:content-box;border:6px solid black'));
        const native = PNG.sync.read(await page.screenshot());
        const offset = await embed.evaluate(el => {
          const r = el.getBoundingClientRect();
          return { x: r.x + el.clientLeft, y: r.y + el.clientTop };
        });
        expect(rgba(native, 5, 7)).toEqual(hostBackground);
        expect(rgba(native, offset.x + 5, offset.y + 7)).toEqual(frameBackground);
        expect(rgba(native, offset.x + 90, offset.y + 60)).toEqual(swatch);
        await rpc.call('selectTarget', [targets.frame]);
        const expectedRect = { x: 86, y: 56, width: 126, height: 46, viewportWidth: 300, viewportHeight: 180 };
        expect(await rpc.call('locateVisual', [locator])).toMatchObject(expectedRect);
        let bytes: string;
        if (mode === 'failed condition scene') {
          const result = await replay('frame', { id: 'check-parcel', source: 'agent', type: 'assert',
            expect: { kind: 'textContains', locator, value: 'Confirmed parcel' } });
          expect(result).toMatchObject({ ok: false, failedStepId: 'check-parcel' });
          const session = await rpc.call<import('../src/session/shared-state').SessionSnapshot>('session.state');
          const failure = session.run?.failure;
          expect(failure).toMatchObject({ stepId: 'check-parcel', target: targets.frame, rect: expectedRect });
          expect(failure?.pngBase64).toBeTruthy();
          bytes = failure!.pngBase64!;
        } else {
          const args = mode === 'marked screenshot' ? { targetId: targets.frame, highlight: locator } : { targetId: targets.frame };
          bytes = (await call<{ pngBase64: string }>('page.screenshot', args)).pngBase64;
        }
        const picture = PNG.sync.read(Buffer.from(bytes, 'base64'));
        expect.soft([picture.width, picture.height]).toEqual([expectedRect.viewportWidth, expectedRect.viewportHeight]);
        expect.soft(rgba(picture, 5, 7)).toEqual(frameBackground);
        const points = [[86, 79], [211, 79], [149, 56], [149, 101]];
        for (const [x, y] of points) {
          const reference = rgba(native, offset.x + x, offset.y + y);
          if (mode === 'marked screenshot') expect.soft(rgba(picture, x, y)).not.toEqual(reference);
          else expect.soft(rgba(picture, x, y)).toEqual(reference);
        }
        if (mode === 'marked screenshot') expect(rgba(picture, 86, 68)).not.toEqual(rgba(picture, 94, 68));
        if (mode !== 'marked screenshot') expect(rgba(picture, 90, 60)).toEqual(swatch);
      } finally {
        await inspect('frame', "document.getElementById('frame-photograph')?.remove()");
        await inspect('page', "document.getElementById('frame-photograph')?.remove()");
        await embed.evaluate((el, style) => { if (style === null) el.removeAttribute('style'); else el.setAttribute('style', style); }, previous);
      }
    }, 30_000);
    it('does not approve a covered Frame element from matching host pixels', async () => {
      const baselineRoot = join(sourceRoot, 'scripts/baselines');
      await mkdir(baselineRoot, { recursive: true });
      const folder = await mkdtemp(join(baselineRoot, 'visible-frame-badge-'));
      const embed = page.locator('iframe[name="fallback-ledger"]');
      const previous = await embed.getAttribute('style');
      try {
        const width = 72, height = 42;
        const approved = [35, 133, 89, 255], rejected = [171, 56, 35, 255];
        const baseline = new PNG({ width, height });
        for (let i = 0; i < baseline.data.length; i += 4) baseline.data.set(approved, i);
        await writeFile(join(folder, 'approved.png'), PNG.sync.write(baseline));
        await embed.evaluate(el => el.setAttribute('style', 'position:fixed;z-index:100;left:220px;top:100px;width:300px;height:180px;border:0'));
        const status = page.frameLocator('iframe[name="fallback-ledger"]').locator('[data-testid="approval-swatch"]');
        await inspect('frame', `(() => {
          const box=document.createElement('div'); box.dataset.testid='approval-swatch'; box.setAttribute('aria-label','Shipment approval');
          box.style.cssText='position:fixed;z-index:100;left:72px;top:56px;width:72px;height:42px;background:rgb(35,133,89)';
          document.body.append(box);
        })()`);
        const compare = () => replay('frame', { id: 'confirm-approval', type: 'assert', source: 'agent',
          expect: { kind: 'screenshotMatches', value: basename(folder) + '/approved', locator: { testId: 'approval-swatch' } } });
        const sample = async () => {
          const image = PNG.sync.read(await page.screenshot());
          const i = ((100 + 56 + 8) * image.width + 220 + 72 + 8) * 4;
          return [...image.data.subarray(i, i + 4)];
        };
        expect(await sample()).toEqual(approved);
        const visibleMatch = await compare();
        expect(visibleMatch, visibleMatch.error).toMatchObject({ ok: true });
        await status.evaluate(el => { (el as HTMLElement).style.background = 'rgb(171,56,35)'; });
        expect(await sample()).toEqual(rejected);
        expect(await compare()).toMatchObject({ ok: false, failedStepId: 'confirm-approval' });
        await page.evaluate(() => {
          const mask = document.createElement('div');
          mask.id = 'host-approval-mask';
          mask.style.cssText = 'position:fixed;left:220px;top:100px;width:300px;height:180px;z-index:200;background:rgb(35,133,89)';
          document.body.append(mask);
        });
        expect(await sample()).toEqual(approved);
        expect(await page.evaluate(() => document.elementFromPoint(300, 164)?.id)).toBe('host-approval-mask');
        expect(await status.evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgb(171, 56, 35)');
        expect(await compare()).toMatchObject({ ok: false, failedStepId: 'confirm-approval' });
      } finally {
        await page.evaluate(() => document.getElementById('host-approval-mask')?.remove());
        await inspect('frame', `document.querySelector('[data-testid="approval-swatch"]')?.remove()`);
        await embed.evaluate((el, style) => { if (style === null) el.removeAttribute('style'); else el.setAttribute('style', style); }, previous);
        await rm(folder, { recursive: true, force: true });
      }
    }, 30_000);
    it.each(['textarea', 'EditContext'])('updates and clears the selected Frame shipment note without writing to the host (%s)', async kind => {
      const setup = `(() => {
        const form = document.createElement('section');
        form.id = 'shipment-form';
        document.body.prepend(form);
        const field = document.createElement(${JSON.stringify(kind === 'textarea' ? 'textarea' : 'div')});
        field.setAttribute('role', 'textbox');
        field.setAttribute('aria-label', 'Shipment note');
        field.tabIndex = 0;
        field.style.cssText = 'display:block;width:250px;height:32px';
        const receipt = document.createElement('output');
        let model = 'Original note';
        const writes = [];
        const commit = text => { model = text; writes.push(text); receipt.textContent = text; };
        receipt.textContent = model;
        form.append(field, receipt);
        if (field instanceof HTMLTextAreaElement) {
          field.value = model;
          field.addEventListener('input', () => commit(field.value));
        } else {
          const ec = new EditContext({ text: model, selectionStart: model.length, selectionEnd: model.length });
          field.editContext = ec;
          ec.addEventListener('textupdate', event => {
            commit(model.slice(0, event.updateRangeStart) + event.text + model.slice(event.updateRangeEnd));
            ec.updateSelection(event.selectionStart, event.selectionEnd);
          });
          field.addEventListener('keydown', event => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
              event.preventDefault();
              ec.updateSelection(0, model.length);
            } else if (event.key === 'Backspace') {
              event.preventDefault();
              const start = ec.selectionStart, end = ec.selectionEnd;
              ec.updateText(start, end, '');
              ec.updateSelection(start, start);
              commit(model.slice(0, start) + model.slice(end));
            }
          });
        }
        window.shipmentNote = () => ({ value: field.value ?? field.editContext.text, writes, receipt: receipt.textContent });
      })()`;
      const initial = { value: 'Original note', writes: [], receipt: 'Original note' };
      try {
        await inspect('page', setup);
        await inspect('frame', setup);
        expect(await inspect('page', 'shipmentNote()')).toEqual(initial);
        expect(await inspect('frame', 'shipmentNote()')).toEqual(initial);
        const notes = await call<SerializedNode[]>('page.snapshot', { targetId: targets.frame });
        const fields = notes.filter(n => n.visible && n.role === 'textbox' && n.name === 'Shipment note');
        expect(fields).toHaveLength(1);
        const locator = { role: fields[0].role, name: fields[0].name, textExact: true };
        const revised = '修订🙂';
        const checkReceipt = (id: string, value: string): Step => ({
          id, source: 'agent', type: 'assert', expect: {
            kind: 'expr', value: "document.querySelector('#shipment-form output').textContent === " + JSON.stringify(value),
          },
        });
        const result = await replay('frame',
          { id: 'set-frame-note', type: 'fill', source: 'agent', locator, params: { value: revised } },
          checkReceipt('check-frame-revision', revised),
          { id: 'clear-frame-note', type: 'fill', source: 'agent', locator, params: { value: '' } },
          checkReceipt('check-frame-clear', ''));
        expect.soft(result, JSON.stringify(result)).toEqual({ ok: true });
        expect.soft(await inspect('frame', 'shipmentNote()')).toEqual({ value: '', writes: [revised, ''], receipt: '' });
        expect(await inspect('page', 'shipmentNote()')).toEqual(initial);
      } finally {
        await inspect('frame', "document.getElementById('shipment-form')?.remove()");
        await inspect('page', "document.getElementById('shipment-form')?.remove()");
      }
    }, 30_000);
    it.each([false, true])('delegated card with an independent Archive button (fully covered=%s)',
      covered => checkDelegatedCard('frame', covered));
    it.each([false, true])('opens a row by test id without pressing Archive (fully covered=%s)',
      covered => checkDelegatedCard('frame', covered, { testId: 'cobalt-row' }));
    checkBroadCss('frame');
    checkLongCaptions('frame');
    checkHoverAndName('frame');
  });
});
