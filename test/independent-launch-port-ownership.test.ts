import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { runLaunchTarget, type SpawnLaunch } from '../src/mcp/launch-target';

const execute = promisify(execFile);
const root = process.cwd();
const launchScript = 'scripts/launch-target.mjs';

async function occupy(debuggerAvailable: boolean) {
  const server = createServer((_req, res) => {
    res.setHeader('Connection', 'close');
    res.end(JSON.stringify(debuggerAvailable
      ? [{ id: 'other', type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/other' }]
      : []));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port: number = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

// Run the actual launcher in a child process. Only the desktop binary is replaced.
// A fresh /json endpoint appears at the port the launcher asked our fake application to bind.
const substitute = `
  import cp from 'node:child_process';
  import { EventEmitter } from 'node:events';
  import { createServer } from 'node:http';
  import { syncBuiltinESMExports } from 'node:module';
  cp.spawn = (exe, args) => {
    if (exe !== process.execPath) throw new Error('Unexpected executable ' + exe);
    const flag = args.find(arg => arg.startsWith('--remote-debugging-port='));
    const port = Number(flag?.split('=')[1]);
    if (!port) throw new Error('Missing debug port');
    console.error('TEST_LAUNCH=' + port);
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid, exitCode: null, signalCode: null, unref() {}, kill() { return true; },
    });
    const mode = process.env.ATG_TEST_LAUNCH;
    const startEndpoint = () => createServer((req, res) => {
      const id = mode === 'replaced' ? 'other' : 'new';
      const type = mode === 'worker' ? 'service_worker' : 'page';
      res.setHeader('Connection', 'close');
      res.end(JSON.stringify([{ type, id, webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/' + id }]));
    }).listen(port, '127.0.0.1').unref();
    if (mode === 'replaced') {
      setTimeout(() => {
        child.exitCode = 0;
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      }, 5);
      setTimeout(startEndpoint, 40);
    } else {
      startEndpoint();
    }
    return child;
  };
  syncBuiltinESMExports();
`;
const preload = 'data:text/javascript;base64,' + Buffer.from(substitute).toString('base64');

function launcher(port: number, platform: 'linux' | 'darwin', mode: 'page' | 'worker' | 'replaced' = 'page') {
  const starts: number[] = [];
  const spawnLaunch: SpawnLaunch = async (script, env) => {
    let stderr = '';
    try {
      const result = await execute(process.execPath, ['--import', preload, script, 'nopause'], {
        env: { ...env, ATG_READY_TIMEOUT_MS: '2000', ATG_TEST_LAUNCH: mode }, timeout: 8000, windowsHide: true,
      });
      stderr = result.stderr;
      return result.stdout;
    } catch (error) {
      stderr = (error as { stderr?: string }).stderr ?? String(error);
      throw new Error(stderr);
    } finally {
      for (const match of stderr.matchAll(/TEST_LAUNCH=(\d+)/g)) starts.push(Number(match[1]));
    }
  };
  const run = (explicit: boolean) => runLaunchTarget({
    root, platform, spawnLaunch, name: 'example', port: explicit ? port : undefined,
    catalog: [{ name: 'example', label: 'Example', port,
      platforms: { [platform]: { exe: process.execPath, launchScript } } }],
  });
  return { starts, run };
}

it.each<['linux' | 'darwin', boolean]>([
  ['linux', true], ['darwin', false],
])('rejects an occupied explicit %s port without launching or adopting another instance', async (platform, cdp) => {
  const { port, close } = await occupy(cdp);
  try {
    const { run, starts } = launcher(port, platform);
    await expect(run(true)).rejects.toThrow(/占用|已在使用|冲突|in use|busy|occupied/i);
    expect(starts).toEqual([]);
  } finally {
    await close();
  }
}, 12_000);

it.each<['linux' | 'darwin', boolean]>([
  ['linux', true], ['darwin', false],
])('launches once on another port when the %s catalog default is occupied', async (platform, cdp) => {
  const { port, close } = await occupy(cdp);
  try {
    const { run, starts } = launcher(port, platform);
    const result = await run(false);
    expect(result.port).toBeGreaterThan(port);
    expect(result.jsonUrl).toBe('http://localhost:' + result.port + '/json');
    expect(starts).toEqual([result.port]);
  } finally {
    await close();
  }
}, 12_000);

it('rejects a different application appearing on the newly selected port after the launcher exits', async () => {
  const { port, close } = await occupy(false);
  await close();
  const { run, starts } = launcher(port, 'linux', 'replaced');
  await expect(run(true)).rejects.toThrow(/退出|未接入|exit/i);
  expect(starts).toEqual([port]);
}, 12_000);

it('does not report a service worker as a usable application window', async () => {
  const { port, close } = await occupy(false);
  await close();
  const { run, starts } = launcher(port, 'darwin', 'worker');
  await expect(run(true)).rejects.toThrow(/就绪|超时|目标|页面|窗口|timeout|target|CDP|DevTools/i);
  expect(starts).toEqual([port]);
}, 12_000);

it('keeps manual --dry-run usable on a free port without launching the executable', async () => {
  const { port, close } = await occupy(false);
  await close();
  const env = { ...process.env };
  delete env.CDP_PORT;
  delete env.ATG_TARGET_EXE;
  const result = await execute(process.execPath, [
    '--import', preload, launchScript, '--dry-run', '--exe', process.execPath, '--port', String(port),
  ], { env, timeout: 8000, windowsHide: true });
  expect(result.stdout).toContain('http://localhost:' + port + '/json');
  expect(result.stderr).not.toContain('TEST_LAUNCH=');
}, 12_000);

const manual = join(root, 'scripts', 'launch-vscode.cmd');
it('ships the Windows manual VS Code entry point', () => {
  expect(existsSync(manual), manual).toBe(true);
});

async function invokeManual(port: number, exe: string) {
  return execute('cmd.exe', ['/d', '/s', '/c', '""%ATG_TEST_CMD%" nopause"'], {
    cwd: tmpdir(), windowsVerbatimArguments: true, windowsHide: true, timeout: 12_000,
    env: { ...process.env, ATG_TEST_CMD: manual, ATG_NOPAUSE: '1', VSCODE_EXE: exe, CDP_PORT: String(port) },
  }).then(output => ({ ...output, code: 0 }), (e: { stdout: string; stderr: string; code: number }) => e);
}

it.skipIf(process.platform !== 'win32')('respects the VS Code executable override and returns a diagnostic for an invalid installation', async () => {
  const { port, close } = await occupy(true);
  try {
    const result = await invokeManual(port, join(tmpdir(), 'missing-vscode-' + process.pid, 'Code.exe'));
    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toContain('VSCODE_EXE');
  } finally {
    await close();
  }
}, 15_000);

it.skipIf(process.platform !== 'win32')('reports an occupied CDP_PORT via the manual VS Code command from another directory', async () => {
  const { port, close } = await occupy(true);
  try {
    // Use Node as the executable override. Do not look up or launch any installed application.
    const result = await invokeManual(port, process.execPath);
    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toContain(String(port));
    expect(result.stdout + result.stderr).toMatch(/占用|已在使用|冲突|in use|busy|occupied/i);
  } finally {
    await close();
  }
}, 15_000);
