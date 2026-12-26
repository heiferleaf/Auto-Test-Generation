import { execFileSync, spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { readDesktop } from './fixtures/read-desktop';

const live = process.platform === 'win32' && process.env.ATG_DESKTOP_LIVE === '1';
const npm = process.env.npm_execpath ?? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const desktopName = 'ATG-Tests-0123456789abcdef0123456789abcdef';
const privateDesktop = { pid: process.pid, node: desktopName, child: desktopName, input: 'default' };
it.each([
  { node: desktopName, child: desktopName },
  { node: desktopName.toLowerCase(), child: desktopName.toLowerCase() },
  { node: desktopName, child: desktopName.toLowerCase() },
])('permits visible tests on the isolated runner desktop (%j)', names => {
  const state = { ...privateDesktop, ...names };
  vi.mocked(execFileSync).mockReturnValueOnce(JSON.stringify(state));
  expect(readDesktop({ requireIsolation: true })).toEqual(state);
});

it.each([
  { node: 'default', child: 'default' },
  { node: 'default' },
  { child: 'default' },
  // Locking Windows temporarily changes the input desktop. Default still belongs to the user.
  { node: 'Default', child: 'Default', input: 'Winlogon' },
  { node: 'dEfAuLt', child: 'dEfAuLt', input: 'WINLOGON' },
  { input: desktopName },
  { input: desktopName.toUpperCase() },
  ...[desktopName.slice(0, -1), desktopName + '0', desktopName.slice(0, -1) + 'z',
    desktopName.replace('Tests', 'Other')].map(node => ({ node, child: node })),
  { input: '' },
  { pid: -1 },
])('refuses visible tests without verified desktop isolation (%j)', state => {
  vi.mocked(execFileSync).mockReturnValueOnce(JSON.stringify({ ...privateDesktop, ...state }));
  expect(() => readDesktop({ requireIsolation: true })).toThrow(/npm run test:desktop/);
});

it('refuses visible tests if the input desktop cannot be observed', () => {
  vi.mocked(execFileSync).mockImplementationOnce(() => { throw new Error('Desktop probe unavailable'); });
  expect(() => readDesktop({ requireIsolation: true })).toThrow(/npm run test:desktop/);
});

function desktopProbe(source: string, configSetup = '') {
  const dir = mkdtempSync(join(tmpdir(), 'atg private desktop ')).replaceAll('\\', '/');
  const config = dir + '/vitest.config.mjs', file = dir + '/probe.test.mjs', marker = dir + '/started';
  let mayHaveChildren = false;
  onTestFinished(() => {
    if (!mayHaveChildren) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  // Give the probe its own root, worker and port settings, independent of the outer Vitest run.
  writeFileSync(config, `
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(marker)}, 'loaded');
    ${configSetup}
    export default {
      root: ${JSON.stringify(dir)}, server: { host: '127.0.0.1', hmr: false },
      test: {
        globals: true, include: ['probe.test.mjs'], cache: false, minWorkers: 1, maxWorkers: 1,
        pool: 'threads', poolOptions: { threads: { singleThread: true } }
      }
    };
  `);
  writeFileSync(file, source);
  function run(entry: string[], env: NodeJS.ProcessEnv, timeout: number, name?: string, fileOutput = false) {
    // A surviving descendant can keep inherited pipes open after the runner has exited.
    const log = join(dir, 'runner.log');
    const fd = fileOutput ? openSync(log, 'wx') : undefined;
    mayHaveChildren = true;
    let result: SpawnSyncReturns<string>;
    try {
      result = spawnSync(process.execPath, [...entry, '--config', config, file, ...(name ? ['-t', name] : [])], {
        encoding: 'utf8', windowsHide: true, timeout, env: { ...env, ATG_DESKTOP_LIVE: '0' },
        stdio: fd === undefined ? undefined : ['ignore', fd, fd],
      });
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    // A timed-out launcher can leave descendants still using this directory.
    if (result.error || result.status === null) {
      throw new Error(`Desktop probe did not exit normally. Preserved ${dir} for its children.`, { cause: result.error });
    }
    mayHaveChildren = false;
    return { status: result.status, output: fileOutput ? readFileSync(log, 'utf8') : result.stdout + result.stderr };
  }
  return { dir, marker, run };
}

it.runIf(live)('fails without running Vitest on the caller desktop when isolation cannot start', () => {
  const probe = desktopProbe("it('harmless probe', () => {});");
  // Only this child sees a system directory without the Windows isolation helper.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(systemroot|path)$/i.test(key)));
  const isolatedEnv = { ...env, SystemRoot: probe.dir, PATH: dirname(process.execPath) };
  // Prove a direct retry could load the probe even with the altered environment.
  const control = probe.run(['node_modules/vitest/vitest.mjs', 'run'], isolatedEnv, 30_000);
  expect(control.status, control.output).toBe(0);
  expect(existsSync(probe.marker)).toBe(true);
  rmSync(probe.marker);
  const isolated = probe.run(['scripts/test-desktop.mjs'], isolatedEnv, 30_000);
  expect(isolated.status, isolated.output).toBeGreaterThan(0);
  expect(isolated.output).toMatch(/PowerShell|隔离|desktop creation/i);
  expect(existsSync(probe.marker), isolated.output).toBe(false);
}, 70_000);

it.runIf(live).each([
  { entry: ['scripts/test-desktop.mjs'], name: 'desktop passing case', status: 0 },
  { entry: [npm, 'run', 'test:desktop', '--'], name: 'desktop failing case', status: 1 },
])('isolates Vitest and its child and forwards $name', ({ entry, name, status }) => {
  const caller = readDesktop();
  const token = randomUUID();
  const probe = desktopProbe(`
      import { readDesktop } from './read-desktop.ts';
      const token = process.env.ATG_PROBE_TOKEN;
      function observe(name) {
        console.log(token + ':' + name + ':' + JSON.stringify(readDesktop({ requireIsolation: true })));
        console.error(token + ':stderr');
      }
      it('desktop passing case', () => observe('pass'), 25000);
      it('desktop failing case', () => {
        observe('fail');
        throw new Error(token + ':intentional failure');
      }, 25000);
    `);
  copyFileSync('test/fixtures/read-desktop.ts', join(probe.dir, 'read-desktop.ts'));
  const result = probe.run(entry, { ...process.env, ATG_PROBE_TOKEN: token }, 60_000, name);
  const { output } = result;
  expect(result.status, output).toBe(status);
  expect(output).toContain(token + ':stderr');
  if (status) expect(output).toContain(token + ':intentional failure');
  const records = [...output.matchAll(new RegExp(token + ':(pass|fail):({[^}]+})', 'g'))];
  expect(records.map(record => record[1]), output).toEqual([status ? 'fail' : 'pass']);
  const inner: ReturnType<typeof readDesktop> = JSON.parse(records[0][2]);
  expect(inner.pid).toBeGreaterThan(0);
  expect(inner.pid).not.toBe(caller.pid);
  expect(inner.node).toMatch(/\S/);
  expect(inner.node).not.toBe(caller.node);
  expect(inner.node).not.toBe(caller.input);
  expect(inner.child).toBe(inner.node);
  expect(inner.input).toBe(caller.input);
  expect(readDesktop()).toEqual(caller);
}, 110_000);

it.runIf(live).each([
  { mode: 'ready', status: 0 },
  { mode: 'starting', status: 37 },
  { mode: 'timeout', status: 37 },
])('reaps an orphaned desktop test descendant ($mode) and preserves exit code $status', async ({ mode, status }) => {
  // This process must outlive both the intermediate parent and the test. Removing the
  // private lease also stops it on an assertion failure, without signalling a reused PID.
  const linger = `
    const { existsSync, writeFileSync } = require('node:fs');
    setTimeout(() => process.exit(2), 90_000);
    setInterval(() => {
      if (!existsSync(process.env.ATG_PROBE_LEASE)) process.exit(0);
    }, 100);
    // Keep startup unfinished beyond the launcher's entire 60 s budget in one case.
    setTimeout(() => {
      writeFileSync(process.env.ATG_PROBE_LEASE + '.ready', String(process.pid));
      if (process.connected) process.send(process.pid);
    }, ${mode === 'starting' ? 80_000 : 0});
  `;
  const launch = `
    const waitForReady = ${mode !== 'starting'};
    // A non-detached Windows child can be reaped by Node when this helper exits.
    // Detach from the helper so the desktop runner owns the remaining cleanup.
    const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(linger)}], {
      detached: true, windowsHide: true,
      stdio: waitForReady ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'ignore',
    });
    function report(pid) {
      if (!pid || pid !== child.pid) throw new Error('Unexpected descendant PID');
      console.log(pid);
      if (child.connected) child.disconnect();
      child.unref();
    }
    // The failing test must not wait for the new Node process to run any JS.
    if (waitForReady) child.once('message', report);
    else report(child.pid);
  `;
  const token = randomUUID();
  const probe = desktopProbe(`
    import { execFileSync } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    beforeAll(() => {
      const pid = Number(execFileSync(process.execPath, ['-e', ${JSON.stringify(launch)}], {
        encoding: 'utf8', windowsHide: true, timeout: 15_000,
      }));
      expect(pid).toBeGreaterThan(0);
      expect(process.kill(pid, 0)).toBe(true);
      writeFileSync(process.env.ATG_PROBE_LEASE, String(pid));
    }, 20_000);
    it('leaves a running descendant ' + process.env.ATG_PROBE_TOKEN, () => {
      if (${mode === 'timeout'}) return new Promise(() => {});
      if (${mode === 'starting'}) throw new Error(process.env.ATG_PROBE_TOKEN + ':intentional failure');
    }, 300);
  `, `
    // Give an actual failing run a distinct code to detect normalization to 1.
    process.once('exit', code => { if (code === 1) process.exitCode = 37; });
  `);
  const lease = join(probe.dir, 'descendant');
  writeFileSync(lease, '');
  // A separate Node process belongs to this outer test, outside the desktop runner.
  // Require a fresh response on both sides of the run, even if Windows reuses a PID.
  const peer = spawn(process.execPath, ['-e', `
    setTimeout(() => process.exit(2), 90_000);
    process.on('disconnect', () => process.exit(0));
    process.on('message', nonce => process.send(nonce));
  `], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  async function checkPeer() {
    const nonce = randomUUID();
    const reply = once(peer, 'message', { signal: AbortSignal.timeout(5_000) });
    peer.send(nonce);
    expect((await reply)[0]).toBe(nonce);
  }
  try {
    await checkPeer();
    const env = { ...process.env, ATG_PROBE_LEASE: lease, ATG_PROBE_TOKEN: token };
    const result = probe.run(['scripts/test-desktop.mjs'], env, 60_000, undefined, true);
    await checkPeer();
    expect(result.status, result.output).toBe(status);
    if (mode === 'starting') expect(result.output).toContain(token + ':intentional failure');
    if (mode === 'timeout') {
      expect(result.output).toContain(token);
      expect(result.output).toMatch(/Test timed out in 300\s*ms/i);
    }
    const pid = Number(readFileSync(lease, 'utf8'));
    expect(pid, result.output).toBeGreaterThan(0);
    expect(existsSync(lease + '.ready')).toBe(mode !== 'starting');
    // Signal zero only queries liveness. Allow Windows to finish asynchronous teardown.
    await vi.waitFor(() => {
      expect(() => process.kill(pid, 0), `Desktop test descendant ${pid} survived`)
        .toThrow(expect.objectContaining({ code: 'ESRCH' }));
    }, { interval: 100, timeout: 3_000 });
  } finally {
    if (peer.connected) peer.disconnect();
    rmSync(lease, { force: true });
    if (peer.exitCode === null && peer.signalCode === null) {
      await once(peer, 'exit', { signal: AbortSignal.timeout(5_000) });
    }
  }
}, 85_000);
