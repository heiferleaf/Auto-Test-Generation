import { copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverWindowsApps } from '../src/mcp/windows-discovery';
import { temporaryReports } from './helpers/temporary-reports';

const machine = vi.hoisted(() => ({ calls: 0, links: new Map<string, string>() }));

// Simulate only the final resolution of an executable link. The entry and
// destination are real files, so enumeration and candidate checks still run.
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  function resolve(path: string) {
    const actual = fs.realpathSync(path);
    return machine.links.get(actual.toLowerCase()) ?? actual;
  }
  return { ...fs, realpathSync: Object.assign(resolve, { native: resolve }) };
});

// Count both child calls and actual provider reads. One child could still loop
// over the same registry and process list once for each matching preset.
vi.mock('../src/mcp/windows-registration', () => ({
  REGISTRATION_READER: `
function Read-Installations {
  [IO.File]::AppendAllText($env:ATG_TRACE, "installations|$PID" + [Environment]::NewLine)
  ConvertFrom-Json -InputObject $env:ATG_REGISTRATIONS
}
`,
}));

vi.mock('../src/mcp/target-process', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/mcp/target-process')>();
  const providers = `
$env:Path = $env:SystemRoot + '\\System32'
function Get-CimInstance {
  [CmdletBinding()]
  param([string]$ClassName, [string]$Query, [string]$Filter, [string[]]$Property)
  if ($ClassName -ne 'Win32_Process' -and $Query -notmatch 'Win32_Process') { throw 'Unexpected class' }
  [IO.File]::AppendAllText($env:ATG_TRACE, "processes|$PID" + [Environment]::NewLine)
  ConvertFrom-Json -InputObject $env:ATG_PROCESSES
}
`;
  return {
    ...actual,
    inspectWindows: (script: string, variables?: Record<string, string>) => {
      machine.calls++;
      return actual.inspectWindows(providers + script, variables);
    },
  };
});

vi.mock('../src/cdp/launch-process', async importOriginal => ({
  ...await importOriginal<typeof import('../src/cdp/launch-process')>(),
  tcpListeners: async () => '  TCP    127.0.0.1:17890     0.0.0.0:0       LISTENING       4567',
}));

const root = temporaryReports();
const trace = join(root, 'inventory.log');
const shared = 'Twin Leaf';
const plain = 'UnlistedLeaf';
const files = {
  first: join(root, 'A', 'QuillLeaf.exe'),
  second: join(root, 'B', 'SlateLeaf.exe'),
  other: join(root, 'C', plain + '.exe'),
  fresh: join(root, 'D', plain + '.exe'),
  excluded: join(root, 'Studio', 'QuillLeaf.exe'),
  wrong: join(root, 'Wrong icon', 'QuillLeaf.exe'),
  replacement: join(root, 'Replacement', 'QuillLeaf.exe'),
  link: join(root, 'Registered link', 'QuillLeaf.exe'),
  destination: join(root, 'Linked program', 'QuillNext.exe'),
};

function preset(name: string, product: string, port: number, additionalPaths: string[] = []) {
  const discovery = {
    paths: ['Leaf/' + product + '.exe', ...additionalPaths],
    displayNames: [product, shared, shared, 'TwinLeaf'],
    excludeDisplayNames: [product + ' Studio'],
  };
  const win32 = { exe: 'auto-detect', launchScript: 'scripts/launch-target.mjs', discovery };
  return { name, label: product, port, platforms: { win32 } };
}

function record(path: string, displayName = basename(path, '.exe'), icon = path) {
  return { DisplayName: displayName, DisplayIcon: icon, InstallLocation: dirname(path) };
}

function expected(path: string, running = false, ports: number[] = []) {
  return { name: expect.stringMatching(/\S/), appPath: realpathSync(path), running, ports };
}

function instance(path: string, pid: number, declaredPort?: number) {
  const flag = declaredPort ? ' --remote-debugging-port=' + declaredPort : '';
  return {
    Name: basename(path), ExecutablePath: path, ProcessId: pid,
    CommandLine: '"' + path + '"' + flag + ' --login=private-inventory-token',
  };
}

async function check(name: string, records: ReturnType<typeof record>[],
  processes: ReturnType<typeof instance>[], matches: ReturnType<typeof expected>[]) {
  machine.calls = 0;
  writeFileSync(trace, '');
  // A catalog lookup can read registrations in a different child from the
  // main query. Both must see the same isolated inventory and activity log.
  vi.stubEnv('ATG_TRACE', trace);
  vi.stubEnv('ATG_REGISTRATIONS', JSON.stringify(records));
  vi.stubEnv('ATG_PROCESSES', JSON.stringify(processes));
  const result = await discoverWindowsApps(root, name);
  expect.soft(result.matches).toHaveLength(matches.length);
  expect.soft(result).toEqual({ matches: expect.arrayContaining(matches), truncated: false });
  expect.soft(JSON.stringify(result)).not.toContain('private-inventory-token');
  expect.soft(machine.calls, 'system inventory calls').toBe(1);
  const reads = readFileSync(trace, 'utf8').split(/\r?\n/).filter(Boolean).map(line => line.split('|'));
  expect.soft(reads.map(([provider]) => provider).sort(), 'provider reads').toEqual(['installations', 'processes']);
  expect.soft(new Set(reads.map(([, pid]) => pid)).size, 'inventory children').toBe(1);
}

describe.runIf(process.platform === 'win32')('UC-01 one Windows inventory per discovery', () => {
  beforeAll(() => {
    const targets = [
      preset('inkwriter', 'QuillLeaf', 9341, ['Next/QuillNext.exe']),
      preset('slatewriter', 'SlateLeaf', 9342),
    ];
    mkdirSync(join(root, 'scripts'));
    writeFileSync(join(root, 'scripts', 'targets.json'), JSON.stringify({ targets }));
    for (const path of Object.values(files)) {
      mkdirSync(dirname(path));
      copyFileSync(join(process.env.SystemRoot!, 'System32', 'where.exe'), path);
    }
  });

  beforeEach(() => {
    for (const key of ['LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)']) vi.stubEnv(key, root);
  });
  afterEach(() => {
    machine.links.clear();
    vi.unstubAllEnvs();
  });

  it('keeps only the preset installation despite an excluded edition and a misleading icon', async () => {
    await check('inkwriter', [
      record(files.excluded, 'QuillLeaf Studio'), record(files.first, 'QuillLeaf', files.wrong), record(files.second),
    ], [], [expected(files.first)]);
    // The old executable is still readable, but only its replacement is registered.
    await check('inkwriter', [record(files.replacement)], [], [expected(files.replacement)]);
  }, 20_000);

  it('merges overlapping aliases from both presets without duplicating or losing installations', async () => {
    await check(shared, [
      record(files.second), record(files.first), record(files.excluded, 'QuillLeaf Studio'),
      record(files.first), record(files.other),
    ], [], [expected(files.first), expected(files.second)]);
  }, 20_000);

  it('keeps a linked installation and its running destination when both names belong to one preset', async () => {
    machine.links.set(realpathSync(files.link).toLowerCase(), realpathSync(files.destination));
    const records = [record(files.first), record(files.link)];
    await check(shared, records, [], [expected(files.first), expected(files.destination)]);
    await check(shared, records, [instance(files.destination, 4567, 17890)],
      [expected(files.first), expected(files.destination, true, [17890])]);
  }, 20_000);

  it('never combines two presets to approve a link even when the query matches both', async () => {
    machine.links.set(realpathSync(files.link).toLowerCase(), realpathSync(files.second));
    // SlateLeaf.exe is not independently registered. It is allowed only by
    // the other preset, which does not accept the QuillLeaf.exe entry.
    await check(shared, [record(files.first), record(files.link)], [], [expected(files.first)]);
  }, 20_000);

  it('refreshes an unlisted name when only the installed applications change', async () => {
    await check(plain, [record(files.other)], [], [expected(files.other)]);
    await check(plain, [record(files.other), record(files.fresh)], [], [expected(files.other), expected(files.fresh)]);
    await check(plain, [record(files.first)], [], []);
  }, 30_000);

  it('refreshes process state without a registration change and rejects another PID’s listener', async () => {
    const records = [record(files.other), record(files.fresh)];
    const idle = [expected(files.other), expected(files.fresh)];
    await check(plain, records, [], idle);
    // The only listener belongs to the second installation. Other PIDs claim
    // that same port, declare a closed port, or declare no port at all.
    await check(plain, records, [
      instance(files.other, 1234, 17890), instance(files.other, 2345, 17891),
      instance(files.other, 3456), instance(files.fresh, 4567, 17890),
    ], [expected(files.other, true), expected(files.fresh, true, [17890])]);
    await check(plain, records, [], idle);
  }, 30_000);
});
