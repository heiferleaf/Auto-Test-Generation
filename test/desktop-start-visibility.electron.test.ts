import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { launchOwnedTarget, loadTargetCatalog, resolveTargetSpec } from '../src/mcp/launch-target';
import { windowsTargetRuntime, type TargetRuntime } from '../src/mcp/target-process';
import { SCRIPT_SCHEMA } from '../src/types/step';
import { readDesktop } from './fixtures/read-desktop';
import { replyText } from './helpers/read-text-failure';

const root = fileURLToPath(new URL('../', import.meta.url));
const electron = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = join(root, 'test/fixtures/desktop-start-visibility.cjs');

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const execFile = Object.assign(vi.fn(actual.execFile), {
    [promisify.custom]: vi.fn(promisify(actual.execFile)),
  });
  return { ...actual, execFile, spawn: vi.fn(actual.spawn) };
});

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function temporaryDirectory() {
  const path = await mkdtemp(join(tmpdir(), 'atg-desktop-'));
  const identity = await lstat(path, { bigint: true });
  return { path, async remove() {
    const current = await lstat(path, { bigint: true });
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
      throw new Error('Replaced test directory at ' + path);
    }
    await rm(path, { recursive: true, force: true, maxRetries: 5 });
  } };
}

describe.runIf(process.platform === 'win32')('UC-01 Windows launch visibility', () => {
  const start = vi.mocked(spawn);
  const query = vi.mocked(promisify(execFile));
  const callbackQuery = vi.mocked(execFile);
  const intercepted = new Error('Stopped at the Windows process boundary');

  afterEach(async () => {
    vi.unstubAllEnvs();
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    start.mockReset().mockImplementation(actual.spawn);
    callbackQuery.mockReset().mockImplementation(actual.execFile);
    query.mockReset().mockImplementation(promisify(actual.execFile));
  });

  function checkDesktopRequest(exe: string, port: number) {
    expect(start.mock.calls).toHaveLength(1);
    const [command, args, options] = start.mock.calls[0];
    expect(command).toBe(exe);
    expect(args).toContain('--remote-debugging-port=' + port);
    expect(args.filter(arg => /^--(?:headless|start-minimized)(?:=|$)/i.test(arg))).toEqual([]);
    expect(options?.shell ?? false).toBe(false);
    expect(options?.windowsHide ?? false, 'User-facing executable requested SW_HIDE').toBe(false);
  }

  it.each([false, true])('lets a desktop target show its main window (detached=%s)', detached => {
    const exe = 'D:\\Fixture Programs\\Lab Editor.exe';
    start.mockImplementation(() => { throw intercepted; });
    expect(() => windowsTargetRuntime.spawn(exe, ['--remote-debugging-port=42527'], detached)).toThrow(intercepted);
    checkDesktopRequest(exe, 42527);
  });

  it.each(['codebuddy', 'vscode'] as const)('keeps the final %s catalog command visible with its assigned profile and port', async name => {
    const exe = 'D:\\Fixture Programs\\Lab Editor.exe';
    const profile = 'C:\\Test Profiles\\isolated';
    const port = 42528;
    const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null }) as ChildProcess;
    start.mockImplementation(() => child);
    const runtime: TargetRuntime = {
      resolveExecutable: async () => exe,
      createProfile: async () => profile,
      freePort: async () => port,
      spawn: windowsTargetRuntime.spawn,
      ready: async () => {},
      ownsPort: async () => true,
      terminate: async () => true,
    };
    const owned = await launchOwnedTarget({ root, name, runtime });
    try {
      expect(owned.result).toMatchObject({ name, port });
      checkDesktopRequest(exe, port);
      expect(start.mock.calls[0][1]).toContain('--user-data-dir=' + profile);
    } finally { await owned.stop(); }
  });

  it('also lets an executable given directly via appPath show its window', async () => {
    const adapter = new PlaywrightCdpAdapter();
    const port = await freePort();
    start.mockImplementation(() => { throw intercepted; });
    try {
      await expect(adapter.connect({ appPath: process.execPath, port })).rejects.toThrow();
      checkDesktopRequest(process.execPath, port);
    } finally { await adapter.disconnect(); }
  }, 15_000);

  it('keeps both PATH and registry discovery helpers hidden during a successful lookup', async () => {
    const dir = await temporaryDirectory();
    const shell = join(dir.path, 'pwsh.exe');
    const installation = join(dir.path, 'Registry only');
    const editor = join(installation, 'WorkBuddy Code CN.exe');
    const pathSearch = /\bwhere(?:\.exe)?$/i;
    const registry = /\b(?:powershell|pwsh)(?:\.exe)?$/i;
    function answer(command: string, args: readonly string[]) {
      if (pathSearch.test(command)) {
        if (/^pwsh(?:\.exe)?$/i.test(args[0])) return shell + '\r\n';
        throw new Error('No editor in PATH');
      }
      if (registry.test(command) && /Uninstall/i.test(args.join(' '))) {
        return JSON.stringify({ DisplayName: 'WorkBuddy Code CN (User)', DisplayIcon: editor + ',0' });
      }
      throw new Error('Unexpected discovery helper ' + command);
    }
    try {
      await mkdir(installation);
      await Promise.all([writeFile(shell, ''), writeFile(editor, '')]);
      for (const key of ['ATG_TARGET_EXE', 'CODEBUDDY_EXE', 'PATH']) vi.stubEnv(key, '');
      for (const key of ['LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)']) vi.stubEnv(key, dir.path);
      const child = new EventEmitter() as ChildProcess;
      query.mockImplementation((command, args) => Object.assign(
        Promise.resolve().then(() => ({ stdout: answer(command, args ?? []), stderr: '' })), { child },
      ));
      callbackQuery.mockImplementation((command, args, options, callback) => {
        // Omitting options must fail the visibility assertion, not hang the callback.
        const done = typeof options === 'function' ? options as typeof callback : callback;
        let stdout: string;
        try { stdout = answer(command, args ?? []); }
        catch (error) { done?.(error as Error, '', ''); return child; }
        done?.(null, stdout, '');
        return child;
      });
      start.mockImplementation(() => { throw intercepted; });
      const spec = resolveTargetSpec('codebuddy', loadTargetCatalog(root));
      await expect(windowsTargetRuntime.resolveExecutable(spec)).resolves.toBe(editor);
      const helpers = [...query.mock.calls, ...callbackQuery.mock.calls, ...start.mock.calls];
      expect(helpers.some(([command]) => pathSearch.test(command))).toBe(true);
      expect(helpers.some(([command, args]) => registry.test(command) && /Uninstall/i.test(args?.join(' ') ?? ''))).toBe(true);
      for (const [command, , options] of helpers) expect(options?.windowsHide, command).toBe(true);
    } finally { await dir.remove(); }
  });

  it.runIf(!!electron)('opens an inactive desktop window and accepts one trusted MCP click without taking focus', async () => {
    readDesktop({ requireIsolation: true });
    const dir = await temporaryDirectory();
    const profile = dir.path;
    const client = new Client({ name: 'desktop-visibility', version: '1' });
    let child: ChildProcess | undefined;
    let workbench = false;
    let verifiedPort: number | undefined;
    async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      const reply = await client.callTool({ name, arguments: args });
      const text = replyText(reply);
      if (reply.isError) throw new Error(name + ': ' + text);
      return JSON.parse(text);
    }
    const log = async () => (await readFile(join(profile, 'native-events.jsonl'), 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
    try {
      child = windowsTargetRuntime.spawn(electron!, [fixture, '--user-data-dir=' + profile, '--remote-debugging-port=0'], false);
      const shown = { pid: child.pid, event: 'ready', visible: true, minimized: false, focused: false };
      await vi.waitFor(async () => expect(await log()).toEqual([shown]), { timeout: 10_000 });
      const cdpPort = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
      expect(cdpPort).toBeGreaterThan(0);
      expect(await windowsTargetRuntime.ownsPort(child.pid!, cdpPort)).toBe(true);
      verifiedPort = cdpPort;
      await client.connect(new StdioClientTransport({ command: process.execPath, cwd: root, args: ['--import', 'tsx', 'src/mcp/main.ts'] }));
      const port = await freePort();
      const wb = await call<{ url: string; reused: boolean }>('workbench.start', { port, cdpPort });
      workbench = wb.reused === false;
      expect(workbench).toBe(true);
      expect(Number(new URL(wb.url).port)).toBe(port);
      await call('app.connect', { port: cdpPort });
      const targets = await call<{ id: string; type: string; title: string }[]>('app.list_targets');
      const pages = targets.filter(entry => entry.type === 'page');
      expect(pages).toMatchObject([{ title: 'Desktop intake' }]);
      const targetId = pages[0].id;
      const locator = { role: 'button', name: 'Register', textExact: true };
      const nodes = await call<unknown[]>('page.snapshot', { targetId });
      expect(nodes).toContainEqual(expect.objectContaining({ name: 'Register', visible: true }));
      const read = () => call('page.read_text', { targetId, locator: { css: 'output' } });
      expect(await read()).toEqual({ text: 'Pending', truncated: false });
      const script = { schema: SCRIPT_SCHEMA, app: { name: 'Desktop intake' }, steps: [
        { id: 'register', source: 'agent', type: 'click', target: targetId, locator },
      ] };
      expect(await call('script.open', { script })).toMatchObject({ opened: true });
      expect(await log()).toEqual([shown]);
      expect(await call('actions.execute_steps', { script, includeProgress: true })).toMatchObject({
        ok: true, progress: { register: 'pass' },
      });
      expect(await read()).toEqual({ text: 'Registered 1', truncated: false });
      // The independent renderer-to-main event stream can lag the CDP response.
      const expected = [shown, ...['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
        .map(event => ({ ...shown, event, trusted: true, control: 'BUTTON' }))];
      await vi.waitFor(async () => expect(await log()).toEqual(expected), { timeout: 2_000 });
    } finally {
      try {
        try { if (workbench) await call('workbench.stop'); }
        finally { await client.close(); }
      } finally {
        try {
          if (child?.pid && verifiedPort && (child.exitCode ?? child.signalCode) == null) {
            await windowsTargetRuntime.terminate(child, verifiedPort);
          }
        } finally {
          if (child?.pid && (child.exitCode ?? child.signalCode) == null) {
            child.kill();
            await vi.waitFor(() => expect(child!.exitCode ?? child!.signalCode).not.toBeNull(), { timeout: 6_000 });
          }
          await dir.remove();
        }
      }
    }
  }, 70_000);
});
