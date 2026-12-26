import type { ChildProcess } from 'node:child_process';
import type { BigIntStats } from 'node:fs';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { _electron, type ElectronApplication } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { SCRIPT_SCHEMA, type Script } from '../src/types/step';
import { readDesktop } from './fixtures/read-desktop';
import { replyText } from './helpers/read-text-failure';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const tool = 'app.restore_window';
const stale = /普通页|当前页|唯一|失效|过期|不存在|未找到|找不到|无效|不匹配|不属于|不一致|已关闭|stale|invalid|not found|current page|unique|no longer/i;
const transport = () => new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'] });
type Target = { type: string; id: string; title: string };
type NativeWindow = { id: number; isVisible(): boolean; isMinimized(): boolean; isMaximized(): boolean; getBounds(): object; changes: string[] };
type View = { id: number; getType(): string; executeJavaScript(code: string): Promise<unknown> };
type Effect = { value: string; receipt: string; events: [string, string, boolean][] };

it('publishes window restoration with an explicit target and optional boolean maximize', async () => {
  const client = new Client({ name: 'restore-discovery', version: '1' });
  try {
    await client.connect(transport());
    const tools = (await client.listTools()).tools.filter(entry => entry.name === tool);
    expect(tools).toHaveLength(1);
    expect(tools[0].inputSchema).toMatchObject({
      type: 'object', required: ['targetId'], properties: { targetId: { type: 'string' }, maximize: { type: 'boolean' } },
    });
  } finally { await client.close(); }
}, 20_000);

describe.runIf(!!executablePath)('Electron restoration through stdio MCP', () => {
  const client = new Client({ name: 'restore-window', version: '1' });
  let app: ElectronApplication, rpc: RpcClient, script: Script;
  let profile: string, identity: BigIntStats, child: ChildProcess, cdpPort: number, main: number, targetId: string, guest: string;
  let owned = false;

  async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const reply = await client.callTool({ name, arguments: args });
    const message = replyText(reply);
    if (reply.isError) throw new Error(name + ': ' + message);
    return JSON.parse(message);
  }
  const targets = () => call<Target[]>('app.list_targets');
  const session = async () => {
    const { mode, script, run, connected } = await rpc.call<{ mode: string; script?: Script; run?: { id: string }; connected: boolean }>('session.state');
    return { mode, script, run, connected };
  };

  // Both windows have identical business controls. The guest also logs input independently.
  const observe = `(() => {
    window.probe?.abort();
    window.probe = new AbortController();
    document.querySelector('main').innerHTML = '<input aria-label="Sample"><button>Register</button><output>Pending</output>';
    const field = document.querySelector('input'), output = document.querySelector('output'), events = [];
    for (const type of ['pointerdown','pointerup','mousedown','mouseup','pointermove','mousemove','wheel','dragstart',
        'click','auxclick','dblclick','contextmenu','keydown','keyup','keypress','beforeinput','input']) {
      document.addEventListener(type, e => {
        // Windows can report a stationary pointer again on resize. Trusted hover alone cannot identify its sender.
        if (type.endsWith('move') && e.isTrusted && e.buttons === 0) return;
        events.push([type, e.target.tagName, e.isTrusted]);
      }, { capture: true, signal: window.probe.signal });
    }
    document.querySelector('button').onclick = () => output.textContent = 'Registered ' + field.value;
    window.observed = () => ({ events, value: field.value, receipt: output.textContent });
  })()`;
  const native = () => app.evaluate(({ BrowserWindow }) => (BrowserWindow.getAllWindows() as NativeWindow[]).map(win => ({
    id: win.id, visible: win.isVisible(), minimized: win.isMinimized(), maximized: win.isMaximized(), bounds: win.getBounds(), changes: win.changes,
  })).sort((a, b) => a.id - b.id));
  const effects = () => app.evaluate(({ webContents }) => Promise.all((webContents.getAllWebContents() as View[])
    .filter(view => ['window', 'webview'].includes(view.getType())).sort((a, b) => a.id - b.id)
    .map(view => view.executeJavaScript('window.observed()') as Promise<Effect>)));
  const untouched = { events: [], value: '', receipt: 'Pending' };
  async function minimize() {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.minimize(), main);
    await vi.waitFor(async () => expect((await native())[0]).toMatchObject({ id: main, minimized: true }));
  }

  // Keep the process alive and the same title and URL while replacing the native window and its guest.
  async function replaceWindow() {
    main = await app.evaluate(async ({ BrowserWindow }) => {
      const [boot] = BrowserWindow.getAllWindows();
      const win = new BrowserWindow({ width: 580, height: 410, show: false, focusable: false,
        webPreferences: { webviewTag: true, sandbox: true, backgroundThrottling: false } });
      // Keep physical desktop drags out of the fixture. CDP input still reaches the renderer and its event log.
      win.setIgnoreMouseEvents(true);
      await win.loadURL(boot.webContents.getURL());
      win.changes = [];
      for (const event of ['maximize', 'unmaximize', 'minimize', 'restore', 'hide', 'show']) win.on(event, () => win.changes.push(event));
      win.showInactive();
      boot.destroy();
      return win.id;
    });
    await vi.waitFor(async () => expect(await app.evaluate(({ BrowserWindow }, id) =>
      BrowserWindow.fromId(id)!.webContents.executeJavaScript('document.body.dataset.guestReady'), main)).toBe('yes'), { timeout: 5000 });
  }

  beforeAll(async () => {
    if (process.platform === 'win32') readDesktop({ requireIsolation: true });
    profile = await mkdtemp(join(tmpdir(), 'restore-window-'));
    identity = await lstat(profile, { bigint: true });
    const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
    app = await _electron.launch({ executablePath, args: [fixture, '--user-data-dir=' + profile] });
    child = app.process();
    const boot = await app.firstWindow();
    await boot.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    await replaceWindow();
    cdpPort = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    await client.connect(transport());
    const reservation = createServer();
    await new Promise<void>((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = (reservation.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const wb = await call<{ url: string; reused: boolean }>('workbench.start', { port, cdpPort });
    owned = wb.reused === false;
    expect(owned).toBe(true);
    expect(Number(new URL(wb.url).port)).toBe(port);
    rpc = new RpcClient(httpToKernelWs(wb.url), { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    await call('app.connect', { port: cdpPort });
  }, 45_000);

  // Keep the same ownership checks as independent-order-session, including early launch failures.
  async function closeFixture() {
    if (!profile) return;
    if (!child) throw new Error('No Electron process handle. Retained profile at ' + profile);
    let failure: unknown;
    if ((child.exitCode ?? child.signalCode) == null) {
      try { await app.evaluate(({ app }) => { setImmediate(() => app.quit()); }); }
      catch (error) { failure = error; }
      await vi.waitFor(() => expect(child.exitCode ?? child.signalCode, 'Electron still using ' + profile).not.toBeNull(), { timeout: 8_000 });
    }
    const dir = await lstat(profile, { bigint: true });
    if (!dir.isDirectory() || dir.ino !== identity.ino || dir.dev !== identity.dev) throw new Error('Replaced profile at ' + profile);
    await rm(profile, { recursive: true, force: true, maxRetries: 4 });
    if (failure) throw failure;
  }

  afterAll(async () => {
    try {
      rpc?.close();
      if (owned) await call('workbench.stop');
    } finally {
      try { await client.close(); }
      finally { await closeFixture(); }
    }
  }, 30_000);

  async function prepareControls() {
    await app.evaluate(async ({ BrowserWindow, webContents }, { main, observe }) => {
      const win = BrowserWindow.fromId(main)!;
      if (win.isMinimized()) win.restore();
      if (win.isMaximized()) win.unmaximize();
      win.showInactive();
      await Promise.all((webContents.getAllWebContents() as View[]).filter(view => ['window', 'webview'].includes(view.getType()))
        .map(view => view.executeJavaScript(observe)));
    }, { main, observe });
    await vi.waitFor(async () => expect(await native()).toMatchObject([{ id: main, minimized: false, maximized: false, visible: true }]));
    expect(await effects()).toEqual([untouched, untouched]);
  }

  beforeEach(async () => {
    await prepareControls();
    const list = await targets();
    const pages = list.filter(t => t.type === 'page'), guests = list.filter(t => t.type === 'webview');
    expect(pages).toMatchObject([{ title: 'Scoped ledger' }]);
    expect(guests).toMatchObject([{ title: 'Scoped guest ledger' }]);
    targetId = pages[0].id;
    guest = guests[0].id;
    expect(targetId).toMatch(/\S/);
    expect(guest).toMatch(/\S/);
    expect(guest).not.toBe(targetId);
    script = { schema: SCRIPT_SCHEMA, app: { name: 'Specimens' }, steps: [
      { id: 'edit', type: 'fill', target: targetId, source: 'agent', locator: { role: 'textbox', name: 'Sample' }, params: { value: 'S42' } },
      { id: 'send', type: 'click', target: targetId, source: 'agent', locator: { role: 'button', name: 'Register' } },
    ] };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    expect(await session()).toMatchObject({ mode: 'idle', connected: true, script });
    expect(await effects()).toEqual([untouched, untouched]);
  }, 15_000);

  async function restore(state: 'normal' | 'maximized', changed: boolean, maximize?: boolean) {
    const before = await session(), windows = await native(), trace = await effects();
    expect(await call(tool, { targetId, maximize })).toEqual({ state, changed });
    expect(await native()).toMatchObject([{ id: main, visible: true, minimized: false, maximized: state === 'maximized' }]);
    if (!changed) expect(await native()).toEqual(windows);
    expect(await session()).toEqual(before);
    expect(await effects()).toEqual(trace);
  }

  async function refuse(args: Record<string, unknown>, reason: RegExp) {
    const before = await session(), windows = await native(), trace = await effects();
    const reply = await client.callTool({ name: tool, arguments: args });
    const text = replyText(reply);
    expect.soft(reply.isError, text).toBe(true);
    const detail = text.replaceAll(tool, '');
    expect.soft(detail).not.toMatch(/(?:unknown|未知|未注册)\s*(?:MCP\s*)?(?:tool\b|工具)|(?:\btool\b|工具)[\s"'“”‘’\x60:：]*(?:not found\b|不存在|未找到)/i);
    expect.soft(detail.replace(/\btarget(?:Id)?\b/gi, '')).toMatch(reason);
    expect.soft(await native()).toEqual(windows);
    expect.soft(await session()).toEqual(before);
    expect.soft(await effects()).toEqual(trace);
  }

  async function observeAndRegister() {
    expect(await effects()).toEqual([untouched, untouched]);
    const nodes = await call<{ name: string; visible: boolean }[]>('page.snapshot', { targetId });
    expect(nodes.filter(n => n.visible).map(n => n.name)).toEqual(expect.arrayContaining(['Sample', 'Register']));
    const read = () => call('page.read_text', { targetId, locator: { css: 'output' } });
    expect(await read()).toMatchObject({ text: 'Pending' });
    expect(await call('actions.execute_steps', { script, includeProgress: true })).toMatchObject({
      ok: true, progress: { edit: 'pass', send: 'pass' },
    });
    expect(await read()).toMatchObject({ text: 'Registered S42' });
    const [host, embedded] = await effects();
    expect(host).toMatchObject({ value: 'S42', receipt: 'Registered S42' });
    const sequence = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
    expect(host.events.filter(([type]) => type === 'input' || sequence.includes(type)))
      .toEqual([['input', 'INPUT', expect.any(Boolean)], ...sequence.map(type => [type, 'BUTTON', true])]);
    expect(embedded).toEqual(untouched);
  }

  if (process.platform !== 'win32') {
    it('explicitly rejects an otherwise valid request on unsupported platforms', async () => {
      await refuse({ targetId, maximize: true }, /仅.{0,8}Windows|平台.{0,8}不支持|不支持.{0,8}(平台|系统)|unsupported platform|Windows only|only.{0,16}Windows/i);
    }, 20_000);
    return;
  }

  it('runs the edit and click once on the original window without restoration', observeAndRegister, 40_000);

  it('restores only the minimized host, then observes before replaying a single real edit and click', async () => {
    const bounds = (await native())[0].bounds;
    await minimize();
    expect((await targets()).filter(t => t.type === 'page').map(t => t.id)).toEqual([targetId]);
    expect((await native())[0].minimized).toBe(true);
    await restore('normal', true);
    expect((await native())[0].bounds).toEqual(bounds);
    await observeAndRegister();
    await minimize();
    await restore('maximized', true, true);
  }, 40_000);

  it('preserves normal and maximized layouts by default and honors explicit maximization', async () => {
    await restore('normal', false);
    await restore('maximized', true, true);
    await restore('maximized', false);
    await restore('maximized', false, false);
    await restore('maximized', false, true);
  }, 30_000);

  it('rejects invalid arguments, a stale ID and the host’s live guest before changing the window', async () => {
    await minimize();
    const invalid = /参数|类型|字段|格式|布尔|非空|必填|必须|字符串|缺少|未知|不允许|invalid|argument|parameter|boolean|unknown key|required/i;
    for (const args of [{}, { targetId: ' ' }, { targetId: 1 }]) {
      await refuse(args, /须为.{0,8}(页面|标识)|参数|类型|格式|非空|必填|必须|字符串|缺少|invalid|required|string/i);
    }
    for (const args of [{ targetId, maximize: 'false' }, { targetId, maximize: null },
      { targetId, maximize: 1 }, { targetId, other: true }]) await refuse(args, invalid);
    await refuse({ targetId: targetId + '-expired' }, stale);
    await refuse({ targetId: guest }, /内嵌|普通页|当前页|唯一|webview|embedded|ordinary page|current page|unique/i);
  }, 30_000);

  it('leaves even a uniquely named page alone when two ordinary windows exist', async () => {
    const second = await app.evaluate(async ({ BrowserWindow }, observe) => {
      const win = new BrowserWindow({ show: false, focusable: false, width: 490, height: 380 });
      win.setIgnoreMouseEvents(true);
      await win.loadURL('data:text/html,<title>Other ledger</title><main></main>');
      await win.webContents.executeJavaScript(observe);
      win.showInactive();
      return win.id;
    }, observe);
    let obsolete: string;
    try {
      await minimize();
      // Observe the new window independently before any MCP request refreshes the target list.
      expect(await native()).toMatchObject([{ id: main, minimized: true }, { id: second, visible: true, maximized: false }]);
      expect(await effects()).toEqual([untouched, untouched, untouched]);
      const ambiguous = /唯一|多个|歧义|多窗口|multiple|unique|ambiguous|only one/i;
      await refuse({ targetId, maximize: true }, ambiguous);
      const pages = (await targets()).filter(t => t.type === 'page');
      expect(pages.map(t => t.title).sort()).toEqual(['Other ledger', 'Scoped ledger']);
      obsolete = pages.find(t => t.title === 'Other ledger')!.id;
      await refuse({ targetId, maximize: true }, ambiguous);
    } finally { await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.destroy(), second); }
    await vi.waitFor(async () => expect((await targets()).filter(t => t.type === 'page').map(t => t.id)).toEqual([targetId]));
    await refuse({ targetId: obsolete }, stale);
  }, 20_000);

  it('never restores a replacement with the same process, URL and title using the old target', async () => {
    const previous = main;
    await replaceWindow();
    expect(main).not.toBe(previous);
    expect(app.process().pid).toBe(child.pid);
    await prepareControls();
    await minimize();
    await refuse({ targetId, maximize: true }, stale);
    const pages = (await targets()).filter(t => t.type === 'page');
    expect(pages).toMatchObject([{ title: 'Scoped ledger' }]);
    expect(pages[0].id).toMatch(/\S/);
    expect(pages[0].id).not.toBe(targetId);
    // The new host is usable. Rejecting every request after replacement would also reject the stale ID.
    targetId = pages[0].id;
    await restore('maximized', true, true);
  }, 25_000);

  it('leaves a hidden window hidden', async () => {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.hide(), main);
    expect((await native())[0].visible).toBe(false);
    await refuse({ targetId, maximize: true }, /窗口|隐藏|可见|hidden|visible|window/i);
  }, 20_000);

  it.each([false, true])('never substitutes a visible BaseWindow for a hidden page host (owns host = %s)', async ownsHost => {
    // The launch handle can belong to a wrapper. Identify Electron's main process independently of the renderer.
    const browserPid = await app.evaluate(({ app }) =>
      app.getAppMetrics().find((entry: { type: string }) => entry.type === 'Browser')?.pid ?? 0);
    expect(browserPid).toBeGreaterThan(0);
    // The other window matches the title and size but owns no CDP page. Keep a separate native observer for it.
    const pair = await app.evaluateHandle(({ BrowserWindow, BaseWindow }, id) => {
      const host = BrowserWindow.fromId(id)!;
      const other = new BaseWindow({ title: host.getTitle(), ...host.getBounds(), show: false, focusable: false });
      return { host, other, changes: [] as string[] };
    }, main);
    try {
      await pair.evaluate(({ host, other, changes }, ownsHost) => {
        host.hide();
        if (ownsHost) host.setParentWindow(other);
        other.setIgnoreMouseEvents(true);
        other.showInactive();
        for (const event of ['focus', 'blur', 'maximize', 'unmaximize', 'minimize', 'restore', 'hide', 'show', 'resize', 'move']) {
          other.on(event, () => changes.push(event));
        }
      }, ownsHost);
      const state = () => pair.evaluate(({ host, other, changes }) => ({
        pid: process.pid, rendererPid: host.webContents.getOSProcessId(), host: host.id, hidden: !host.isVisible(),
        parent: host.getParentWindow()?.id ?? null, children: other.getChildWindows().map((win: { id: number }) => win.id),
        other: other.id, hasWebContents: 'webContents' in other,
        visible: other.isVisible(), minimized: other.isMinimized(), maximized: other.isMaximized(),
        focused: other.isFocused(), bounds: other.getBounds(), changes,
      }));
      expect((await targets()).filter(t => t.type === 'page')).toMatchObject([{ id: targetId }]);
      const before = await state();
      expect(before).toMatchObject({ pid: browserPid, host: main, hidden: true, hasWebContents: false,
        visible: true, minimized: false, maximized: false, focused: false });
      expect(before.rendererPid).toBeGreaterThan(0);
      expect(before.rendererPid).not.toBe(browserPid);
      expect(before.other).not.toBe(main);
      expect(before.parent).toBe(ownsHost ? before.other : null);
      expect(before.children).toEqual(ownsHost ? [main] : []);
      expect(await effects()).toEqual([untouched, untouched]);
      for (const args of [{ targetId }, { targetId, maximize: true }]) {
        await refuse(args, /窗口|隐藏|可见|唯一|歧义|hidden|visible|window|unique|ambiguous/i);
        expect.soft(await state()).toEqual(before);
      }
    } finally {
      try {
        await pair.evaluate(({ host, other }) => {
          if (!host.isDestroyed() && host.getParentWindow() === other) host.setParentWindow(null);
          if (!other.isDestroyed()) other.destroy();
          if (!host.isDestroyed()) host.showInactive();
        });
      } finally { await pair.dispose(); }
    }
  }, 30_000);

  it('rejects restoration while recording and captures no input', async () => {
    await call('record.start');
    try {
      await minimize();
      expect((await session()).mode).toBe('recording');
      await refuse({ targetId }, /录制|空闲|忙|record|idle|busy/i);
    } finally { expect(await call('record.stop')).toMatchObject({ events: [] }); }
  }, 20_000);

  it('refuses to maximize while replay waits, leaving the same run to finish once', async () => {
    const key = 'Release registration wait';
    const waiting: Script = { ...script, steps: [
      { id: 'hold', type: 'wait', source: 'agent', target: targetId, params: { key, durationMs: 12_000 } },
    ] };
    await call('script.open', { script: waiting });
    const pending = call('actions.execute_steps', { script: waiting, includeTrace: true });
    let runId: string | undefined;
    try {
      runId = await vi.waitFor(async () => {
        const active = await session();
        expect(active).toMatchObject({ mode: 'running', run: { status: 'running', steps: { hold: 'running' } } });
        expect(active.run?.id).toMatch(/\S/);
        return active.run!.id;
      }, { timeout: 5_000 });
      await refuse({ targetId, maximize: true }, /回放|运行|执行中|空闲|忙|running|playback|idle|busy/i);
      expect(await session()).toMatchObject({ mode: 'running', run: { id: runId } });
    } finally {
      await app.evaluate(({ BrowserWindow }, { main, key }) => BrowserWindow.fromId(main)!.webContents
        .executeJavaScript('document.body.append(' + JSON.stringify(key) + ')'), { main, key });
      expect(await pending).toEqual({
        ok: true, runId, progress: { hold: 'pass' },
        trace: { counts: { hold: 1 }, events: [{ stepId: 'hold', status: 'pass' }], omitted: 0 },
      });
    }
    expect(await session()).toMatchObject({ mode: 'idle', run: { id: runId, status: 'passed' } });
    expect(await effects()).toEqual([untouched, untouched]);
  }, 25_000);

  it('never reconnects or restores a window after disconnect', async () => {
    await minimize();
    await call('app.disconnect');
    try {
      expect((await session()).connected).toBe(false);
      await refuse({ targetId }, /连接|connect/i);
    } finally { await call('app.connect', { port: cdpPort }); }
  }, 20_000);
});
