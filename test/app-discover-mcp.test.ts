import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, inject, it, onTestFinished, vi } from 'vitest';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const root = fileURLToPath(new URL('../', import.meta.url));
const tool = 'app.discover';
const token = randomUUID().slice(0, 8);
const appName = `Atg+(${token})`;
const privateArg = `private-login-${token}`;
const windows = process.platform === 'win32';
const debug = process.env.ATG_LAUNCH_DEBUG === '1';
const directory = join(inject('reportRoot'), 'discover-' + token);
const attemptedLaunch = join(directory, 'launch');
const guard = join(directory, 'guard.cjs');
const listenerName = 'AtgListener' + token;
const listenerExe = join(directory, listenerName + '.exe');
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
async function buildListener() {
  const source = join(directory, 'listener.cs');
  await writeFile(source, `
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Threading;
using System.Threading.Tasks;
class Listener {
  static async Task<bool> DetectConnection(TcpListener server) {
    try {
      using (await server.AcceptTcpClientAsync()) { return true; }
    } catch (ObjectDisposedException) { return false; }
    catch (SocketException error) {
      if (error.SocketErrorCode != SocketError.OperationAborted && error.SocketErrorCode != SocketError.Interrupted) throw;
      return false;
    }
  }
  static void Main() {
    using (var deadline = new Timer(_ => Environment.Exit(1), null, 60000, -1)) {
      var port = int.Parse(Environment.GetEnvironmentVariable("LISTEN_PORT"));
      var server = new TcpListener(IPAddress.Loopback, port);
      server.Start();
      var observed = DetectConnection(server);
      Console.WriteLine("ready|{0}|{1}", Process.GetCurrentProcess().Id, ((IPEndPoint)server.LocalEndpoint).Port);
      var command = Console.ReadLine();
      server.Stop();
      // Join the outstanding accept before publishing a result or acknowledging
      // stop-listening. Missing evidence must never mean "no connection".
      var connected = observed.GetAwaiter().GetResult();
      File.WriteAllText(Environment.GetEnvironmentVariable("ATG_OBSERVATION"), connected ? "connected" : "idle");
      if (command == "stop-listening") {
        Console.WriteLine("closed");
        Console.ReadLine();
      }
    }
  }
}`);
  const compiler = join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');
  const result = spawnSync(compiler, ['/nologo', '/target:exe', '/out:' + listenerExe, source], {
    windowsHide: true, encoding: 'utf8', timeout: 10000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

async function unusedPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

type Ports = 'own' | 'none' | number | ((flag: string) => string[]);
type Listener = {
  child: ChildProcessWithoutNullStreams; output: Interface;
  label: string; observation: string; closed: boolean; error?: string;
};
type Listeners = Listener[] & { stopping?: Promise<PromiseSettledResult<void>[]> };

async function runApp(children: Listeners, mode: Ports) {
  const port = await unusedPort();
  if (children.stopping) throw new Error('Cannot start a listener after test teardown');
  const label = listenerName + ' #' + (children.length + 1) + ' port=' + port;
  const observation = join(directory, 'observation-' + randomUUID());
  const started = Date.now();
  const failure = (stage: string) => new Error(label + ' ' + stage + ' after ' + (Date.now() - started) + 'ms');
  const flag = '--remote-debugging-port=' + (typeof mode === 'number' ? mode : port);
  const args = typeof mode === 'function' ? mode(flag) : mode === 'none' ? ['--ui-port=' + port] : [flag];
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(listenerExe, [...args, '--login=' + privateArg, '--document=' + sibling], {
      windowsHide: true,
      env: { ...process.env, LISTEN_PORT: String(port), ATG_OBSERVATION: observation },
    });
    if (!child.pid) {
      const [error] = await once(child, 'error');
      throw error;
    }
  } catch (error) {
    // Do not print spawnargs, which contain the login and document canaries.
    throw failure('spawn ' + (error as NodeJS.ErrnoException).code);
  }
  const output = createInterface({ input: child.stdout });
  const item: Listener = { child, output, label, observation, closed: false };
  children.push(item);
  child.once('close', () => { item.closed = true; });
  child.stderr.resume();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(failure('readiness timeout')), 5_000);
    const failed = (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      item.error = error.code ?? error.name;
      reject(failure('startup ' + item.error));
    };
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.once('exit', (code, signal) => { clearTimeout(timer); reject(failure('exit ' + (code ?? signal))); });
    output.once('line', value => {
      clearTimeout(timer);
      if (value === 'ready|' + child.pid + '|' + port) resolve();
      else reject(failure('unexpected readiness message'));
    });
  });
  return port;
}

async function stopListener(item: Listener) {
  const { child, output, label, observation } = item;
  try {
    const closed = () => expect(item.closed, label + ' close PID=' + child.pid).toBe(true);
    try {
      if (!item.closed) child.stdin.end();
      await vi.waitFor(closed, { timeout: 2500 });
    } catch (cause) {
      try {
        if ((child.exitCode ?? child.signalCode) === null) child.kill();
      } finally {
        await vi.waitFor(closed, { timeout: 5000 });
      }
      throw new Error(label + ' did not shut down normally', { cause });
    }
    expect(item.error, label).toBeUndefined();
    expect(child.exitCode, label).toBe(0);
    expect(await readFile(observation, 'utf8'), label + ' TCP observation').toBe('idle');
  } finally {
    output.close();
  }
}

async function withListeners(run: (children: Listeners) => Promise<void>) {
  const children: Listeners = [];
  const stop = () => children.stopping ??= Promise.allSettled(children.map(stopListener));
  const failures: unknown[] = [];
  // An outer test timeout can happen while the MCP request is still pending.
  // Close its listeners once and refuse late starts from the same callback.
  let finished = false;
  onTestFinished(async () => {
    if (finished) return;
    const results = await stop();
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Timed-out listener cleanup failed: ' + errors.join(', '));
  });
  try {
    await run(children);
    for (const { child, label } of children) expect(child.exitCode ?? child.signalCode, label).toBeNull();
    expect(existsSync(attemptedLaunch)).toBe(false);
  } catch (error) { failures.push(error); }
  // A failed assertion or a thrown kill must not strand the remaining children.
  for (const result of await stop()) {
    if (result.status === 'rejected') failures.push(result.reason);
  }
  finished = true;
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, 'Discovery and cleanup failures: ' + failures.join(', '));
}

function normalized(value: string) {
  return value.trim().toLowerCase().replace(/\.exe$/, '').replaceAll(' ', '');
}

async function expectIdleInstallations(matches: { appPath: string; running: boolean; ports: number[] }[], paths: string[]) {
  // The public ordering is by path, independent of PATH and the order of fixture creation.
  const expected = paths.map(path => path.toLowerCase()).sort();
  expect(matches.map(match => match.appPath.toLowerCase())).toEqual(expected);
  for (const match of matches) {
    expect(paths).toContain(await realpath(match.appPath));
    expect(match.running).toBe(false);
    expect(match.ports).toEqual([]);
  }
}

describe('UC-01 read-only app discovery through MCP stdio', () => {
  const client = new Client({ name: 'discovery-contract', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, cwd: root, args: ['--import', 'tsx', 'src/mcp/main.ts'], stderr: 'pipe',
    env: windows ? {
      ...(debug ? { ATG_LAUNCH_DEBUG: '1' } : {}),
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
      await buildListener();
      for (const folder of installDirs) await mkdir(folder);
      for (const file of presetPaths) {
        await mkdir(dirname(file), { recursive: true });
        await copyFile(join(process.env.SystemRoot!, 'System32', 'where.exe'), file);
      }
      // Observe Node child_process launches in the SDK child and descendants
      // inheriting NODE_OPTIONS. This is not an OS-wide process monitor.
      const protectedNames = [appName, appName + ' Studio', 'Code', listenerName].map(value => value.toLowerCase());
      await writeFile(guard, `
        if (process.env.ATG_DISCOVER_SERVER && process.env.ATG_DISCOVER_SERVER !== String(process.pid)
            && (process.argv.length < 2 || process.argv.some(arg => arg.startsWith('--remote-debugging-port')))) {
          require('node:fs').writeFileSync(${JSON.stringify(attemptedLaunch)}, 'launched');
          process.exit(53);
        }
        process.env.ATG_DISCOVER_SERVER = String(process.pid);
        const fs = require('node:fs');
        const path = require('node:path');
        const children = require('node:child_process');
        function checkLaunch(file) {
          const executable = path.basename(file).toLowerCase().replace(/\\.exe$/, '');
          if (${JSON.stringify(protectedNames)}.includes(executable)) {
            fs.writeFileSync(process.env.ATG_GUARD_CONTROL || ${JSON.stringify(attemptedLaunch)}, 'attempt');
            throw Object.assign(new Error('Discovery tried to launch a local fixture'), { code: 'ATG_GUARD_BLOCKED' });
          }
          if (['powershell', 'pwsh'].includes(executable) && fs.existsSync(${JSON.stringify(forceFailure)})) {
            fs.writeFileSync(${JSON.stringify(observedFailure)}, 'failed');
            throw Object.assign(new Error('Controlled system query failure'), { code: 'EACCES' });
          }
        }
        const prototype = children.ChildProcess.prototype;
        const spawn = prototype.spawn;
        prototype.spawn = function(options) {
          checkLaunch(options.file);
          return spawn.call(this, options);
        };
        // Synchronous calls bypass ChildProcess.prototype.spawn. Shell commands
        // also need to be checked before Node replaces the executable with cmd.
        for (const api of ['spawnSync', 'execFileSync', 'execSync', 'exec']) {
          children[api] = new Proxy(children[api], {
            apply(target, receiver, args) {
              let file = args[0];
              if (api === 'execSync' || api === 'exec') {
                const command = /^\\s*(?:"([^"]+)"|(\\S+))/.exec(file);
                file = command?.[1] ?? command?.[2] ?? '';
              }
              checkLaunch(file);
              return Reflect.apply(target, receiver, args);
            },
          });
        }
        require('node:module').syncBuiltinESMExports();
      `);
    }
    try { await client.connect(transport, { timeout: 15_000 }); }
    catch (error) { throw new Error('Discovery stdio startup failed', { cause: error }); }
  }, 20_000);
  afterAll(async () => {
    await client.close();
    expect(diagnostics.includes(privateArg), 'Login argument reached stderr').toBe(false);
    expect(diagnostics.includes(basename(sibling)), 'Document argument reached stderr').toBe(false);
    expect(existsSync(attemptedLaunch)).toBe(false);
  }, 10_000);

  async function request(args: Record<string, unknown>) {
    const reply = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 20_000 });
    expect(JSON.stringify(reply).includes(privateArg), 'Login argument reached the MCP reply').toBe(false);
    expect(JSON.stringify(reply).includes(basename(sibling)), 'Document argument reached the MCP reply').toBe(false);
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

  it.runIf(windows)('observes attempted fixture launches through asynchronous and synchronous child APIs', async () => {
    // Even a broken guard cannot launch a real program at this missing path.
    const missing = join(directory, 'missing fixture', basename(installations[0]));
    const control = join(directory, 'guard-control');
    const check = spawnSync(process.execPath, ['--require', guard, '--input-type=module', '-e', `
      import { spawn, spawnSync, execFileSync, execSync, exec } from 'node:child_process';
      import { existsSync, renameSync } from 'node:fs';
      const path = process.env.ATG_MISSING_EXE;
      const log = process.env.ATG_GUARD_CONTROL;
      const command = '"' + path + '" --test';
      const attempts = {
        spawn: () => spawn(path), spawnSync: () => spawnSync(path), execFileSync: () => execFileSync(path),
        execSync: () => execSync(command), exec: () => exec(command),
      };
      for (const [api, attempt] of Object.entries(attempts)) {
        if (existsSync(log)) throw new Error('Unexpected existing guard marker');
        try { attempt(); } catch (error) {
          if (error.code !== 'ATG_GUARD_BLOCKED') throw error;
          renameSync(log, log + '.' + api);
          continue;
        }
        throw new Error('Launch was not blocked: ' + api);
      }
    `], {
      windowsHide: true, timeout: 5000, encoding: 'utf8',
      env: { ...process.env, ATG_MISSING_EXE: missing, ATG_GUARD_CONTROL: control },
    });
    expect(check.error).toBeUndefined();
    expect(check.status, check.stderr).toBe(0);
    // A process exiting successfully without running the controls must fail.
    for (const api of ['spawn', 'spawnSync', 'execFileSync', 'execSync', 'exec']) {
      expect(await readFile(control + '.' + api, 'utf8'), api).toBe('attempt');
    }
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
      await expectIdleInstallations(result.matches, paths);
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
    const paths = await Promise.all(presetPaths.map(path => realpath(path)));
    const fixtureMatches = result.matches.filter((match: { appPath: string }) => paths.includes(match.appPath));
    await expectIdleInstallations(fixtureMatches, paths);
    // Both editions are explicit catalog candidates. A matching label alone cannot
    // establish the identity of a real host installation outside the two fixtures.
    for (const { appPath } of result.matches) {
      if (paths.includes(appPath)) continue;
      expect(await realpath(appPath)).toBe(appPath);
      expect(basename(appPath)).toMatch(/^Code(?: - Insiders)?\.exe$/i);
      const metadata = spawnSync(join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
        '-NoProfile', '-NonInteractive', '-Command',
        '$info = [Diagnostics.FileVersionInfo]::GetVersionInfo($env:ATG_CODE_CANDIDATE); $info.CompanyName + "|" + $info.ProductName',
      ], { windowsHide: true, encoding: 'utf8', timeout: 5000, env: { ...process.env, ATG_CODE_CANDIDATE: appPath } });
      expect(metadata.error).toBeUndefined();
      expect(metadata.status).toBe(0);
      expect(metadata.stdout.trim()).toMatch(/^Microsoft Corporation\|(?:Microsoft )?Visual Studio Code(?: - Insiders)?$/i);
    }
  }, 25_000);

  it.runIf(windows)('checks each declared port against its own PID even for processes using the same executable', async () => {
    // A shared Node installation can gain or lose unrelated listeners between
    // queries. All of our PIDs instead share this one uniquely named binary.
    const path = await realpath(listenerExe);
    const reportedPorts = async (phase: 'baseline' | 'listeners' | 'closed'): Promise<number[]> => {
      const offset = diagnostics.length;
      const started = Date.now();
      let stage = 'query';
      try {
        const result = await discover('  ' + basename(path).toUpperCase() + '  ');
        stage = 'match';
        const matches = result.matches;
        expect(matches).toHaveLength(1);
        expect(matches[0].appPath.toLowerCase()).toBe(path.toLowerCase());
        expect(matches[0].running).toBe(true);
        stage = 'ready';
        return matches[0].ports;
      } finally {
        // Only emit fixed labels and counters. The child diagnostics and its
        // process arguments may contain user data and stay out of the report.
        if (debug || stage !== 'ready') {
          const detail = diagnostics.slice(offset);
          console.error('[app.discover]', {
            phase, stage, elapsedMs: Date.now() - started,
            diagnosticLines: detail.split(/\r?\n/).filter(Boolean).length,
            accessDenied: /access denied|unauthorized|EACCES|拒绝访问/i.test(detail),
            timeout: /timed?\s*out|超时/i.test(detail),
          });
        }
      }
    };
    await withListeners(async children => {
      const start = (mode: Ports) => runApp(children, mode);
      // One live instance with no declared debug port anchors the baseline.
      const plain = await start('none');
      const baseline = await reportedPorts('baseline');
      expect(baseline).toEqual([]);
      const wrong = await start(plain);
      const own = await start('own');
      const secondOwn = await start('own');
      const secondListener = children[children.length - 1];
      const otherFlag = '--remote-debugging-port=' + plain;
      const decoys = {
        renderer: await start(flag => ['--type=renderer', flag]),
        positional: await start(flag => ['--', flag]),
        title: await start(flag => ['--title=summary ' + flag + ' notes']),
        duplicate: await start(flag => [flag, flag]),
        conflictingFirst: await start(flag => [flag, otherFlag]),
        conflictingLast: await start(flag => [otherFlag, flag]),
      };
      const current = await reportedPorts('listeners');
      expect.soft(current).toHaveLength(2);
      expect(current).not.toContain(plain);
      expect(current).not.toContain(wrong);
      for (const [kind, port] of Object.entries(decoys)) {
        expect.soft(current.includes(port), 'Unexpected debugging port from ' + kind).toBe(false);
      }
      expect(baseline).not.toContain(own);
      expect(baseline).not.toContain(secondOwn);
      expect.soft(new Set(current)).toEqual(new Set([...baseline, own, secondOwn]));

      // Keep the PID and its command line alive after only its listener closes.
      const closed = once(secondListener.output, 'line', { signal: AbortSignal.timeout(5000) });
      secondListener.child.stdin.write('stop-listening\n');
      const [message] = await closed;
      expect(message).toBe('closed');
      expect(new Set(await reportedPorts('closed'))).toEqual(new Set([...baseline, own]));
    });
  }, 55_000);

  it.skipIf(windows)('reports that system lookup is unavailable on this platform', async () => {
    expect(expectReadFailure(await request({ name: appName }))).toMatch(/Windows|不支持|unsupported/i);
  });
});
