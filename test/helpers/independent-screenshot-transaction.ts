import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import type { PlaywrightCdpAdapter } from '../../src/cdp/adapter';

export const screenshotTransactionLive = process.env.INDEPENDENT_SCREENSHOT_TRANSACTION_LIVE === '1';
const testRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const transactionSourceRoot = resolve(process.env.SOURCE_ROOT ?? process.env.INDEPENDENT_UI_ROOT ?? testRoot);
export const transactionReportRoot = resolve(testRoot, 'test/reports/screenshot-transaction-20261106', process.env.SCREENSHOT_TRANSACTION_RUN ?? 'observed');

const fixture = `<!doctype html><title>independent-screenshot-transaction</title>
<style>html,body{margin:0;width:800px;height:600px;background:#fff}button{position:absolute;border:0;border-radius:0;background:#e5e7eb;color:#111;font:20px sans-serif}#a{left:80px;top:100px;width:180px;height:90px}#b{left:420px;top:300px;width:200px;height:110px}</style>
<button id="a">Object A</button><button id="b">Object B</button>
<script>window.actionCount=0;document.addEventListener('click',()=>window.actionCount++)</script>`;

// The oracle uses literal fixture geometry, never the production locator or overlay implementation.
function edgePoints(x: number, y: number, width: number, height: number): Array<[number, number]> {
  return [0.25, 0.5, 0.75].flatMap(f => [
    [x + Math.floor(width * f), y], [x + Math.floor(width * f), y + height - 1],
    [x, y + Math.floor(height * f)], [x + width - 1, y + Math.floor(height * f)],
  ] as Array<[number, number]>);
}
const aPoints = edgePoints(80, 100, 180, 90);
const bPoints = edgePoints(420, 300, 200, 110);

export function reportJson(name: string, value: unknown) {
  mkdirSync(transactionReportRoot, { recursive: true });
  writeFileSync(join(transactionReportRoot, `${name}.json`), JSON.stringify(value, null, 2));
}

export async function eventually<T>(read: () => Promise<T | undefined>, label: string, limitMs = 10_000): Promise<T> {
  const end = Date.now() + limitMs;
  while (Date.now() < end) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export class ScreenshotTransactionFixture {
  adapter!: PlaywrightCdpAdapter;
  page!: Page;
  private browser?: Browser;
  private decodePage?: Page;
  private child?: ChildProcess;
  private restoreCapture?: () => void;
  private stderr = '';
  private port?: number;
  private profile?: string;
  private exitObserved = false;
  private launchedAt?: string;
  targetId!: string;

  async start() {
    const executable = process.env.INDEPENDENT_CHROME_EXE;
    if (!executable || !existsSync(executable)) throw new Error('INDEPENDENT_CHROME_EXE must explicitly select an installed browser');
    mkdirSync(transactionReportRoot, { recursive: true });
    writeFileSync(join(transactionReportRoot, 'fixture.html'), fixture);
    this.profile = mkdtempSync(join(tmpdir(), 'atg-screenshot-transaction-'));
    this.launchedAt = new Date().toISOString();
    this.child = spawn(executable, [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${this.profile}`,
      '--window-size=800,600', '--force-device-scale-factor=1', '--no-first-run',
      '--no-default-browser-check', '--disable-background-networking', 'about:blank',
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    this.child.stderr?.on('data', chunk => { this.stderr = (this.stderr + String(chunk)).slice(-8000); });
    this.child.on('exit', () => { this.exitObserved = true; });
    const spawnError = { value: undefined as Error | undefined };
    this.child.on('error', error => { spawnError.value = error; });
    this.port = await eventually(async () => {
      if (spawnError.value) throw spawnError.value;
      const file = join(this.profile!, 'DevToolsActivePort');
      return existsSync(file) ? Number(readFileSync(file, 'utf8').split(/\r?\n/)[0]) || undefined : undefined;
    }, 'owned Chrome CDP port');
    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${this.port}`);
    const context = this.browser.contexts()[0];
    const controlledPage = context.pages()[0];
    await controlledPage.setViewportSize({ width: 800, height: 600 });
    // Distinct URLs are required because the adapter's discovery currently associates Pages by URL.
    await controlledPage.goto(`data:text/html;charset=utf-8,${encodeURIComponent(fixture)}`);
    // A separate decoder tab keeps native Canvas decoding outside the page being photographed.
    this.decodePage = await context.newPage();
    await this.decodePage.goto('data:text/html;charset=utf-8,%3Ctitle%3Eindependent-screenshot-decoder%3C%2Ftitle%3E');
    const candidatePath = join(transactionSourceRoot, 'src/cdp/adapter.ts').replaceAll('\\', '/');
    const candidate = await import(/* @vite-ignore */ candidatePath) as { PlaywrightCdpAdapter: new () => PlaywrightCdpAdapter };
    this.adapter = new candidate.PlaywrightCdpAdapter();
    await this.adapter.connect({ port: this.port });
    const target = this.adapter.listTargets().find(t => t.title === 'independent-screenshot-transaction');
    if (!target) throw new Error('Fixture target was not discovered through real CDP');
    this.targetId = target.id;
    this.adapter.selectTarget(target.id);
    // This read-only access identifies the real Page whose screenshot timing is controlled.
    const entries = (this.adapter as unknown as { targets: Array<{ info: { id: string }; page?: Page }> }).targets;
    const page = entries.find(t => t.info.id === target.id)?.page;
    if (!page) throw new Error('Fixture is not a real Playwright Page target');
    this.page = page;
    // A second CDP client can reset Chrome's viewport emulation; configure the photographed Page itself.
    await this.page.setViewportSize({ width: 800, height: 600 });
    const photographedSession = await this.page.context().newCDPSession(this.page);
    const decoderSession = await this.decodePage.context().newCDPSession(this.decodePage);
    const photographedTargetId = (await photographedSession.send('Target.getTargetInfo')).targetInfo.targetId;
    const decoderTargetId = (await decoderSession.send('Target.getTargetInfo')).targetInfo.targetId;
    await photographedSession.detach();
    await decoderSession.detach();
    if (photographedTargetId !== target.id || photographedTargetId === decoderTargetId) throw new Error('Fixture target discovery or independent decoder identity is incorrect');
    // This transaction suite models an active application window; Chrome's other tab is only a PNG decoder.
    await this.page.bringToFront();
    reportJson('runtime-start', { executable, pid: this.child.pid, port: this.port, profile: this.profile, targetId: target.id, photographedTargetId, decoderTargetId, browser: this.browser.version(), viewport: this.page.viewportSize(), launchedAt: this.launchedAt });
  }

  async reset() {
    this.restoreCapture?.();
    await this.page.setContent(fixture);
    this.adapter.selectTarget(this.targetId);
    await this.page.bringToFront();
  }

  gateFirstCapture(failFirst = false) {
    this.restoreCapture?.();
    const original = this.page.screenshot.bind(this.page);
    const events: Array<{ call: number; event: string; at: number }> = [];
    let calls = 0;
    let entered = false;
    let release: () => void = () => undefined;
    const released = new Promise<void>(resolveRelease => { release = resolveRelease; });
    // Only the first capture is delayed. A serial implementation never needs a second paint to release it.
    this.page.screenshot = (async (...args: Parameters<Page['screenshot']>) => {
      const call = ++calls;
      events.push({ call, event: 'capture-enter', at: Date.now() });
      if (call === 1) {
        entered = true;
        await released;
        if (failFirst) {
          events.push({ call, event: 'injected-capture-failure', at: Date.now() });
          throw new Error('independent fixture: capture failed once');
        }
      }
      const png = await original(...args);
      events.push({ call, event: 'real-png-returned', at: Date.now() });
      return png;
    }) as Page['screenshot'];
    const restore = () => { release(); this.page.screenshot = original; };
    this.restoreCapture = restore;
    return {
      events,
      get calls() { return calls; },
      waitForFirst: () => eventually(async () => entered ? true : undefined, 'first screenshot boundary'),
      releaseAfter: (ms = 500) => { const timer = setTimeout(release, ms); return () => clearTimeout(timer); },
      release,
      restore,
    };
  }

  async observePng(name: string, png: Buffer) {
    const path = join(transactionReportRoot, `${name}.png`);
    writeFileSync(path, png);
    const pixels = await this.decodePage!.evaluate(async ({ data, points }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      return { width: canvas.width, height: canvas.height, rgba: points.map(([x, y]) => Array.from(context.getImageData(x, y, 1, 1).data)) };
    }, { data: png.toString('base64'), points: [...aPoints, ...bPoints] });
    const isBlue = ([r, g, b, a]: number[]) => b > r + 50 && b > g + 40 && b > 140 && a === 255;
    const result = {
      path, bytes: png.length,
      signature: png.subarray(0, 8).toString('hex'), width: pixels.width, height: pixels.height,
      aBlue: pixels.rgba.slice(0, aPoints.length).filter(isBlue).length,
      bBlue: pixels.rgba.slice(aPoints.length).filter(isBlue).length,
      sampledPoints: [...aPoints, ...bPoints], rgba: pixels.rgba,
    };
    reportJson(name, result);
    return result;
  }

  async actionCount(): Promise<number> { return this.page.evaluate('window.actionCount'); }

  async stop() {
    this.restoreCapture?.();
    await this.adapter?.disconnect().catch(() => undefined);
    if (this.browser?.isConnected()) {
      const session = await this.browser.newBrowserCDPSession().catch(() => undefined);
      await session?.send('Browser.close').catch(() => undefined);
      await this.browser.close().catch(() => undefined);
    }
    if (this.child && !this.exitObserved) {
      await eventually(async () => this.exitObserved ? true : undefined, 'owned Chrome exit', 3000).catch(() => { this.child?.kill(); });
      await eventually(async () => this.exitObserved ? true : undefined, 'owned Chrome forced exit', 3000).catch(() => undefined);
    }
    const portOpen = this.port ? await fetch(`http://127.0.0.1:${this.port}/json/version`, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false) : false;
    reportJson('runtime-stop', { pid: this.child?.pid, port: this.port, profile: this.profile, exitObserved: this.exitObserved, exitCode: this.child?.exitCode, portOpen, stoppedAt: new Date().toISOString(), stderr: this.stderr });
    if (this.child && (!this.exitObserved || portOpen)) throw new Error('Owned Chrome process or CDP port did not close');
  }
}
