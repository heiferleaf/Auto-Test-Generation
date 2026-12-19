import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

async function until(read, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  throw new Error(`Timeout: ${label}`);
}

/** A fresh child/profile and its own DevToolsActivePort prevent attaching to a user's browser. */
export class EditContextVisualOwnerChrome {
  constructor(scaleFactor = 1) { this.scaleFactor = scaleFactor; }
  exited = false;
  stderr = '';
  async start() {
    this.executable = process.env.INDEPENDENT_CHROME_EXE;
    if (!this.executable || !existsSync(this.executable)) throw new Error('INDEPENDENT_CHROME_EXE must select an installed Chrome executable');
    this.profile = mkdtempSync(join(tmpdir(), 'atg-editcontext-owner-'));
    this.child = spawn(this.executable, [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${this.profile}`,
      '--window-size=1200,800', `--force-device-scale-factor=${this.scaleFactor}`, '--no-first-run',
      '--no-default-browser-check', '--disable-background-networking', 'about:blank',
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    this.child.on('exit', (code, signal) => { this.exited = true; this.exit = { code, signal }; });
    this.child.on('error', error => { this.spawnError = error; });
    this.child.stderr?.on('data', chunk => { this.stderr = (this.stderr + String(chunk)).slice(-8000); });
    this.port = await until(async () => {
      if (this.spawnError) throw this.spawnError;
      if (this.exited) throw new Error(`Owned Chrome exited during startup: ${this.stderr}`);
      const portFile = join(this.profile, 'DevToolsActivePort');
      try {
        return Number(readFileSync(portFile, 'utf8').split(/\r?\n/)[0]) || undefined;
      } catch (error) {
        // On Windows a new Chrome can still own the port file exclusively while it writes it.
        if (error.code === 'ENOENT' || error.code === 'EBUSY') return undefined;
        throw error;
      }
    }, 'owned Chrome debug port');
    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${this.port}`);
    this.page = this.browser.contexts()[0].pages()[0];
    await this.page.setViewportSize({ width: 1200, height: 800 });
    this.startEvidence = { executable: this.executable, pid: this.child.pid, port: this.port, profile: this.profile, version: this.browser.version() };
  }

  async nativeTargetId() {
    const session = await this.page.context().newCDPSession(this.page);
    try { return (await session.send('Target.getTargetInfo')).targetInfo.targetId; }
    finally { await session.detach(); }
  }

  async stop() {
    if (this.browser?.isConnected()) {
      // The endpoint belongs to the child/profile started above, so Browser.close has explicit ownership.
      try {
        const session = await this.browser.newBrowserCDPSession();
        await session.send('Browser.close');
      } catch { /* Browser.close can close the response transport. */ }
      await this.browser.close().catch(() => undefined);
    }
    if (this.child && !this.exited) {
      await until(async () => this.exited ? true : undefined, 'owned Chrome exit', 3000).catch(() => { this.child.kill(); });
      await until(async () => this.exited ? true : undefined, 'owned Chrome forced exit', 3000).catch(() => undefined);
    }
    const portOpen = this.port ? await fetch(`http://127.0.0.1:${this.port}/json/version`, { signal: AbortSignal.timeout(800) }).then(() => true, () => false) : false;
    this.stopEvidence = { pid: this.child?.pid, port: this.port, profile: this.profile, exited: this.exited, exit: this.exit, portOpen, stderr: this.stderr };
    if (this.child && (!this.exited || portOpen)) throw new Error('Owned Chrome resources remain active');
  }
}
