import { existsSync } from 'node:fs';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createConnection, createServer, type AddressInfo, type Server } from 'node:net';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium, type BrowserContext } from 'playwright';
import { expect, it, onTestFinished, vi } from 'vitest';

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

async function close(server: Server) {
  if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

// Force all discovered WebSockets through this loopback relay. The fixture's
// Playwright pipe remains independent even when we drop all product connections.
function relayToChrome(port: number) {
  const debuggers = new Set<Duplex>();
  const chromeSockets = new Set<Duplex>();
  let retainChrome = false;
  const server = createHttpServer(async (req, res) => {
    try {
      const discovery = await fetch('http://127.0.0.1:' + port + req.url);
      const body = (await discovery.text()).replaceAll(/ws:\/\/[^/]+/g, 'ws://127.0.0.1:' + req.socket.localPort);
      res.writeHead(discovery.status, { 'content-type': 'application/json' }).end(body);
    } catch { res.writeHead(502).end(); }
  });
  server.on('upgrade', (req, client, head) => {
    const chrome = createConnection(port, '127.0.0.1');
    debuggers.add(client);
    chromeSockets.add(chrome);
    const drop = () => {
      client.destroy();
      if (retainChrome) {
        client.unpipe(chrome);
        chrome.unpipe(client);
        chrome.resume();
      } else chrome.destroy();
      debuggers.delete(client);
    };
    client.on('error', drop).on('close', drop);
    chrome.on('error', () => chrome.destroy()).on('close', () => {
      chromeSockets.delete(chrome);
      client.destroy();
    });
    chrome.write('GET ' + req.url + ' HTTP/1.1\r\n');
    for (let i = 0; i < req.rawHeaders.length; i += 2) chrome.write(req.rawHeaders[i] + ': ' + req.rawHeaders[i + 1] + '\r\n');
    chrome.write('\r\n');
    chrome.write(head);
    client.pipe(chrome).pipe(client);
  });
  function cut() {
    for (const client of debuggers) client.destroy();
    for (const chrome of chromeSockets) chrome.destroy();
  }
  function cutControllerOnly() {
    retainChrome = true;
    for (const client of debuggers) client.destroy();
  }
  return { server, debuggers, chromeSockets, cut, cutControllerOnly };
}

type Sample = { reads: number; timers: number; edits: number; blurs: number; value: string; queued: number };
type Target = { id: string; title: string };
type Action = { type: string; target?: string; params?: { value?: string } };

function form(title: string) {
  return `<title>${title}</title><input aria-label="${title}">
    <script>
      (() => {
        const field = document.querySelector('input');
        const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
        let reads = 0, edits = 0, blurs = 0;
        Object.defineProperty(field, 'value', {
          configurable: true, set: native.set, get() { ++reads; return native.get.call(this); }
        });
        field.oninput = e => { if (e.isTrusted) ++edits; };
        field.onblur = e => { if (e.isTrusted) ++blurs; };
        // This otherwise timer-free document tracks polling even when it never reads an input.
        const active = new Set();
        const { setInterval: start, setTimeout: once, clearInterval: stop } = window;
        window.setInterval = (...args) => {
          const id = start(...args);
          active.add(id);
          return id;
        };
        window.setTimeout = (callback, ...args) => {
          if (typeof callback !== 'function') return once(callback, ...args);
          const id = once(function(...values) {
            active.delete(id);
            return callback.apply(this, values);
          }, ...args);
          active.add(id);
          return id;
        };
        window.clearInterval = window.clearTimeout = id => { active.delete(id); stop(id); };
        window.sample = () => ({
          reads, timers: active.size, edits, blurs, value: native.get.call(field),
          // Supplemental check for the current page queue, alongside observable effects.
          queued: Array.isArray(window.__recBuf) ? window.__recBuf.length : 0
        });
      })();
    </script>`;
}

const root = process.env.RECORD_STOP_CANDIDATE_ROOT ?? fileURLToPath(new URL('../', import.meta.url));
const live = it.runIf(process.env.RECORD_STOP_LIVE === '1');

async function fixture() {
  const profile = await mkdtemp(join(tmpdir(), 'atg-record-loss-'));
  const identity = await lstat(profile, { bigint: true });
  let context: BrowserContext | undefined;
  let relay: ReturnType<typeof relayToChrome> | undefined;
  onTestFinished(async () => {
    try {
      relay?.cut();
      if (relay) await close(relay.server);
    } finally {
      await context?.close();
      const current = await lstat(profile, { bigint: true });
      if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new Error('Fixture profile replaced, left untouched at ' + profile);
      }
      await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.ATG_CHROME_PATH ?? (existsSync(chrome) ? chrome : undefined),
    headless: true, args: ['--remote-debugging-port=0'],
  });
  const page = context.pages()[0];
  await page.route('http://form.test/**', route => route.fulfill({
    contentType: 'text/html', body: route.request().url().endsWith('/main')
      ? form('Main') + '<iframe name="detail" src="/detail"></iframe>' : form('Detail'),
  }));
  await page.goto('http://form.test/main');
  const frames = () => [page.mainFrame(), page.frame({ name: 'detail' })!];
  const sample = () => Promise.all(frames().map(frame =>
    frame.evaluate(() => (window as Window & { sample?: () => Sample }).sample!())));
  async function edit(prefix: string) {
    const before = await sample();
    for (const [i, frame] of frames().entries()) {
      await frame.locator('input').focus();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.insertText(prefix + i);
    }
    await page.keyboard.press('Tab');
    const after = await sample();
    expect(after.map(s => [s.edits, s.blurs, s.value]))
      .toEqual(before.map((s, i) => [s.edits + 1, s.blurs + 1, prefix + i]));
    return before;
  }
  async function expectIdle(prefix: string) {
    const before = await edit(prefix);
    await delay(500);
    const after = await sample();
    expect.soft(after.map((s, i) => s.reads - before[i].reads), prefix + ' input reads').toEqual([0, 0]);
    expect.soft(after.map(s => s.queued), prefix + ' pending events').toEqual([0, 0]);
    return after;
  }
  await expectIdle('control');

  const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
  relay = relayToChrome(port);
  const cdpPort = await listen(relay.server);
  async function expectReading(before: Sample[]) {
    await vi.waitFor(async () => {
      const active = await sample();
      for (const [i, s] of active.entries()) expect(s.reads).toBeGreaterThan(before[i].reads);
    }, { timeout: 1500 });
  }
  return { page, relay, cdpPort, sample, edit, expectIdle, expectReading };
}

live('录制中 CDP 意外中断后，存活的主、子页停止采集和轮询，重连仅记录新操作', async () => {
  const { relay, cdpPort, sample, edit, expectIdle, expectReading } = await fixture();
  const client = new Client({ name: 'record-loss', version: '1' });
  async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await client.callTool({ name, arguments: args });
    const block = (result.content as { type: string; text?: string }[]).find(item => item.type === 'text');
    if (result.isError || !block?.text) throw new Error(name + ': ' + block?.text);
    return JSON.parse(block.text);
  }
  let ownWorkbench = false;
  try {
    await client.connect(new StdioClientTransport({
      cwd: root,
      command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'],
    }));
    const reservation = createServer();
    const bridgePort = await listen(reservation);
    await close(reservation);
    const bridge = await call<{ reused: boolean; url: string }>('workbench.start', { port: bridgePort, cdpPort });
    ownWorkbench = bridge.reused === false;
    expect(ownWorkbench).toBe(true);
    expect(Number(new URL(bridge.url).port)).toBe(bridgePort);

    async function connect() {
      await call('app.connect', { port: cdpPort });
      expect(relay.debuggers.size).toBeGreaterThan(0);
    }
    async function recordPair(prefix: string, idle = 0) {
      const targets = await call<Target[]>('app.list_targets');
      const ids = ['Main', 'Detail'].map(title => targets.find(t => t.title === title)!.id);
      expect(ids[0]).not.toBe(ids[1]);
      await call('record.start');
      if (idle) await delay(idle);
      await edit(prefix);
      const { events } = await call<{ events: Action[] }>('record.stop');
      const { steps } = await call<{ steps: Action[] }>('record.get_steps');
      for (const actions of [events, steps]) {
        expect(actions.map(a => [a.target ?? ids[0], a.type, a.params?.value]))
          .toEqual(ids.map((id, i) => [id, 'fill', prefix + i]));
      }
      return steps;
    }
    await connect();
    const completed = await recordPair('connected', 6500);
    await call('record.start');
    // Hold new drain commands in the relay so accepted edits are still pending at the cut.
    for (const socket of relay.debuggers) socket.pause();
    await expectReading(await edit('interrupted'));
    await vi.waitFor(async () => {
      for (const s of await sample()) expect(s.queued, 'pending at the cut').toBeGreaterThan(0);
    }, { timeout: 1500 });
    expect(relay.debuggers.size).toBeGreaterThan(0);
    relay.cut();
    await delay(5000);
    expect(relay.debuggers.size).toBe(0);
    const offline = await sample();
    expect.soft(offline.map(s => s.timers), 'polling after CDP loss').toEqual([0, 0]);
    expect.soft(offline.map(s => s.queued), 'undelivered events after CDP loss').toEqual([0, 0]);
    const after = await expectIdle('offline');
    expect.soft(after.map(s => s.timers), 'polling restarted by input').toEqual([0, 0]);
    await connect();
    await expectIdle('connected-before-restart');
    expect((await call<{ steps: Action[] }>('record.get_steps')).steps).toEqual(completed);
    await recordPair('reconnected');
  } finally {
    try { if (ownWorkbench) await call('workbench.stop'); }
    finally { await client.close(); }
  }
}, 60_000);

async function createAdapter() {
  const path = join(root, 'src/cdp/adapter.ts').replaceAll('\\', '/');
  const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ path) as typeof import('../src/cdp/adapter');
  return new PlaywrightCdpAdapter();
}

live('半开调试连接下，原页已停止录制，刷新后的主、子页不得自行重新采集', async () => {
  const { page, relay, cdpPort, sample, edit, expectReading, expectIdle } = await fixture();
  const adapter = await createAdapter();
  try {
    await adapter.connect({ port: cdpPort });
    adapter.startRecording();
    await delay(1000);
    await expectReading(await edit('before-loss'));
    expect(relay.debuggers.size).toBeGreaterThan(0);
    relay.cutControllerOnly();
    await delay(5200);
    expect(relay.debuggers.size).toBe(0);
    expect(relay.chromeSockets.size).toBeGreaterThan(0);
    await expectIdle('before-reload');
    const original = page.frame({ name: 'detail' })!;
    await page.reload({ timeout: 8000 });
    expect(original.isDetached()).toBe(true);
    const idle = { edits: 0, reads: 0, queued: 0, timers: 0 };
    expect(await sample()).toMatchObject([idle, idle]);
    await expectIdle('after-reload');
    expect(relay.debuggers.size).toBe(0);
    expect(relay.chromeSockets.size).toBeGreaterThan(0);
  } finally { await adapter.disconnect(); }
}, 35_000);

live('无实时订阅时空闲后仍能录制，断线期间冻结的页面恢复时不会先读取输入', async () => {
  const { page, relay, cdpPort, sample, edit, expectReading } = await fixture();
  const adapter = await createAdapter();
  const debug = await page.context().newCDPSession(page);
  try {
    await adapter.connect({ port: cdpPort });
    adapter.startRecording();
    await delay(6500);
    await edit('no-subscription');
    const recorded = await adapter.stopRecording();
    expect(recorded.map(a => [a.type, a.params?.value])).toEqual([
      ['fill', 'no-subscription0'], ['fill', 'no-subscription1'],
    ]);

    adapter.startRecording();
    await delay(1000);
    await expectReading(await edit('before-pause'));
    await debug.send('Debugger.enable');
    let paused = false;
    debug.once('Debugger.paused', () => { paused = true; });
    // Pause the actual renderer event loop. Resume directly into trusted input
    // in the same task, before even an overdue cleanup timer can run.
    const action = page.evaluate(() => {
      const docs = [document, document.querySelector('iframe')!.contentDocument!];
      const before = docs.map(doc => (doc.defaultView as Window & { sample?: () => Sample }).sample!());
      const start = Date.now();
      debugger;
      for (const [index, doc] of docs.entries()) {
        const field = doc.querySelector('input')!;
        field.focus();
        field.select();
        doc.execCommand('insertText', false, 'on-resume' + index);
        field.blur();
      }
      return { elapsed: Date.now() - start, before };
    });
    void action.catch(() => {});
    await vi.waitFor(() => expect(paused).toBe(true), { timeout: 3000 });
    expect(relay.debuggers.size).toBeGreaterThan(0);
    relay.cut();
    await delay(5200);
    expect(relay.debuggers.size).toBe(0);
    await debug.send('Debugger.resume');
    const { elapsed, before } = await action;
    expect(elapsed).toBeGreaterThanOrEqual(5000);
    const after = await sample();
    expect(after.map(s => [s.edits, s.value])).toEqual(before.map((s, i) => [s.edits + 1, 'on-resume' + i]));
    expect(after.map((s, i) => s.reads - before[i].reads)).toEqual([0, 0]);
  } finally {
    try { await debug.detach(); }
    finally { await adapter.disconnect(); }
  }
}, 45_000);
