import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { PNG } from 'pngjs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readDesktop } from './fixtures/read-desktop';
import { temporaryReports } from './helpers/temporary-reports';

const electron = process.env.ATG_RENDERED_TEXT_ELECTRON;
const root = temporaryReports();
// Only a workbench link on stdout counts. Electron or a failed connection may
// print unrelated local URLs as part of their diagnostics.
function workbenchURL(stdout: string) {
  const candidates = stdout.match(/^\s*http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\S*\s*$/gm) ?? [];
  return candidates.map(line => new URL(line.trim())).find(url =>
    url.pathname === '/' && url.searchParams.get('live') === '1' && /^\d+$/.test(url.searchParams.get('cdp') ?? ''));
}
const view = [
  { action: 'open', id: 'W1' }, { action: 'mobile', id: 'W1' },
  { action: 'open', id: 'P1' }, { action: 'next', id: 'P1' }, { action: 'open', id: 'D1' },
];
const note = '周六带一本可交换的书，提前到银杏树下签到。';
const first = [
  { action: 'request', id: 'R1', text: '请为春日读书会制作活动网页、演示和文档，主题是社区花园交换最近读过的一本书。' },
  ...['W1', 'P1', 'D1'].map(id => ({ action: 'create', id })), ...view,
  { action: 'comment', id: 'D1', text: '请在布置前确认备用桌椅数量。' },
  { action: 'note', id: 'N1', text: note },
];

async function checkStudio(page: Page, repeated: boolean) {
  const journal = await page.evaluate(() => JSON.parse(sessionStorage.getItem('discovery-studio') ?? '[]'));
  expect(journal).toEqual(repeated ? [...first, ...view] : first);
  expect(await page.locator('#files:visible button:visible').allInnerTexts()).toEqual(['活动网页 W1', '现场演示 P1', '筹备文档 D1']);
  expect(await page.locator('#comments li').allTextContents()).toEqual(['请在布置前确认备用桌椅数量。']);
  expect(await page.locator('#notes:visible li:visible').allInnerTexts()).toEqual([note]);
}

// Both buttons stay in the same toolbar across all views. The screenshot must outline
// only the chosen button, even on a display with a non-unit device scale.
async function checkPictures(ui: Page, studio: Page, shots: Record<string, string>) {
  const { width, buttons } = await studio.evaluate(() => ({
    width: window.innerWidth,
    buttons: ['home', 'assistant'].map(id => document.getElementById(id)!.getBoundingClientRect().toJSON()),
  }));
  for (const [index, id] of ['materials-home', 'materials-assistant'].entries()) {
    const card = ui.locator(`[data-cfg-node="${id}"][data-cfg-shot="has"]`);
    await card.click();
    const image = ui.locator(`[data-stage][data-preview-step="${id}"] img`);
    await image.waitFor();
    const src = await image.evaluate(async (el: HTMLImageElement) => { await el.decode(); return el.currentSrc; });
    expect(src === shots[id], id).toBe(true);
    const png = PNG.sync.read(Buffer.from(src.split(',')[1], 'base64'));
    const scale = png.width / width;
    const stroke = (x: number, y: number) => {
      const i = 4 * (Math.floor(x * scale) + png.width * Math.floor(y * scale));
      const [r, g, b] = png.data.subarray(i, i + 3);
      return b > r + 50 && b > g + 40;
    };
    for (const [n, box] of buttons.entries()) {
      const offsets = [-2, -1, 0, 1, 2];
      const edges = [
        ...[box.left, box.right].map(x => (p: number, d: number) => stroke(x + d, box.top + p)),
        ...[box.top, box.bottom].map(y => (p: number, d: number) => stroke(box.left + p, y + d)),
      ];
      for (const [i, edge] of edges.entries()) {
        const length = i < 2 ? box.height : box.width;
        for (let p = 8; p < length - 8; p++) {
          expect(offsets.some(d => edge(p, d)), `${id}，按钮 ${n}，边 ${i}，位置 ${p}`).toBe(n === index);
        }
      }
    }
  }
}

type Snapshot = {
  connectedPort: number; script: { shots: Record<string, string> };
  run: { id: string; status: string; steps: Record<string, string>; result: { ok: boolean } };
};

async function inspectWorkbench(ui: Page, url: string, port: number, studio: Page) {
  const example = JSON.parse(await readFile('examples/discovery-studio.script.json', 'utf8'));
  expect(example.steps).toHaveLength(5);
  let latest: Snapshot | undefined;
  let plays = 0;
  ui.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== '/kernel-ws') return;
    socket.on('framesent', frame => { if (JSON.parse(frame.payload.toString()).method === 'playback') plays++; });
    socket.on('framereceived', frame => {
      const message = JSON.parse(frame.payload.toString());
      if (message.event === 'session-state') latest = message.data;
    });
  });
  ui.setDefaultTimeout(8_000);
  await ui.goto(url);
  await ui.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
  async function completed(previous?: string) {
    await vi.waitFor(() => {
      expect(latest?.run?.id).toMatch(/\S/);
      expect(latest?.run?.id).not.toBe(previous);
      expect(latest?.run?.status).toBe('passed');
    }, { timeout: 45_000, interval: 100 });
    const { connectedPort, run, script: { shots, ...script } } = latest!;
    expect(connectedPort).toBe(port);
    expect(run.result.ok).toBe(true);
    expect(script).toEqual(example);
    // Plain sequence containers have no independent assertion. Each group's
    // closing business check must have passed both on the wire and in the UI.
    for (const { id, children } of example.steps) {
      const group = ui.locator(`[data-cfg-node="${id}"]`);
      await group.waitFor();
      if (run.steps[id] !== undefined) {
        expect(run.steps[id], id).toBe('pass');
        expect(await group.getAttribute('data-cfg-status'), id).toBe('pass');
      }
      const result = children.at(-1).id;
      expect(run.steps[result], result).toBe('pass');
      await ui.locator(`[data-cfg-node="${result}"][data-cfg-status="pass"]`).waitFor();
    }
    for (const id of ['materials-submit', 'comment-save', 'note-save']) {
      expect(run.steps[id], id).toBe(previous ? undefined : 'pass');
    }
    expect(plays).toBe(previous ? 1 : 0);
    await checkStudio(studio, !!previous);
    return { id: run.id, shots };
  }
  const initial = await completed();
  await checkPictures(ui, studio, initial.shots);
  // A second launch must neither reuse nor stop the workbench already open.
  const other = await launch();
  try {
    const second = await other.ready();
    expect(new URL(second.url).port).not.toBe(new URL(url).port);
    expect(second.port).not.toBe(port);
    const response = await fetch(new URL('/health', second.url), { signal: AbortSignal.timeout(3000) });
    expect(await response.json()).toMatchObject({ service: 'electron-auto-test' });
  } finally { await other.stop(); }
  expect(latest?.run.id).toBe(initial.id);
  await checkStudio(studio, false);
  await ui.locator('[data-action="run-all"]').click();
  await completed(initial.id);
}

const lifecycleProbe = `
  import { channel } from 'node:diagnostics_channel';
  import { appendFileSync } from 'node:fs';
  import { join } from 'node:path';
  import { isMainThread } from 'node:worker_threads';
  const directory = process.env.ATG_DEMO_AUDIT;
  if (isMainThread && directory) {
    // Only the demo needs this observer. Restore the original child environment.
    if (process.env.npm_lifecycle_event === 'demo') {
      process.env.NODE_OPTIONS = process.env.ATG_PARENT_NODE_OPTIONS;
      if (!process.env.ATG_PARENT_NODE_OPTIONS) delete process.env.NODE_OPTIONS;
    }
    channel('child_process').subscribe(({ process: child }) => {
      child.once('spawn', () => appendFileSync(join(directory, 'children'), child.pid + '\\n'));
    });
    // A fork may inherit --import and its own IPC. Only the direct child of
    // this test may handle the synthetic signal or change IPC reference state.
    if (process.channel && process.ppid === Number(process.env.ATG_DEMO_CONTROLLER)) {
      process.on('message', event => {
        if (event === 'interrupt') {
          appendFileSync(join(directory, 'interrupt'), process.pid + '\\n');
          process.emit('SIGINT');
        }
      });
      process.channel.unref();
    }
  }
`;

async function launch(mode: 'npm' | 'invalid' | 'fault' = 'npm') {
  const dir = await mkdtemp(join(root, 'demo-'));
  const marker = join(dir, '已有文件.txt');
  await writeFile(marker, '保留');
  if (!process.env.npm_execpath) throw new Error('请使用 npm run test:desktop 启动本测试');
  const probe = '--import=data:text/javascript;base64,' + Buffer.from(lifecycleProbe).toString('base64');
  const command = mode === 'fault' ? [probe, '--import', 'tsx', 'scripts/demo.ts']
    : [process.env.npm_execpath, '--silent', 'run', 'demo'];
  const child = spawn(process.execPath, command, {
    windowsHide: true, stdio: mode === 'fault' ? ['pipe', 'pipe', 'pipe', 'ipc'] : 'pipe',
    env: { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir, ATG_DEMO_AUDIT: dir,
      ATG_DEMO_CONTROLLER: mode === 'fault' ? String(process.pid) : undefined,
      ...(mode === 'npm' && { NODE_OPTIONS: [process.env.NODE_OPTIONS, probe].filter(Boolean).join(' '),
        ATG_PARENT_NODE_OPTIONS: process.env.NODE_OPTIONS }),
      ATG_RENDERED_TEXT_ELECTRON: mode === 'invalid' ? join(dir, 'missing-electron.exe') : electron },
  }) as ChildProcessWithoutNullStreams;
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const output = () => stdout + '\n' + stderr;
  const stopped = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  let profile: string | undefined;
  const addresses = new Set<string>();
  async function target() {
    const ports = (await readdir(dir, { recursive: true })).filter(file => basename(file) === 'DevToolsActivePort');
    expect(ports).toHaveLength(1);
    const portFile = join(dir, ports[0]);
    profile = dirname(portFile);
    const [number, path] = (await readFile(portFile, 'utf8')).trim().split(/\r?\n/);
    const port = Number(number);
    expect(path).toMatch(/^\/devtools\/browser\/[\w-]+$/);
    const endpoint = 'http://127.0.0.1:' + port;
    addresses.add(endpoint);
    return { endpoint: 'ws://127.0.0.1:' + port + path, port };
  }
  async function ready() {
    await vi.waitFor(() => expect(child.exitCode !== null || (workbenchURL(stdout) && /Enter|回车/i.test(stdout))).toBe(true),
      { timeout: 90_000, interval: 100 });
    expect(child.exitCode, output()).toBeNull();
    expect(stdout).toMatch(electron ? /Electron/i : /Chromium|Chrome|Edge|浏览器/i);
    const url = workbenchURL(stdout)!;
    addresses.add(url.href);
    const owned = await target();
    expect(url.searchParams.get('cdp')).toBe(String(owned.port));
    return { url: url.href, ...owned };
  }
  async function exited() {
    await vi.waitFor(() => expect(child.exitCode, output()).not.toBeNull(), { timeout: 15_000 });
    return child.exitCode;
  }
  async function children() {
    const ids = (await readFile(join(dir, 'children'), 'utf8')).trim().split('\n').map(Number);
    expect(ids.every(pid => Number.isSafeInteger(pid) && pid > 0)).toBe(true);
    return ids;
  }
  async function stop() {
    // Keep stdin open. EOF alone would let a broken Enter handler pass.
    const waiting = child.exitCode === null && child.signalCode === null;
    if (waiting && child.stdin.writable) child.stdin.write('\n');
    const timer = setTimeout(() => child.kill(), 15_000);
    try {
      const code = await stopped;
      if (mode === 'invalid') expect(code, output()).toBeGreaterThan(0);
      if (mode === 'npm') {
        expect(waiting, '示例不应提前退出').toBe(true);
        expect(code, output()).toBe(0);
      }
      expect.soft(await readFile(marker, 'utf8')).toBe('保留');
      if (profile) expect.soft(existsSync(profile), '未清理专用配置目录').toBe(false);
      const url = workbenchURL(stdout);
      if (url) addresses.add(url.href);
      for (const address of addresses) {
        await expect.soft(fetch(address, { signal: AbortSignal.timeout(2000) }), address).rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } });
      }
      if (mode !== 'invalid') {
        const ids = await children();
        await vi.waitFor(() => {
          for (const pid of ids) {
            expect(() => process.kill(pid, 0), '仍有示例子进程 ' + pid).toThrow(/ESRCH/);
          }
        }, { timeout: 5000 });
      }
    } finally { clearTimeout(timer); }
  }
  return { child, children, target, ready, exited, stop, output, dir, link: () => workbenchURL(stdout) };
}

it('在项目根提供 npm run demo 入口', async () => {
  expect(JSON.parse(await readFile('package.json', 'utf8')).scripts.demo).toMatch(/\S/);
});

// ATG_DEMO_LIVE=1 npm run test:desktop -- test/demo-workbench.browser.test.ts --no-cache
// Run once with ATG_RENDERED_TEXT_ELECTRON and once with it unset.
describe.runIf(process.env.ATG_DEMO_LIVE === '1')('首次运行工作台示例', () => {
  beforeAll(() => { if (process.platform === 'win32') readDesktop({ requireIsolation: true }); }, 25_000);

  it('明确拒绝无效的 Electron 路径，不改用浏览器', async () => {
    const demo = await launch('invalid');
    try {
      await demo.exited();
      expect(demo.output()).toMatch(/missing-electron\.exe|ATG_RENDERED_TEXT_ELECTRON/);
      expect(demo.link()).toBeUndefined();
    } finally { await demo.stop(); }
  }, 35_000);

  it.each(['Enter', 'EOF'])('示例已打开但未执行时收到 %s，不写入且不报告运行完成', async signal => {
    const demo = await launch('fault');
    let observer: Browser | undefined;
    try {
      const { endpoint } = await vi.waitFor(demo.target, { timeout: 30_000, interval: 30 });
      observer = await chromium.connectOverCDP(endpoint, { timeout: 8000 });
      const page = await vi.waitFor(() => {
        const page = observer!.contexts().flatMap(context => context.pages())[0];
        expect(page).toBeDefined();
        return page;
      }, { timeout: 8000 });
      await page.locator('#overview').waitFor({ timeout: 8000 });
      const audit = await page.context().newCDPSession(page);
      const writes: string[] = [];
      for (const event of ['DOMStorage.domStorageItemAdded', 'DOMStorage.domStorageItemUpdated'] as const) {
        audit.on(event, entry => { if (entry.key === 'discovery-studio') writes.push(entry.newValue); });
      }
      await audit.send('DOMStorage.enable');
      expect(await page.evaluate(() => sessionStorage.getItem('discovery-studio'))).toBeNull();
      expect(demo.link()).toBeUndefined();
      if (signal === 'EOF') demo.child.stdin.end();
      else demo.child.stdin.write('\n');
      expect.soft(await demo.exited(), demo.output()).toBe(0);
      expect.soft(writes.length, '退出后仍写入了筹备室').toBe(0);
      expect.soft(demo.output()).not.toContain('示例运行完成');
      expect(demo.link(), demo.output()).toBeUndefined();
    } finally {
      try { await demo.stop(); }
      finally { await observer?.close(); }
    }
  }, 90_000);

  it.each(['目标退出', 'SIGINT'])('运行成功后%s，自动退出并回收工作台与临时目录', async signal => {
    const demo = await launch('fault');
    let observer: Browser | undefined;
    try {
      const { endpoint } = await demo.ready();
      if (signal === '目标退出') {
        // Attach only through the private profile's browser-specific WebSocket.
        observer = await chromium.connectOverCDP(endpoint, { timeout: 8000 });
        const pages = observer.contexts().flatMap(context => context.pages());
        expect(pages).toHaveLength(1);
        await checkStudio(pages[0], false);
        if (electron) await pages[0].close();
        else {
          // Headless Chromium survives closing its last tab. Confirm the browser PID
          // against this launcher's own child handles before stopping that process.
          const browser = await observer.newBrowserCDPSession();
          const { processInfo } = await browser.send('SystemInfo.getProcessInfo');
          expect(await demo.children()).toContain(processInfo.find(entry => entry.type === 'browser')?.id);
          await browser.send('Browser.close');
        }
        await vi.waitFor(() => expect(observer!.isConnected()).toBe(false), { timeout: 8000 });
        expect(await demo.exited()).toBeGreaterThan(0);
        expect(demo.output()).toMatch(/(?:异常|意外|提前|中断|断开|失去|已关闭|已退出|unexpected|disconnect)/i);
      } else {
        // Windows process.kill would terminate directly or affect the console.
        if (process.platform === 'win32') demo.child.send('interrupt');
        else demo.child.kill('SIGINT');
        expect([0, 130]).toContain(await demo.exited());
        if (process.platform === 'win32') {
          expect(await readFile(join(demo.dir, 'interrupt'), 'utf8')).toBe(demo.child.pid + '\n');
        }
      }
    } finally {
      try { await demo.stop(); }
      finally { await observer?.close(); }
    }
  }, 135_000);

  it('打开已执行的原稿和配图，整稿重跑无重复，按 Enter 后工作台和样例均退出', async () => {
    const demo = await launch();
    let observer: Browser | undefined;
    try {
      const { url, endpoint, port } = await demo.ready();
      observer = await chromium.connectOverCDP(endpoint, { timeout: 8000 });
      const pages = observer.contexts().flatMap(context => context.pages());
      expect(pages).toHaveLength(1);
      expect(await pages[0].title()).toBe('筹备室 · 春日读书会');
      expect(await pages[0].evaluate(() => navigator.userAgent.includes('Electron/'))).toBe(!!electron);
      await checkStudio(pages[0], false);
      const executablePath = [process.env.ATG_CHROME_PATH, chromium.executablePath(),
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(path => path && existsSync(path));
      const browser = await chromium.launch({ executablePath, headless: true });
      try {
        const ui = await browser.newPage({ viewport: { width: 1440, height: 960 } });
        await inspectWorkbench(ui, url, port, pages[0]);
      } finally { await browser.close(); }
    } finally {
      try { await demo.stop(); }
      finally { await observer?.close(); }
    }
  }, 360_000);
});
