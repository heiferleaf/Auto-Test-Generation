import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
import { SCRIPT_SCHEMA } from '../src/types/step';
import { readDesktop } from './fixtures/read-desktop';
import { sourceRoot } from './helpers/independent-rd0305-source';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
type Target = { id: string; title: string };

describe.runIf(executablePath && process.env.ATG_WINDOW_CLICK_LIVE === '1')('ordinary Electron window visibility through public MCP', () => {
  let app: ElectronApplication;
  let profile: string;
  let client: Client;
  let rpc: RpcClient;
  let ownsWorkbench = false;

  async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const reply = await client.callTool({ name, arguments: args });
    const message = (reply.content as { type: string; text?: string }[]).find(part => part.type === 'text')?.text;
    if (reply.isError || !message) throw new Error(name + ': ' + message);
    return JSON.parse(message) as T;
  }

  // Each ordinary window state gets an independent renderer and kernel so a stalled run cannot affect its neighbor.
  beforeEach(async () => {
    ownsWorkbench = false;
    if (process.platform === 'win32') readDesktop({ requireIsolation: true });
    profile = await mkdtemp(join(tmpdir(), 'window-visibility-'));
    app = await _electron.launch({ executablePath, args: [fixture, '--user-data-dir=' + profile] });
    await app.firstWindow();
    const cdpPort = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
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

  afterEach(async () => {
    try {
      rpc?.close();
      if (ownsWorkbench) await call('workbench.stop', {});
    } finally {
      try { await client?.close(); }
      finally {
        try { await app?.close(); }
        finally { if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 4 }); }
      }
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
          const html = '<title>' + title + '</title><button>登记样本</button><output>0,0</output><script>' +
            'let presses=0,writes=0;const b=document.querySelector("button");const output=document.querySelector("output");' +
            'b.onpointerdown=e=>{if(e.isTrusted)output.textContent=[++presses,writes].join(",")};' +
            'b.onclick=e=>{if(e.isTrusted)output.textContent=[presses,++writes].join(",")};</script>';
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
        const windowState = () => app.evaluate(({ BrowserWindow }, ids) => {
          const main = BrowserWindow.fromId(ids.main)!;
          const preview = BrowserWindow.fromId(ids.preview)!;
          return { visible: main.isVisible(), minimized: main.isMinimized(), previewVisible: preview.isVisible(),
            previewParent: preview.getParentWindow()?.id, modal: preview.isModal(), mainBounds: main.getBounds(), previewBounds: preview.getBounds() };
        }, windows);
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
        const script = { schema: SCRIPT_SCHEMA, app: { name: 'Native intake windows' }, steps: [
          { id: 'register', type: 'click', source: 'agent', target: id, locator: { role: 'button', name: '登记样本', textExact: true } },
        ] };
        expect(await call('script.open', { script })).toMatchObject({ opened: true });
        const result: { ok?: boolean; failedStepId?: string; error?: string } = await call<{ ok: boolean; failedStepId?: string }>(
          'actions.execute_steps', { script },
        ).catch((error: Error) => ({ error: error.message }));
        const readCounts = () => app.evaluate(async ({ BrowserWindow }, ids) => Promise.all([ids.main, ids.preview].map(
          id => BrowserWindow.fromId(id)!.webContents.executeJavaScript('document.querySelector("output").textContent'))), windows);
        const beforeRestore = await readCounts();
        if (state === 'hidden' && result.ok === false) {
          expect.soft(result).toMatchObject({ failedStepId: 'register' });
          expect.soft(beforeRestore).toEqual(['0,0', '0,0']);
        } else {
          expect.soft(result, JSON.stringify({ state, beforeRestore, result })).toMatchObject({ ok: true });
          expect.soft(beforeRestore).toEqual(['1,1', '0,0']);
        }
        if (state === 'hidden') {
          const getRun = () => rpc.call<{ mode: string; run: { id: string } }>('session.state');
          const { run } = await getRun();
          await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.showInactive(), windows.main);
          // A client timeout must never leave a click waiting to execute after the user restores the window.
          await vi.waitFor(async () => { expect(await getRun()).toMatchObject({ mode: 'idle', run: { id: run.id } }); },
            { timeout: 12_000, interval: 120 });
          const afterRestore = await readCounts();
          expect(afterRestore, 'trusted events after restoring the same window').toEqual(beforeRestore);
        }
      } finally {
        await app.evaluate(({ BrowserWindow }, ids) => {
          BrowserWindow.fromId(ids.preview)?.destroy();
          BrowserWindow.fromId(ids.main)?.destroy();
        }, windows);
      }
    }, 100_000);
});
