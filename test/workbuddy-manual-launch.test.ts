import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const assignedPort = 48371; // Simulated CDP port, never bound.

describe.runIf(process.platform === 'win32')('manual target CMD', () => {
  let repo: string;
  let caller: string;

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'Desktop launch test '));
    caller = mkdtempSync(join(tmpdir(), 'External CMD caller '));
    for (const entry of ['src', 'scripts', 'package.json', 'tsconfig.json']) {
      cpSync(join(root, entry), join(repo, entry), { recursive: true });
    }
    symlinkSync(realpathSync(join(root, 'node_modules')), join(repo, 'node_modules'), 'junction');
    // Run the real CMD, TypeScript launcher and installation discovery. Substitute only
    // the OS operations that would bind ports or start a real Electron application.
    appendFileSync(join(repo, 'src', 'mcp', 'target-process.ts'), `
import { existsSync as fixtureExists, realpathSync as fixtureRealPath, writeFileSync as saveFixturePid } from 'node:fs';
const spawnFixture = windowsTargetRuntime.spawn.bind(windowsTargetRuntime);
Object.assign(windowsTargetRuntime, {
  freePort: async () => ${assignedPort},
  createProfile: async () => process.env.ATG_TEST_DIR,
  spawn(exe, _appArgs, ...options) {
    if (fixtureRealPath(exe) !== fixtureRealPath(process.execPath)) throw Error('Unexpected test executable');
    // Keep the production process options and handle. Only the target program is substituted.
    const program = "process.chdir(require('node:os').tmpdir()); const fs = require('node:fs');" +
      "fs.writeFileSync(process.env.ATG_TEST_DIR + '/started-' + process.pid, 'ready'); const deadline = Date.now() + 12000;" +
      "setInterval(() => { if (!fs.existsSync(process.env.ATG_TEST_DIR) || Date.now() >= deadline) process.exit(0) }, 100)";
    const child = spawnFixture(exe, ['-e', program], ...options);
    saveFixturePid(process.env.ATG_TEST_DIR + '/child.pid', String(child.pid));
    return child;
  },
  ready: async child => {
    if (process.env.ATG_TEST_FAILURE === 'readiness') throw Error('single-instance process exited before CDP readiness');
    const marker = process.env.ATG_TEST_DIR + '/started-' + child.pid;
    const deadline = Date.now() + 4000;
    while (!fixtureExists(marker)) {
      if (child.exitCode !== null || Date.now() >= deadline) throw Error('Fixture did not become ready');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  },
  ownsPort: async () => process.env.ATG_TEST_FAILURE !== 'identity',
  terminate: async child => child.kill(),
});
`);
    writeFileSync(join(caller, 'run.cmd'), [
      '@echo off', 'call "%ATG_TEST_CMD%"', 'set "launchStatus=%ERRORLEVEL%"',
      'echo [caller continued] %CD%', 'exit /b %launchStatus%', '',
    ].join('\r\n'));
  });

  afterAll(() => {
    for (const dir of [repo, caller]) if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function run(target: 'workbuddy' | 'codebuddy', failure = '', executable = process.execPath) {
    const command = join(repo, 'scripts', `launch-${target}.cmd`);
    // Avoid launching a real application on machines that have the obsolete literal path.
    const legacyExe = readFileSync(command, 'utf8').match(/^set (?:WORKBUDDY|CODEBUDDY)_EXE="([A-Z]:\\[^"]+)"/im)?.[1];
    if (legacyExe && existsSync(legacyExe)) throw new Error(`Unsafe hardcoded ${target} executable in CMD`);
    rmSync(join(repo, 'child.pid'), { force: true });
    const unavailable = join(repo, 'unavailable.exe');
    const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'run.cmd'], {
      cwd: caller, input: '\n', encoding: 'utf8', windowsHide: true,
      windowsVerbatimArguments: true, timeout: 8000,
      env: {
        ...process.env, ATG_TEST_CMD: command, ATG_TEST_DIR: repo, ATG_TEST_FAILURE: failure,
        WORKBUDDY_EXE: unavailable, CODEBUDDY_EXE: unavailable, [`${target.toUpperCase()}_EXE`]: executable,
      },
    });
    if (result.error) throw result.error;
    expect(result.stdout).toContain(`[caller continued] ${caller}`);
    return { status: result.status, output: result.stdout + result.stderr };
  }

  it.each(['workbuddy', 'codebuddy'] as const)('%s returns a verified endpoint from another cwd and leaves the application running', target => {
    const result = run(target);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toMatch(new RegExp(`http://(?:localhost|127\\.0\\.0\\.1):${assignedPort}/json\\b`));
    const pid = Number(readFileSync(join(repo, 'child.pid'), 'utf8'));
    expect(() => process.kill(pid, 0)).not.toThrow();
  });

  it.each([
    ['missing', /WORKBUDDY_EXE 指定的可执行文件不存在/],
    ['readiness', /single-instance process exited before CDP readiness/],
    ['identity', /所有权|ownership/i],
  ] as const)('reports the underlying %s failure and exits unsuccessfully', (failure, reason) => {
    const result = run('workbuddy', failure, failure === 'missing' ? join(repo, 'missing file.exe') : process.execPath);
    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(reason);
    expect(result.output).not.toContain(`:${assignedPort}/json`);
  });
});
