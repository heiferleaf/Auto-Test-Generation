import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import type { BigIntStats } from 'node:fs';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { _electron, chromium, type BrowserContext, type ElectronApplication, type Page } from 'playwright';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, expect } from 'vitest';

export const locator = { role: 'button', name: '确认订单', textExact: true };
export const archived = '<section style="opacity:0"><button id="old" aria-label="确认订单">已作废</button></section>';
export const current = '<button id="live" aria-label="确认订单">待支付</button>';
export const orderStyle = `<style>
  button {position:absolute; width:120px; height:40px; top:60px; left:40px}
  #live {left:300px}
</style>`;

// Sample each known button's top border midpoint independently of the product's locator.
export function outlinedOrders(base64: string): string[] {
  const png = PNG.sync.read(Buffer.from(base64, 'base64'));
  return ['old', 'live'].filter((_, index) => {
    const offset = (60 * png.width + (index === 0 ? 100 : 360)) * 4;
    const [red, green, blue] = png.data.subarray(offset, offset + 3);
    return blue > red + 50 && blue > green + 40;
  });
}

/** Each live suite owns a fresh profile, MCP client and workbench on ephemeral local ports. */
export function useOrderSession(electron?: { executablePath: string; fixture: string; fileRoot?: string }) {
  const client = new Client({ name: 'order-session', version: '1' });
  const executablePath = electron?.executablePath ?? process.env.INDEPENDENT_ORDER_ELECTRON;
  let profile: string;
  let identity: BigIntStats;
  let browser: BrowserContext | ElectronApplication;
  let child: ChildProcess | undefined;
  let page: Page;
  let ownsWorkbench = false;
  let workbenchUrl: string;

  async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await client.callTool({ name, arguments: args });
    const block = (result.content as { type: string; text?: string }[]).find(item => item.type === 'text');
    if (result.isError || !block?.text) throw new Error(name + ': ' + (block?.text ?? 'missing response'));
    return JSON.parse(block.text);
  }

  beforeAll(async () => {
    profile = await mkdtemp(join(tmpdir(), 'order-session-'));
    identity = await lstat(profile, { bigint: true });
    if (executablePath) {
      const fixture = electron?.fixture ?? fileURLToPath(new URL('./independent-order-main.cjs', import.meta.url));
      browser = await _electron.launch({ executablePath, args: [
        fixture, '--user-data-dir=' + profile, '--force-device-scale-factor=1',
      ] });
      // Electron can exit before the first window and invalidate Playwright's process getter.
      child = browser.process();
      page = await browser.firstWindow();
    } else {
      browser = await chromium.launchPersistentContext(profile, {
        executablePath: process.env.INDEPENDENT_CHROME_EXE, headless: true, args: ['--remote-debugging-port=0'],
        viewport: { width: 640, height: 360 }, deviceScaleFactor: 1,
      });
      page = browser.pages()[0];
    }
    const cdpPort = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    await client.connect(new StdioClientTransport({
      command: process.execPath, cwd: fileURLToPath(new URL('../../', import.meta.url)),
      args: ['--import', 'tsx', 'src/mcp/main.ts'],
      ...(electron?.fileRoot && { env: { ATG_TEST_FILE_ROOT: electron.fileRoot } }),
    }));
    const reservation = createServer();
    await new Promise<void>((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = (reservation.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const bridge = await call<{ reused: boolean; url: string }>('workbench.start', { port, cdpPort });
    ownsWorkbench = bridge.reused === false;
    expect(ownsWorkbench).toBe(true);
    expect(Number(new URL(bridge.url).port)).toBe(port);
    workbenchUrl = bridge.url;
    await call('app.connect', { port: cdpPort });
  }, 45_000);

  async function removeOwnedProfile() {
    const current = await lstat(profile, { bigint: true });
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
      throw new Error('Order profile was replaced. Left untouched at ' + profile);
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }

  async function closeBrowser() {
    if (!profile) return;
    if (!browser) throw new Error('No browser handle after launch. Retained order profile at ' + profile);
    let failure: { cause: unknown } | undefined;
    try { await browser.close(); } catch (cause) { failure = { cause }; }
    // Playwright may finish closing its connection before the owned Electron process exits.
    if (child && (child.exitCode ?? child.signalCode) == null) {
      try { await once(child, 'exit', { signal: AbortSignal.timeout(2000) }); }
      catch (cause) { failure ??= { cause }; }
    }
    const confirmed = executablePath ? (child?.exitCode ?? child?.signalCode) != null : !failure;
    if (!confirmed) {
      throw new Error('Browser exit unconfirmed. Retained order profile at ' + profile, failure);
    }
    await removeOwnedProfile();
    if (failure) throw failure.cause;
  }

  afterAll(async () => {
    try { if (ownsWorkbench) await call('workbench.stop'); }
    finally {
      try { await client.close(); }
      finally { await closeBrowser(); }
    }
  }, 30_000);

  return { call, client, get page() { return page; }, get workbenchUrl() { return workbenchUrl; } };
}
