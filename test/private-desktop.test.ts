import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

function desktopProbe(source: string) {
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
    export default {
      root: ${JSON.stringify(dir)}, server: { host: '127.0.0.1', hmr: false },
      test: {
        globals: true, include: ['probe.test.mjs'], cache: false, minWorkers: 1, maxWorkers: 1,
        pool: 'threads', poolOptions: { threads: { singleThread: true } }
      }
    };
  `);
  writeFileSync(file, source);
  function run(entry: string[], env: NodeJS.ProcessEnv, timeout: number, name?: string) {
    mayHaveChildren = true;
    const result = spawnSync(process.execPath, [...entry, '--config', config, file, ...(name ? ['-t', name] : [])], {
      encoding: 'utf8', windowsHide: true, timeout, env: { ...env, ATG_DESKTOP_LIVE: '0' },
    });
    // A timed-out launcher can leave descendants still using this directory.
    if (result.error || result.status === null) {
      throw new Error(`Desktop probe did not exit normally. Preserved ${dir} for its children.`, { cause: result.error });
    }
    mayHaveChildren = false;
    return { status: result.status, output: result.stdout + result.stderr };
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
