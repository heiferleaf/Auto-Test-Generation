import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const root = fileURLToPath(new URL('../', import.meta.url));
const tool = 'app.discover';
const token = randomUUID().slice(0, 8);
const appName = `Atg+(${token})`;
const privateArg = `private-login-${token}`;
const windows = process.platform === 'win32';
const directory = join(inject('reportRoot'), 'discover-' + token);
const attemptedLaunch = join(directory, 'launch');
const attemptedConnection = join(directory, 'connection');
const guard = join(directory, 'guard.cjs');
const installDirs = ['A Local App', 'B Local App'].map(folder => join(directory, folder));
const installations = installDirs.map(folder => join(folder, appName + '.exe'));
const sibling = join(installDirs[0], appName + ' Studio.exe');
const forceFailure = join(directory, 'fail-query');
const observedFailure = join(directory, 'failed-query');
const localAppData = join(directory, 'Local App Data');
const programFiles = join(directory, 'Program Files');
const presetPaths = [join(localAppData, 'Programs'), programFiles]
  .map(folder => join(folder, 'Microsoft VS Code', 'Code.exe'));

// The test controls the listener independently of any port declared on its
// command line. An owner check needs no HTTP, WebSocket or even TCP probe.
const listener = `
  const net = require('node:net');
  const fs = require('node:fs');
  process.on('disconnect', () => process.exit());
  setTimeout(() => process.exit(1), 60000).unref();
  const server = net.createServer(socket => {
    fs.writeFileSync(process.env.ATTEMPTED_CONNECTION, 'connected');
    socket.destroy();
  }).listen(+process.env.LISTEN_PORT, '127.0.0.1', () => process.send('ready'));
  process.on('message', command => {
    if (command === 'stop-listening') server.close(() => process.send('closed'));
  });
`;

async function unusedPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

type Ports = 'own' | 'none' | number | ((flag: string) => string[]);

async function runApp(children: ChildProcess[], mode: Ports) {
  const port = await unusedPort();
  const flag = '--remote-debugging-port=' + (typeof mode === 'number' ? mode : port);
  const args = typeof mode === 'function' ? mode(flag) : mode === 'none' ? ['--ui-port=' + port] : [flag];
  const child = spawn(process.execPath, [join(directory, 'listener.cjs'), ...args, '--login=' + privateArg, '--document=' + sibling], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, LISTEN_PORT: String(port), ATTEMPTED_CONNECTION: attemptedConnection },
  });
  children.push(child);
  let error = '';
  child.stderr?.on('data', chunk => { error += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Listener startup timed out ' + error)), 5_000);
    child.once('error', reason => { clearTimeout(timer); reject(reason); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error('Listener exited ' + code + ' ' + error)); });
    child.once('message', value => {
      clearTimeout(timer);
      if (value === 'ready') resolve();
      else reject(new Error('Unexpected listener message'));
    });
  });
  return port;
}

async function withListeners(run: (children: ChildProcess[]) => Promise<void>) {
  const children: ChildProcess[] = [];
  try {
    await run(children);
    for (const child of children) expect(child.exitCode ?? child.signalCode).toBeNull();
    expect(existsSync(attemptedConnection)).toBe(false);
    expect(existsSync(attemptedLaunch)).toBe(false);
  } finally {
    for (const child of children) {
      if (child.pid && (child.exitCode ?? child.signalCode) === null) child.kill();
    }
    await vi.waitFor(() => {
      for (const child of children) {
        if (child.pid) expect(child.exitCode ?? child.signalCode).not.toBeNull();
      }
    }, { timeout: 5000 });
  }
}

function normalized(value: string) {
  return value.trim().toLowerCase().replace(/\.exe$/, '').replaceAll(' ', '');
}

describe('UC-01 read-only app discovery through MCP stdio', () => {
  const client = new Client({ name: 'discovery-contract', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, cwd: root, args: ['--import', 'tsx', 'src/mcp/main.ts'], stderr: 'pipe',
    env: windows ? {
      NODE_OPTIONS: '--require="' + guard.replaceAll('\\', '/') + '"',
      PATH: [installDirs[1], installDirs[0], process.env.PATH].join(delimiter),
      LOCALAPPDATA: localAppData, PROGRAMFILES: programFiles,
    } : {},
  });
  let diagnostics = '';
  transport.stderr?.on('data', chunk => { diagnostics += String(chunk); });
  beforeAll(async () => {
    if (windows) {
      await mkdir(directory);
      await writeFile(join(directory, 'listener.cjs'), listener);
      for (const folder of installDirs) await mkdir(folder);
      for (const file of presetPaths) {
        await mkdir(dirname(file), { recursive: true });
        await copyFile(join(process.env.SystemRoot!, 'System32', 'where.exe'), file);
      }
      // Observe even short-lived relaunches of the queried executable. Only
      // the SDK child and its descendants inherit this NODE_OPTIONS value.
      const protectedNames = [appName, appName + ' Studio', 'Code'].map(value => value.toLowerCase());
      await writeFile(guard, `
        if (process.env.ATG_DISCOVER_SERVER && process.env.ATG_DISCOVER_SERVER !== String(process.pid)
            && (process.argv.length < 2 || process.argv.some(arg => arg.startsWith('--remote-debugging-port')))) {
          require('node:fs').writeFileSync(${JSON.stringify(attemptedLaunch)}, 'launched');
          process.exit(53);
        }
        process.env.ATG_DISCOVER_SERVER = String(process.pid);
        const fs = require('node:fs');
        const path = require('node:path');
        const prototype = require('node:child_process').ChildProcess.prototype;
        const spawn = prototype.spawn;
        prototype.spawn = function(options) {
          const executable = path.basename(options.file).toLowerCase().replace(/\\.exe$/, '');
          if (${JSON.stringify(protectedNames)}.includes(executable)) {
            fs.writeFileSync(${JSON.stringify(attemptedLaunch)}, 'attempt');
            throw new Error('Discovery tried to launch a local fixture');
          }
          if (['powershell', 'pwsh'].includes(executable) && fs.existsSync(${JSON.stringify(forceFailure)})) {
            fs.writeFileSync(${JSON.stringify(observedFailure)}, 'failed');
            throw Object.assign(new Error('Controlled system query failure'), { code: 'EACCES' });
          }
          return spawn.call(this, options);
        };
      `);
    }
    try { await client.connect(transport, { timeout: 15_000 }); }
    catch (error) { throw new Error('Discovery stdio startup failed ' + diagnostics, { cause: error }); }
  }, 20_000);
  afterAll(async () => {
    await client.close();
    expect(diagnostics).not.toContain(privateArg);
    expect(diagnostics).not.toContain(basename(sibling));
    expect(existsSync(attemptedLaunch)).toBe(false);
  }, 10_000);

  async function request(args: Record<string, unknown>) {
    const reply = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 20_000 });
    expect(JSON.stringify(reply)).not.toContain(privateArg);
    expect(JSON.stringify(reply)).not.toContain(basename(sibling));
    expect(Object.keys(reply).filter(key => !['content', 'isError', 'structuredContent'].includes(key))).toEqual([]);
    expect(reply.content).toEqual([{ type: 'text', text: replyText(reply) }]);
    return reply;
  }

  async function discover(name: string, aliases: string[] = []) {
    const reply = await request({ name });
    const text = replyText(reply);
    expect(reply.isError, text).not.toBe(true);
    const result = JSON.parse(text);
    if (reply.structuredContent !== undefined) expect(reply.structuredContent).toEqual(result);
    expect(result).toEqual({ matches: expect.any(Array), truncated: expect.any(Boolean) });
    expect(result.matches.length).toBeLessThanOrEqual(10);
    if (result.truncated) expect(result.matches).toHaveLength(10);
    const seen = new Set<string>();
    for (const match of result.matches) {
      expect(match).toEqual({
        name: expect.any(String), appPath: expect.any(String), running: expect.any(Boolean), ports: expect.any(Array),
      });
      expect([name, ...aliases].map(normalized)).toContain(normalized(match.name));
      expect(isAbsolute(match.appPath)).toBe(true);
      const key = match.appPath.toLowerCase();
      expect(seen.has(key)).toBe(false);
      seen.add(key);
      if (!match.running) expect(match.ports).toEqual([]);
      expect(new Set(match.ports).size).toBe(match.ports.length);
      for (const port of match.ports) {
        expect(Number.isInteger(port) && port > 0 && port <= 65535).toBe(true);
      }
    }
    return result;
  }

  it('publishes a single discover tool requiring only a software name', async () => {
    const entries = (await client.listTools()).tools.filter(entry => entry.name === tool);
    expect(entries).toHaveLength(1);
    expect(entries[0].description).toMatch(/\S/);
    expect(entries[0].inputSchema.required).toEqual(['name']);
    expect(Object.keys(entries[0].inputSchema.properties ?? {})).toEqual(['name']);
    expect(entries[0].inputSchema.properties).toMatchObject({ name: { type: 'string' } });
  });

  it('refuses invalid names without mistaking an unavailable tool for validation', async () => {
    const names = [null, 3, false, [], {}, '', '   ', 'x'.repeat(121), 'C:\\Apps\\A.exe', './A', 'A*', 'A?', 'A\nB', 'A\0B'];
    for (const args of [{}, ...names.map(name => ({ name }))]) {
      const message = expectReadFailure(await request(args));
      expect(message).toMatch(/name|名称|软件名|应用名/i);
    }
  }, 25_000);

  it.runIf(windows)('returns a genuine empty result for an absent 120-character name after trimming', async () => {
    expect(await discover('  ' + appName.padEnd(120, 'Q') + '  ')).toEqual({ matches: [], truncated: false });
  }, 25_000);

  it.runIf(windows)('finds both idle unregistered installations without launching them or including a similarly named file', async () => {
    // Existing, valid PE files. Only the child MCP environment sees their
    // directories on PATH. The test never executes any of these copies.
    for (const file of [...installations, sibling]) {
      await copyFile(join(process.env.SystemRoot!, 'System32', 'where.exe'), file);
    }
    await withListeners(async children => {
      await runApp(children, 'own');
      const paths = await Promise.all(installations.map(path => realpath(path)));
      const result = await discover('  ' + appName.toLowerCase() + '.EXE  ');
      expect(result.truncated).toBe(false);
      expect(result.matches).toHaveLength(paths.length);
      for (const [index, path] of paths.entries()) {
        const match = result.matches[index];
        expect(match.running).toBe(false);
        expect(match.appPath.toLowerCase()).toBe(path.toLowerCase());
        expect(await realpath(match.appPath)).toBe(path);
      }
    });
  }, 40_000);

  it.runIf(windows)('reports system query failure separately from a successful lookup with no matches', async () => {
    await writeFile(forceFailure, '');
    try {
      const reply = await request({ name: 'Absent-' + token });
      expect(existsSync(observedFailure)).toBe(true);
      const message = expectReadFailure(reply);
      expect(message).toMatch(/查询|系统|发现|访问|query|discover|system|access/i);
      expect(JSON.stringify(reply)).not.toContain('matches');
    } finally {
      await unlink(forceFailure);
    }
    expect(await discover('Absent-' + token)).toEqual({ matches: [], truncated: false });
  }, 45_000);

  it.runIf(windows)('returns every installation of a preset, including both local and system roots', async () => {
    const result = await discover('vscode', ['Visual Studio Code', 'Microsoft Visual Studio Code', 'Code', 'Code - Insiders']);
    const fixtureMatches = result.matches.filter((match: { appPath: string }) =>
      match.appPath.toLowerCase().startsWith(directory.toLowerCase()));
    expect(fixtureMatches).toHaveLength(presetPaths.length);
    for (const [index, path] of presetPaths.entries()) {
      const match = fixtureMatches[index];
      expect(match.appPath.toLowerCase()).toBe(path.toLowerCase());
      expect(await realpath(match.appPath)).toBe(await realpath(path));
      expect(match.running).toBe(false);
      expect(match.ports).toEqual([]);
    }
  }, 25_000);

  it.runIf(windows)('checks each declared port against its own PID even for processes using the same executable', async () => {
    const path = await realpath(process.execPath);
    const nodePorts = async (): Promise<number[]> => {
      const result = await discover('  ' + basename(path).toUpperCase() + '  ');
      const matches = result.matches.filter((match: { appPath: string }) => match.appPath.toLowerCase() === path.toLowerCase());
      expect(matches).toHaveLength(1);
      expect(matches[0].running).toBe(true);
      return matches[0].ports;
    };
    // Other processes can legitimately use this Node installation. Snapshot
    // their ports before any test process starts, then check exact changes.
    const baseline = await nodePorts();
    await withListeners(async children => {
      const plain = await runApp(children, 'none');
      const wrong = await runApp(children, plain);
      const own = await runApp(children, 'own');
      const secondOwn = await runApp(children, 'own');
      const secondListener = children[children.length - 1];
      const otherFlag = '--remote-debugging-port=' + plain;
      const decoys = {
        positional: await runApp(children, flag => ['--', flag]),
        title: await runApp(children, flag => ['--title=summary ' + flag + ' notes']),
        duplicate: await runApp(children, flag => [flag, flag]),
        conflictingFirst: await runApp(children, flag => [flag, otherFlag]),
        conflictingLast: await runApp(children, flag => [otherFlag, flag]),
      };
      const current = await nodePorts();
      expect(current).not.toContain(plain);
      expect(current).not.toContain(wrong);
      for (const [kind, port] of Object.entries(decoys)) {
        expect.soft(current.includes(port), 'Unexpected debugging port from ' + kind).toBe(false);
      }
      expect(baseline).not.toContain(own);
      expect(baseline).not.toContain(secondOwn);
      expect(new Set(current)).toEqual(new Set([...baseline, own, secondOwn]));

      // Keep the PID and its command line alive after only its listener closes.
      const closed = once(secondListener, 'message', { signal: AbortSignal.timeout(5000) });
      secondListener.send('stop-listening');
      const [message] = await closed;
      expect(message).toBe('closed');
      expect(new Set(await nodePorts())).toEqual(new Set([...baseline, own]));
    });
  }, 55_000);

  it.skipIf(windows)('reports that system lookup is unavailable on this platform', async () => {
    expect(expectReadFailure(await request({ name: appName }))).toMatch(/Windows|不支持|unsupported/i);
  });
});
