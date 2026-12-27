import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoverWindowsApps } from '../src/mcp/windows-discovery';

const root = fileURLToPath(new URL('../', import.meta.url));
const app = 'Quill' + randomUUID().slice(0, 8);
const fixture = vi.hoisted(() => ({ directory: '', variables: {} as Record<string, string> }));

// Neither registration identifies a file. Only PATH can expose the installations.
vi.mock('../src/mcp/windows-registration', () => ({
  REGISTRATION_READER: String.raw`
function Read-Installations {
  @{ DisplayName=$env:ATG_APP; DisplayIcon=''; InstallLocation='' }
  @{ DisplayName=$env:ATG_APP; DisplayIcon=$null; InstallLocation=$null }
}
`,
}));

// Scope PATH and the provider counters to the real PowerShell child. A cheaper lookup
// can legitimately avoid the provider altogether, including on successful matches.
vi.mock('../src/mcp/target-process', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/mcp/target-process')>();
  const observe = String.raw`
$env:Path = $env:ATG_SEARCH_PATH
$rawItem = Get-Command -CommandType Cmdlet -Name Get-Item
$rawChildren = Get-Command -CommandType Cmdlet -Name Get-ChildItem
$rawPathTest = Get-Command -CommandType Cmdlet -Name Test-Path
function Trace-Probe($command, $paths) {
  [IO.File]::AppendAllText($env:ATG_LOG, $command + [Environment]::NewLine)
  foreach ($candidate in $paths) {
    if ($candidate -and $candidate.StartsWith($env:ATG_BASE, [StringComparison]::OrdinalIgnoreCase)) {
      [IO.File]::AppendAllText($env:ATG_LOG, "$command|$candidate" + [Environment]::NewLine)
    }
  }
}
function Get-Item {
  [CmdletBinding()]
  param([string[]]$Path, [string[]]$LiteralPath, [switch]$Force)
  Trace-Probe 'Get-Item' ($Path + $LiteralPath)
  & $rawItem @PSBoundParameters
}
function Get-ChildItem {
  [CmdletBinding()]
  param([string[]]$Path, [string[]]$LiteralPath, [string]$Filter, [switch]$File, [switch]$Force)
  Trace-Probe 'Get-ChildItem' ($Path + $LiteralPath)
  & $rawChildren @PSBoundParameters
}
function Test-Path {
  [CmdletBinding()]
  param([string[]]$Path, [string[]]$LiteralPath, [string]$PathType)
  Trace-Probe 'Test-Path' ($Path + $LiteralPath)
  & $rawPathTest @PSBoundParameters
}
# Cover module-qualified calls too. A single command can contain many paths.
foreach ($cmd in 'Get-Item','Get-ChildItem','Test-Path') {
  Set-Alias -Scope Local -Name ('Microsoft.PowerShell.Management\' + $cmd) -Value $cmd
}
$null = Get-Item -LiteralPath $env:ATG_BASE
$null = Get-ChildItem -LiteralPath $env:ATG_BASE
$null = Test-Path -LiteralPath $env:ATG_BASE
[IO.File]::AppendAllText($env:ATG_LOG, 'controls' + [Environment]::NewLine)
$batch = @($env:ATG_BASE, "$env:ATG_BASE\.")
$null = Microsoft.PowerShell.Management\Get-Item -LiteralPath $batch
$null = Microsoft.PowerShell.Management\Get-ChildItem -LiteralPath $batch
$null = Microsoft.PowerShell.Management\Test-Path -LiteralPath $batch
[IO.File]::AppendAllText($env:ATG_LOG, 'discovery' + [Environment]::NewLine)
`;
  return {
    ...actual,
    inspectWindows: (script: string, variables?: Record<string, string>) =>
      actual.inspectWindows(observe + script, { ...variables, ...fixture.variables }),
  };
});

async function search(folders: string[]) {
  const base = mkdtempSync(join(tmpdir(), 'atg-path-'));
  fixture.directory = base;
  const log = join(base, 'probes.txt');
  const binary = join(process.env.SystemRoot!, 'System32', 'where.exe');
  for (const folder of new Set(folders.map(name => name.toLowerCase()).filter(Boolean))) {
    mkdirSync(join(base, folder));
  }
  function install(folder: string) {
    const path = join(base, folder, app + '.exe');
    copyFileSync(binary, path);
    return { name: expect.any(String), appPath: realpathSync(path), running: false, ports: [] };
  }
  const installs = ['first', 'second'].map(install);
  const commands = ['get-item', 'get-childitem', 'test-path'];
  async function observe(entries: string[], expected = installs) {
    writeFileSync(log, '');
    fixture.variables = {
      ATG_APP: app, ATG_BASE: base, ATG_LOG: log,
      ATG_SEARCH_PATH: entries.map(name => name ? join(base, name) : '').join(';'),
    };
    const result = await discoverWindowsApps(root, app);
    expect(result.matches).toHaveLength(expected.length);
    expect(result).toEqual({ matches: expect.arrayContaining(expected), truncated: false });
    const probes = readFileSync(log, 'utf8').toLowerCase().split(/\r?\n/).filter(Boolean).map(line => {
      const [command, path] = line.split('|');
      // Keep every probe, including misses, but count equivalent Windows paths together.
      return path ? command + '|' + win32.resolve(path) : line;
    });
    const control = (count: number) => commands.flatMap(cmd => [cmd, ...Array(count).fill(cmd + '|' + base.toLowerCase())]);
    const controls = [...control(1), 'controls', ...control(2), 'discovery'];
    expect(probes.slice(0, controls.length)).toEqual(controls);
    return probes.slice(controls.length);
  }
  const baseline = await observe(['first', 'second']);
  // A cache keyed only by application name would make repeated probes cheap.
  // The third binary remains on disk when its directory leaves PATH.
  mkdirSync(join(base, 'tail'));
  const tail = install('tail');
  await observe([...folders, 'tail'], [...installs, tail]);
  // Compare provider calls against the same two hits, then check every path in each call.
  const probes = await observe(folders);
  for (const cmd of commands) {
    const count = (events: string[]) => events.filter(event => event === cmd).length;
    expect(count(probes), cmd).toBeLessThanOrEqual(count(baseline));
  }
  return probes.filter(event => event.includes('|'));
}

describe.runIf(process.platform === 'win32')('UC-01 Windows discovery cost on PATH', () => {
  afterEach(() => {
    if (fixture.directory) rmSync(fixture.directory, { recursive: true, force: true });
    fixture.directory = '';
    fixture.variables = {};
  });

  it('checks each distinct candidate at most once per provider operation across repeated and mixed-case entries', async () => {
    const folders = Array.from({ length: 16 }, () => ['first', '', 'FIRST', 'second', 'Second', '']).flat();
    const probes = await search(folders);
    expect(probes).toEqual([...new Set(probes)]);
  }, 20_000);

  it('finds the last installation without per-miss provider calls in empty directories', async () => {
    const misses = Array.from({ length: 64 }, (_, i) => 'empty-' + i);
    const probes = await search(['first', ...misses, 'second']);
    const empty = misses.map(folder => join(fixture.directory, folder).toLowerCase());
    expect(probes.filter(probe => {
      const path = probe.split('|')[1]!;
      return empty.includes(path) || empty.includes(dirname(path));
    })).toEqual([]);
  }, 20_000);
});
