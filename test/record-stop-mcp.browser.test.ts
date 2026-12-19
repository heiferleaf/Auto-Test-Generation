import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium, type BrowserContext } from 'playwright';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const title = 'Recording boundary / local fixture';
const fields = ['before', 'active', 'tail', 'stopped', 'inputOnly', 'changeOnly', 'focusOnly', 'next'];
type RecordedEvent = { type: string; params?: { value?: string } };

async function connectRecorder(sourceRoot: string, port: number) {
  const client = new Client({ name: 'record-stop-contract', version: '1' });
  let ownWorkbench = false;
  async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await client.callTool({ name, arguments: args });
    const block = (result.content as Array<{ type: string; text?: string }>).find(item => item.type === 'text');
    if (result.isError || !block?.text) throw new Error(`Public call failed: ${name}`);
    return JSON.parse(block.text);
  }
  async function close() {
    try { if (ownWorkbench) await call('workbench.stop'); }
    finally { await client.close(); }
  }
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, cwd: sourceRoot, args: ['--import', 'tsx', 'src/mcp/main.ts'], stderr: 'pipe',
    }));
    const reservation = createServer();
    await new Promise<void>((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
    const bridgePort = (reservation.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const bridge = await call<{ reused: boolean; url: string }>('workbench.start', { port: bridgePort, cdpPort: port });
    ownWorkbench = bridge.reused === false;
    expect(ownWorkbench).toBe(true);
    expect(Number(new URL(bridge.url).port)).toBe(bridgePort);
    await call('app.connect', { port });
    const targets = await call<Array<{ id: string; title: string }>>('app.list_targets');
    expect(targets.map(t => t.title)).toEqual([title]);
    const nodes = await call<Array<{ tag?: string; visible?: boolean }>>('page.snapshot', { targetId: targets[0].id });
    expect(nodes.filter(node => node.tag === 'input' && node.visible)).toHaveLength(fields.length);
    return { call, close, targetId: targets[0].id };
  } catch (error) {
    await close();
    throw error;
  }
}

it.runIf(process.env.RECORD_STOP_LIVE === '1')('公开 MCP 停录后停止读取表单，恢复录制只接收新操作', async () => {
  const executablePath = [
    process.env.ATG_CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', chromium.executablePath(),
  ].find(path => path && existsSync(path));
  const profile = await mkdtemp(join(tmpdir(), 'record-stop-contract-'));
  let context: BrowserContext | undefined;
  let recorder: Awaited<ReturnType<typeof connectRecorder>> | undefined;
  try {
    context = await chromium.launchPersistentContext(profile, { executablePath, headless: true, args: ['--remote-debugging-port=0'] });
    const page = context.pages()[0];
    await page.setContent('<title>' + title + '</title><main>' + fields.map(id => '<input id="' + id + '">').join('') + '</main>');
    // Count JavaScript getter accesses on fixture-owned plain text fields. Native typing still uses the original value.
    await page.evaluate(() => {
      const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!;
      for (const field of document.querySelectorAll('input')) {
        let reads = 0;
        Object.defineProperty(field, 'value', {
          configurable: true, set: native.set,
          get() { field.dataset.reads = String(++reads); return native.get!.call(field); },
        });
      }
    });
    const readCount = async (id: string) => Number(await page.locator('#' + id).getAttribute('data-reads'));
    async function typeInto(id: string, value: string) {
      await page.locator('#' + id).click();
      await page.keyboard.type(value);
      await page.keyboard.press('Tab');
    }
    const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    const baseline = await readCount('before');
    await typeInto('before', 'control');
    expect(await readCount('before')).toBe(baseline);

    // An optional previous checkout leaves its original listeners on this exact document before the candidate connects.
    let previousTarget: string | undefined;
    if (process.env.RECORD_STOP_PREVIOUS_ROOT) {
      const previous = await connectRecorder(process.env.RECORD_STOP_PREVIOUS_ROOT, port);
      try {
        previousTarget = previous.targetId;
        await previous.call('record.start');
        await typeInto('before', 'previous-session');
        const previousStop = await previous.call<{ events: unknown[] }>('record.stop');
        expect(JSON.stringify(previousStop.events).includes('previous-session')).toBe(true);
      } finally { await previous.close(); }
    }
    recorder = await connectRecorder(process.env.RECORD_STOP_CANDIDATE_ROOT ?? root, port);
    if (previousTarget) expect(recorder.targetId).toBe(previousTarget);
    const { call } = recorder;
    await call('record.start');
    const activeReads = await readCount('active');
    await typeInto('active', 'accepted-one');
    await page.locator('#tail').click();
    await page.keyboard.insertText('immediate-final-edit');
    // Stop immediately with focus still in the edited field. There is no blur, idle delay or intermediate query.
    const first = await call<{ events: RecordedEvent[] }>('record.stop');
    const firstInputs = first.events.filter(event => event.type === 'fill').map(event => event.params?.value);
    expect(firstInputs).toContain('accepted-one');
    expect(firstInputs).toContain('immediate-final-edit');
    expect(JSON.stringify(first.events).includes('previous-session')).toBe(false);
    expect(await readCount('active')).toBeGreaterThan(activeReads);

    const stoppedReads = await readCount('stopped');
    await typeInto('stopped', 'outside-window');
    const observedAfterStop = await readCount('stopped') !== stoppedReads;
    // Dispatch each event separately, without a keyboard or another event touching that same field.
    const directReads = await page.evaluate(() => {
      const result: Record<string, boolean> = {};
      for (const [id, type] of [['inputOnly', 'input'], ['changeOnly', 'change'], ['focusOnly', 'focusin']]) {
        const field = document.getElementById(id) as HTMLInputElement;
        field.value = 'idle-marker-' + id;
        const before = field.dataset.reads;
        if (type === 'focusin') field.focus();
        else field.dispatchEvent(new Event(type, { bubbles: true }));
        result[type] = field.dataset.reads !== before;
      }
      return result;
    });
    const saved = await call<{ steps: unknown[] }>('record.get_steps');
    expect(JSON.stringify(saved.steps).includes('outside-window')).toBe(false);
    expect(JSON.stringify(saved.steps).includes('idle-marker-')).toBe(false);
    await call('record.start');
    await typeInto('next', 'accepted-two');
    const second = await call<{ events: RecordedEvent[] }>('record.stop');
    expect(second.events.some(event => event.type === 'fill' && event.params?.value === 'accepted-two')).toBe(true);
    expect(JSON.stringify(second.events).includes('outside-window')).toBe(false);
    expect(JSON.stringify(second.events).includes('idle-marker-')).toBe(false);
    expect.soft(directReads, 'Idle recorder accessed a plain field on standalone input/change/focusin')
      .toEqual({ input: false, change: false, focusin: false });
    expect(observedAfterStop, 'The idle recorder read a plain text field after stop returned').toBe(false);
  } finally {
    try { await recorder?.close(); }
    finally {
      try { await context?.close(); }
      finally { await rm(profile, { recursive: true, force: true, maxRetries: 3 }); }
    }
  }
}, 60_000);
