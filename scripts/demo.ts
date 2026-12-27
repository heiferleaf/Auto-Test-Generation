/** Runs the public example in a disposable application, using the same MCP tools as an agent. */
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright';

const sample = resolve('test/fixtures/discovery-studio');
const script = resolve('examples/discovery-studio.script.json');

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ready, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ready);
  });
  const bound = server.address();
  await new Promise<void>(done => server.close(() => done()));
  if (!bound || typeof bound === 'string') throw new Error('无法为示例工作台分配独立端口');
  return bound.port;
}

async function startSample(profile: string, onExit: (reason: Error) => void) {
  const electron = process.env.ATG_RENDERED_TEXT_ELECTRON;
  if (electron) {
    if (!existsSync(electron)) throw new Error(`找不到 ATG_RENDERED_TEXT_ELECTRON 指定的运行时 ${electron}`);
    const worker = new Worker(new URL('./demo-electron.mjs', import.meta.url), {
      workerData: {
        executablePath: electron,
        args: [join(sample, 'main.cjs'), '--user-data-dir=' + profile],
      },
    });
    const closed = new Promise<void>(done => worker.once('exit', () => done()));
    worker.on('error', onExit);
    await Promise.race([once(worker, 'message'), closed]);
    closed.then(() => onExit(new Error('示例应用已退出')));
    return { name: 'Electron', close: () => { worker.postMessage('close'); return closed; } };
  }

  const executablePath = [
    process.env.ATG_CHROME_PATH, chromium.executablePath(),
    join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft/Edge/Application/msedge.exe'),
    join(process.env.ProgramFiles ?? '', 'Google/Chrome/Application/chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium',
  ].find((file): file is string => !!file && existsSync(file));
  if (!executablePath) throw new Error('找不到可用的浏览器，请运行 npx playwright install chromium 或指定示例运行时');
  const context = await chromium.launchPersistentContext(profile, {
    executablePath, headless: true, viewport: { width: 1080, height: 760 },
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
    args: ['--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'],
  });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(pathToFileURL(join(sample, 'index.html')).href);
    page.once('close', () => onExit(new Error('示例页面已关闭')));
    return { name: 'Chromium 浏览器（工作台体验）', close: () => context.close() };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function call<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
  const block = Array.isArray(response.content) ? response.content[0] : undefined;
  if (block?.type !== 'text' || typeof block.text !== 'string') throw new Error(`${name} 没有返回可读结果`);
  if (response.isError) throw new Error(`${name} 调用失败，${block.text}`);
  return JSON.parse(block.text) as T;
}

async function runExample(port: number, exit: AbortController) {
  const { signal } = exit;
  const client = new Client({ name: 'workbench-example', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'],
  });
  try {
    await client.connect(transport);
    if (signal.aborted) return;
    client.onclose = () => exit.abort(new Error('MCP 连接意外中断'));
    const wb = await call<{ url: string; reused: boolean }>(client, 'workbench.start', {
      port: await availablePort(), cdpPort: port,
    });
    // An unrelated workbench could have acquired the ephemeral port between bind and start.
    if (wb.reused !== false) throw new Error('示例端口已被占用，保留已有工作台，请重新启动示例');
    try {
      if (signal.aborted) return;
      const connected = await call<{ connected: boolean; port: number }>(client, 'app.connect', { port });
      if (signal.aborted) return;
      if (!connected.connected || connected.port !== port) throw new Error('工作台没有连接到本次示例');
      const run = await call<{ ok: boolean; error?: string; failedStepId?: string }>(client,
        'actions.execute_steps', { path: script, includeProgress: true });
      if (signal.aborted) return;
      if (!run.ok) throw new Error(`示例执行失败，步骤 ${run.failedStepId ?? '未知'}，${run.error ?? '请检查环境'}`);
      const url = new URL(wb.url);
      url.searchParams.set('live', '1');
      url.searchParams.set('cdp', String(port));
      console.log('示例运行完成。打开工作台，点选步骤查看配图，或点击「运行全部」再次执行。');
      console.log('按 Enter 退出并清理本次示例。\n' + url.href);
      await once(signal, 'abort');
    } finally {
      const stopped = await call<{ stopped: boolean }>(client, 'workbench.stop', {});
      if (!stopped.stopped) throw new Error('工作台退出未确认');
    }
  } finally {
    await client.close();
  }
}

async function main() {
  const directory = await mkdtemp(join(tmpdir(), 'electron-auto-test-demo-'));
  const profile = join(directory, 'profile');
  const input = createInterface({ input: process.stdin });
  const exit = new AbortController();
  const end = () => exit.abort(null);
  input.once('line', end).once('close', end).once('SIGINT', end);
  process.once('SIGINT', end).once('SIGTERM', end).once('SIGHUP', end);
  try {
    const app = await startSample(profile, reason => exit.abort(reason));
    try {
      if (!exit.signal.aborted) {
        console.log(`正在通过 MCP 运行本机 ${app.name} 示例。仅使用隔离的合成数据。`);
        const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('示例调试端口无效');
        await runExample(port, exit);
      }
      if (exit.signal.reason instanceof Error) throw exit.signal.reason;
    } finally {
      await app.close();
    }
  } finally {
    input.close();
    process.off('SIGINT', end).off('SIGTERM', end).off('SIGHUP', end);
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
