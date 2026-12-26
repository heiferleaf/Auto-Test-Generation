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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { RunResultWithProgress } from '../src/types/run';
import { SCRIPT_SCHEMA } from '../src/types/step';
import { readDesktop } from './fixtures/read-desktop';
import { sourceRoot } from './helpers/independent-rd0305-source';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
type Target = { id: string; title: string };

describe.runIf(executablePath && process.env.ATG_WINDOW_CLICK_LIVE === '1')('ordinary Electron window visibility through public MCP', () => {
  let app: ElectronApplication;
  let profile: { path: string; identity: BigIntStats; child?: ChildProcess } | undefined;
  let client: Client | undefined;
  let rpc: RpcClient | undefined;
  let ownsWorkbench = false;

  async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const reply = await client!.callTool({ name, arguments: args });
    const message = (reply.content as { type: string; text?: string }[]).find(part => part.type === 'text')?.text;
    if (reply.isError || !message) throw new Error(name + ': ' + message);
    return JSON.parse(message) as T;
  }

  // Each ordinary window state gets an independent renderer and kernel so a stalled run cannot affect its neighbor.
  beforeEach(async () => {
    profile = undefined;
    client = undefined;
    rpc = undefined;
    ownsWorkbench = false;
    if (process.platform === 'win32') readDesktop({ requireIsolation: true });
    const path = await mkdtemp(join(tmpdir(), 'window-visibility-'));
    profile = { path, identity: await lstat(path, { bigint: true }) };
    app = await _electron.launch({ executablePath, args: [fixture, '--user-data-dir=' + path] });
    profile.child = app.process();
    await app.firstWindow();
    const cdpPort = Number((await readFile(join(path, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    client = new Client({ name: 'window-visibility-contract', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, cwd: sourceRoot, args: ['--import', 'tsx', 'src/mcp/main.ts'] }));
    const reserve = createServer();
    await new Promise<void>((resolve, reject) => reserve.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = (reserve.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => reserve.close(err => err ? reject(err) : resolve()));
    const wb = await call<{ url: string; reused: boolean }>('workbench.start', { port, cdpPort });
    ownsWorkbench = !wb.reused;
    expect(ownsWorkbench).toBe(true);
    rpc = new RpcClient(httpToKernelWs(wb.url), { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    await call('app.connect', { port: cdpPort });
  }, 45_000);

  async function closeFixture() {
    if (!profile) return;
    const { path, identity, child } = profile;
    if (!child) throw new Error('No Electron process handle. Retained profile at ' + path);
    try { await app.close(); }
    finally {
      // Playwright can acknowledge a close while the process still owns its profile.
      await vi.waitFor(() => expect(child.exitCode ?? child.signalCode, 'Electron still using ' + path).not.toBeNull(),
        { timeout: 8_000 });
      const current = await lstat(path, { bigint: true });
      if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new Error('Replaced test profile left untouched at ' + path);
      }
      await rm(path, { recursive: true, force: true, maxRetries: 4 });
    }
  }

  afterEach(async () => {
    try {
      rpc?.close();
      if (ownsWorkbench) await call('workbench.stop', {});
    } finally {
      try { await client?.close(); }
      finally { await closeFixture(); }
    }
  }, 30_000);

  it.each(['covered', 'initially hidden', 'hidden', 'minimized'] as const)(
    'clicks only the intended native window when it is %s', async state => {
      const windows = await app.evaluate(async ({ BrowserWindow, screen }, state) => {
        const area = screen.getPrimaryDisplay().workArea;
        const size = { x: area.x + area.width - 380, y: area.y + area.height - 240, width: 360, height: 200 };
        const main = new BrowserWindow({ ...size, frame: false, show: false });
        const preview = new BrowserWindow({ ...size, frame: false, parent: main, modal: false, show: false });
        for (const [window, title] of [[main, 'Specimen intake'], [preview, 'Specimen preview']] as const) {
          const html = `<title>${title}</title><button>登记样本</button><output>0,0</output><script>
            const button = document.querySelector('button'), output = document.querySelector('output');
            let presses = 0, writes = 0;
            const events = [];
            for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
              document.addEventListener(type, e => events.push([type, e.target === button, e.isTrusted]), true);
            }
            button.onpointerdown = () => { output.textContent = [++presses, writes].join(','); };
            button.onclick = () => { output.textContent = [presses, ++writes].join(','); };
            window.observed = () => ({ events, receipt: output.textContent });
            window.probePaint = () => {
              window.painted = false;
              requestAnimationFrame(() => {
                document.body.style.backgroundColor = 'rgb(219, 239, 251)';
                requestAnimationFrame(() => {
                  window.painted = document.visibilityState === 'visible' && !!button.getClientRects().length
                    && getComputedStyle(document.body).backgroundColor === 'rgb(219, 239, 251)';
                });
              });
            };
          </script>`;
          await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
        }
        if (state !== 'initially hidden') {
          main.showInactive();
          preview.showInactive();
        }
        return { main: main.id, preview: preview.id };
      }, state);
      try {
        const target = (await call<Target[]>('app.list_targets', {})).filter(entry => entry.title === 'Specimen intake');
        expect(target).toHaveLength(1);
        const id = target[0].id;
        await app.evaluate(({ BrowserWindow }, { windows, state }) => {
          const main = BrowserWindow.fromId(windows.main)!;
          if (state === 'hidden') main.hide();
          if (state === 'minimized') main.minimize();
        }, { windows, state });
        const windowState = (watch = false) => app.evaluate(({ BrowserWindow }, { ids, watch }) => {
          const main = BrowserWindow.fromId(ids.main)!;
          const preview = BrowserWindow.fromId(ids.preview)!;
          if (watch) {
            // A transient focus or restore followed by an immediate rollback must also fail.
            main.changes = [];
            for (const win of BrowserWindow.getAllWindows()) {
              for (const event of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore', 'maximize', 'unmaximize']) {
                win.on(event, () => main.changes.push([win.id, event]));
              }
            }
          }
          return { visible: main.isVisible(), minimized: main.isMinimized(), previewVisible: preview.isVisible(),
            mainFocused: main.isFocused(), previewFocused: preview.isFocused(), previewMinimized: preview.isMinimized(),
            focused: BrowserWindow.getFocusedWindow()?.id ?? null, changes: main.changes ?? [],
            previewParent: preview.getParentWindow()?.id, modal: preview.isModal(), mainBounds: main.getBounds(), previewBounds: preview.getBounds() };
        }, { ids: windows, watch });
        if (state === 'covered') {
          const before = await windowState();
          expect(before).toMatchObject({ visible: true, minimized: false, previewVisible: true, previewParent: windows.main, modal: false });
          expect(before.previewBounds).toEqual(before.mainBounds);
        } else {
          await vi.waitFor(async () => {
            const before = await windowState();
            expect(state === 'minimized' ? before.minimized : !before.visible).toBe(true);
          });
        }
        const original = await windowState(true);
        expect(original).toMatchObject({ mainFocused: false, changes: [] });
        const script = { schema: SCRIPT_SCHEMA, app: { name: 'Native intake windows' }, steps: [
          { id: 'register', type: 'click', source: 'agent', target: id, locator: { role: 'button', name: '登记样本', textExact: true } },
        ] };
        const readEffects = () => app.evaluate(async ({ BrowserWindow }, ids) => Promise.all([ids.main, ids.preview].map(
          id => BrowserWindow.fromId(id)!.webContents.executeJavaScript('window.observed()'))), windows);
        const untouched = { receipt: '0,0', events: [] };
        const clicked = { receipt: '1,1',
          events: ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].map(type => [type, true, true]) };
        expect(await call('script.open', { script })).toMatchObject({ opened: true });
        expect(await readEffects()).toEqual([untouched, untouched]);
        const result: Partial<RunResultWithProgress> = await call<RunResultWithProgress>(
          'actions.execute_steps', { script, includeProgress: true },
        ).catch((error: Error) => ({ error: error.message }));
        const beforeRestore = await readEffects();
        expect.soft(await windowState(), 'Clicking must preserve native focus and window state').toEqual(original);
        if (state === 'hidden' && result.ok === false) {
          const reason = /隐藏|不可见|未显示|不可操作|遮挡|位置|稳定|绘制|鼠标移动|指针移动|移入|hidden|invisible|not visible|not actionable|covered|position|stable|paint|mouse move|pointer move/i;
          expect.soft(result).toMatchObject({ failedStepId: 'register', error: expect.stringMatching(reason) });
          expect.soft(result.progress).toEqual({ register: 'fail' });
          // A lost move receipt can explain a refusal, but must never imply a press or click went out.
          const diagnostic = (result.error ?? '')
            .replace(/(?:鼠标|指针|光标)?(?:移动|移入)(?:事件|请求)?\s*(?:已派发|结果未确认|回执未知)|已派发(?:鼠标|指针|光标)(?:移动|移入)/g, '')
            .replace(/(?:mouse|pointer)\s*move(?: event)? (?:was |has been )?already dispatched|(?:already dispatched|unknown outcome for) (?:the )?(?:mouse|pointer)\s*move/gi, '');
          expect.soft(diagnostic).not.toMatch(/(?:已经?|可能|部分)(?:发出|发送|派发|按下|点击|提交|触发|执行)|(?:结果|回执)尚?(?:未确认|未知|不确定|丢失)|(?:already|was) dispatched|unknown outcome|(?:press|click|mouse\s*down) (?:was )?(?:sent|dispatched)|(?:outcome|result).{0,16}(?:unknown|uncertain|unconfirmed)/i);
          expect.soft(beforeRestore).toEqual([untouched, untouched]);
        } else {
          expect.soft(result, JSON.stringify({ state, beforeRestore, result })).toMatchObject({ ok: true, progress: { register: 'pass' } });
          expect.soft(beforeRestore).toEqual([clicked, untouched]);
        }
        if (state === 'hidden') {
          const getRun = () => rpc!.call<{ mode: string; run: { id: string } }>('session.state');
          const { run } = await getRun();
          await app.evaluate(({ BrowserWindow }, ids) => {
            const main = BrowserWindow.fromId(ids.main)!, preview = BrowserWindow.fromId(ids.preview)!;
            // Expose both renderers so a covered window cannot keep queued input dormant.
            const { x, y, width } = main.getBounds();
            preview.setPosition(x - Math.floor(width / 2), y);
            main.showInactive();
            preview.showInactive();
          }, windows);
          // A client timeout must never leave a click waiting to execute after the user restores the window.
          await vi.waitFor(async () => { expect(await getRun()).toMatchObject({ mode: 'idle', run: { id: run.id } }); },
            { timeout: 12_000, interval: 120 });
          const bothVisible = async () => expect(await windowState()).toMatchObject({
            visible: true, minimized: false, previewVisible: true, previewMinimized: false,
          });
          await vi.waitFor(bothVisible, { timeout: 5000 });
          const observeBoth = (code: string) => app.evaluate(({ BrowserWindow }, { ids, code }) =>
            Promise.all([ids.main, ids.preview].map(id => BrowserWindow.fromId(id)!.webContents.executeJavaScript(code))),
          { ids: windows, code });
          await observeBoth('window.probePaint()');
          await vi.waitFor(async () => {
            expect(await observeBoth('window.painted && document.visibilityState === "visible"')).toEqual([true, true]);
          }, { timeout: 5000 });
          await bothVisible();
          const afterRestore = await readEffects();
          expect(afterRestore, 'all events after restoring the same window').toEqual(beforeRestore);
        }
      } finally {
        await app.evaluate(({ BrowserWindow }, ids) => {
          BrowserWindow.fromId(ids.preview)?.destroy();
          BrowserWindow.fromId(ids.main)?.destroy();
        }, windows);
      }
    }, 100_000);
});
