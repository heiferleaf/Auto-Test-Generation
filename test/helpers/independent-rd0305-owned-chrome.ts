import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright';
import { evidence, evidenceRoot } from './independent-rd0305-source';

export const live = process.env.INDEPENDENT_RD0305_LIVE === '1';
export const html = `<!doctype html><title>Identical application</title>
<style>html,body{margin:0;background:white}button,#result,#ready{position:absolute;box-sizing:border-box}#save{left:60px;top:80px;width:140px;height:50px}#result{left:350px;top:260px;width:220px;height:70px;background:#e5e7eb}#ready{left:650px;top:40px;width:80px;height:30px}</style>
<button id="save">Save</button><div id="result">Pending</div><div id="ready">Ready</div>
<script>window.actionCount=0;document.querySelector('#save').addEventListener('click',()=>{window.actionCount++;document.querySelector('#result').textContent='Still pending'})</script>`;
async function until<T>(read: () => Promise<T | undefined>, label: string, timeout = 10000): Promise<T> {
  const end = Date.now() + timeout;
  do { const value = await read(); if (value !== undefined) return value; await new Promise(r => setTimeout(r, 25)); } while (Date.now() < end);
  throw new Error(`Timeout: ${label}`);
}

/** Own one explicit executable, fresh profile and OS-selected debug port; never attach to a user's browser. */
export class OwnedChrome {
  server: Server = createServer((_req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(html); });
  browser!: Browser;
  page!: Page;
  child?: ChildProcess;
  port!: number;
  httpPort!: number;
  profile!: string;
  exited = false;
  private stderr = '';
  constructor(readonly name: string) {}
  async start() {
    const executable = process.env.INDEPENDENT_CHROME_EXE;
    if (!executable || !existsSync(executable)) throw new Error('Set INDEPENDENT_CHROME_EXE to an explicitly selected installed Chrome');
    await new Promise<void>(r => this.server.listen(0, '127.0.0.1', r));
    this.httpPort = (this.server.address() as AddressInfo).port;
    this.profile = mkdtempSync(join(tmpdir(), 'atg-rd0305-'));
    this.child = spawn(executable, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${this.profile}`, '--window-size=800,600', '--force-device-scale-factor=1', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    this.child.stderr?.on('data', chunk => { this.stderr = (this.stderr + String(chunk)).slice(-8000); });
    this.child.on('exit', () => { this.exited = true; });
    let spawnError: Error | undefined;
    this.child.on('error', e => { spawnError = e; });
    this.port = await until(async () => {
      if (spawnError) throw spawnError;
      const path = join(this.profile, 'DevToolsActivePort');
      return existsSync(path) ? Number(readFileSync(path, 'utf8').split(/\r?\n/)[0]) || undefined : undefined;
    }, 'owned Chrome debug port');
    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${this.port}`);
    this.page = this.browser.contexts()[0].pages()[0];
    await this.page.goto(this.url);
    await this.page.setViewportSize({ width: 800, height: 600 });
    evidence(`${this.name}-start`, { executable, pid: this.child.pid, port: this.port, httpPort: this.httpPort, profile: this.profile, version: this.browser.version(), startedAt: new Date().toISOString() });
  }
  get url() { return `http://127.0.0.1:${this.httpPort}/same`; }
  async nativeId(page: Page): Promise<string> {
    const session = await page.context().newCDPSession(page);
    try { return (await session.send('Target.getTargetInfo')).targetInfo.targetId; }
    finally { await session.detach(); }
  }
  async count(page = this.page): Promise<number> { return page.evaluate(() => (window as unknown as { actionCount: number }).actionCount); }
  async reset(page = this.page) { await page.setContent(html); }
  async png(name: string, base64: string) {
    mkdirSync(evidenceRoot, { recursive: true });
    writeFileSync(join(evidenceRoot, `${name}.png`), Buffer.from(base64, 'base64'));
  }
  async stop() {
    if (this.browser?.isConnected()) {
      // This browser endpoint was discovered only from our child profile's DevToolsActivePort.
      try { const session = await this.browser.newBrowserCDPSession(); await session.send('Browser.close'); } catch { /* Browser.close normally breaks its own connection. */ }
      await this.browser.close().catch(() => undefined);
    }
    if (this.child && !this.exited) {
      await until(async () => this.exited ? true : undefined, 'owned child exit', 3000).catch(() => { this.child?.kill(); });
      await until(async () => this.exited ? true : undefined, 'owned child killed', 3000).catch(() => undefined);
    }
    await new Promise<void>(r => this.server.close(() => r()));
    const portOpen = this.port ? await fetch(`http://127.0.0.1:${this.port}/json/version`, { signal: AbortSignal.timeout(800) }).then(() => true, () => false) : false;
    evidence(`${this.name}-stop`, { pid: this.child?.pid, port: this.port, profile: this.profile, exited: this.exited, portOpen, stderr: this.stderr, stoppedAt: new Date().toISOString() });
    if (this.child && (!this.exited || portOpen)) throw new Error('Owned Chrome did not stop');
  }
}
