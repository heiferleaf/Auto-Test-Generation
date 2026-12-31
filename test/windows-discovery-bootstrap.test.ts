import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { dirname, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { discoverWindowsApps } from '../src/mcp/windows-discovery';
import { temporaryReports } from './helpers/temporary-reports';

const root = fileURLToPath(new URL('../', import.meta.url));
const token = randomUUID().slice(0, 8);
const product = 'LeafDesk' + token;
const publisher = 'Studio ' + token;
const description = 'Ledger ' + token;
const identity = { product, publisher, description };
const runtimeName = 'Canvas' + token;
const runtime = runtimeName + '.exe';
const relatedNames = [
  product + 'Helper64', product + 'CrashpadHandler', product + 'Updater32',
  'Helper' + product, product + 'UpdateService', runtimeName + 'ServiceX64',
];

// The query uses real file metadata, paths, PIDs, command lines and listeners.
// Window cases override two properties of one owned PID. One junction case
// supplies the linked spelling of the same real executables for owned PIDs.
vi.mock('../src/mcp/target-process', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/mcp/target-process')>();
  const mainWindow = String.raw`
function Get-Process {
  [CmdletBinding(DefaultParameterSetName='Name')]
  param([Parameter(Position=0, ParameterSetName='Name')][string[]]$Name,
        [Parameter(ParameterSetName='Id')][int[]]$Id)
  foreach ($row in Microsoft.PowerShell.Management\Get-Process @PSBoundParameters) {
    if ($row.Id -eq [int]$env:ATG_VISIBLE_PID) {
      $row | Add-Member -Force -NotePropertyName MainWindowHandle -NotePropertyValue ([IntPtr]991)
      $row | Add-Member -Force -NotePropertyName MainWindowTitle -NotePropertyValue 'Open ledger'
    }
    $row
  }
}
$control = Get-Process -Id $env:ATG_VISIBLE_PID
if ($control.MainWindowHandle -ne [IntPtr]991 -or $control.MainWindowTitle -ne 'Open ledger') {
  throw 'The window fixture was not installed'
}
`;
  const linkedPaths = String.raw`
function Get-CimInstance {
  [CmdletBinding()]
  param([string]$ClassName, [string]$Query, [string]$Filter, [string[]]$Property)
  $paths = ConvertFrom-Json -InputObject $env:ATG_LINKED_PATHS
  foreach ($row in CimCmdlets\Get-CimInstance @PSBoundParameters) {
    $key = [string]$row.ProcessId
    if ($key -and $paths.$key) {
      $row | Add-Member -Force -NotePropertyName ExecutablePath -NotePropertyValue $paths.$key
      [IO.File]::AppendAllText($env:ATG_LINKED_TRACE, $row.ExecutablePath + [Environment]::NewLine)
    }
    $row
  }
}
`;
  return {
    ...actual,
    inspectWindows: async (script: string, variables?: Record<string, string>) => {
      const fixture = scope();
      const prefix = (fixture.variables.ATG_VISIBLE_PID ? mainWindow : '') +
        (fixture.variables.ATG_LINKED_PATHS ? linkedPaths : '');
      const at = Date.now();
      try {
        return await actual.inspectWindows(prefix + script, { ...variables, ...fixture.variables });
      } catch (error) {
        // Keep the original failure. Do not print command text or environment.
        const os = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
        console.error('Windows inspection failed', {
          elapsedMs: Date.now() - at, code: os?.code, killed: os?.killed, signal: os?.signal,
        });
        throw error;
      }
    },
  };
});
vi.mock('../src/mcp/windows-registration', () => ({
  REGISTRATION_READER: `
function Read-Installations {
  $entries = @($env:ATG_ENTRY, $env:ATG_OTHER)
  for ($i = 0; $i -lt $entries.Count; $i++) {
    $entry = $entries[$i]
    if (!$entry) { continue }
    $name = $env:ATG_PRODUCT
    if ($i -eq 1 -and $env:ATG_OTHER_PRODUCT) { $name = $env:ATG_OTHER_PRODUCT }
    @{ DisplayName=$name; DisplayIcon=$entry; InstallLocation=[IO.Path]::GetDirectoryName($entry) }
  }
}
`,
}));

const fixtureRoot = temporaryReports();
const first = join(fixtureRoot, 'A Desk', product + '.exe');
const second = join(fixtureRoot, 'B Desk', product + '.exe');
const executable = join(dirname(first), 'releases', '1.2.3', runtime);
type Listener = { child: ChildProcessWithoutNullStreams; label: string; closed: boolean; error?: Error };
type Fixture = {
  directory: string; variables: Record<string, string>; children: Listener[];
  outputs: Set<string>; closed: boolean; stopping?: Promise<void>;
};
const contexts = new AsyncLocalStorage<Fixture>();
const sharedRelease = newFixture(fixtureRoot);
const pending = new Set<Listener>();
let active: Fixture | undefined;
let launch = 0;

function newFixture(directory: string): Fixture {
  return {
    directory, children: [], outputs: new Set(), closed: false,
    variables: { ATG_PRODUCT: product, ATG_ENTRY: first, ATG_OTHER: second },
  };
}

// A timed-out body can resume after the runner has started another case.
// Its async continuations (including the inspection mock) keep the old owner.
function withFixture<Args extends unknown[]>(run: (...args: Args) => Promise<void>) {
  return (...args: Args) => {
    if (active) throw new Error('Overlapping Windows discovery fixtures');
    active = newFixture(mkdtempSync(join(fixtureRoot, 'case-')));
    return contexts.run(active, run, ...args);
  };
}

function scope() {
  const fixture = contexts.getStore();
  if (!fixture || fixture.closed) throw new Error('Windows discovery fixture has ended');
  return fixture;
}

// Windows reported SideBySide event 59 even for freshly compiled listeners.
// Keep the compiler's normal asInvoker privileges and verify the manifest
// embedded in each executable before making it available for a test.
function compile(path: string, metadata = identity, parked?: string) {
  const fixture = scope();
  const source = join(fixture.directory, 'listener.cs');
  const label = 'compile ' + relative(fixtureRoot, path);
  let complete = false;
  mkdirSync(dirname(path), { recursive: true });
  expect(lstatSync(path, { throwIfNoEntry: false }), label + ' found a stale target').toBeUndefined();
  // Register each per-case destination before invoking csc, including partial
  // outputs on failure. The metadata correction reuses its paths after drain.
  if (fixture !== sharedRelease && !fixture.outputs.has(path)) {
    fixture.outputs.add(path);
    onTestFinished(() => {
      const output = lstatSync(path, { throwIfNoEntry: false });
      if (!output) return;
      expect(output.isFile(), label).toBe(true);
      if (parked && complete) {
        expect(lstatSync(parked, { throwIfNoEntry: false }), parked).toBeUndefined();
        renameSync(path, parked);
      } else unlinkSync(path);
    });
  }
  if (parked && lstatSync(parked, { throwIfNoEntry: false })?.isFile()) {
    renameSync(parked, path);
    complete = true;
    return;
  }
  writeFileSync(source, `
using System;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
[assembly: AssemblyTitle("${metadata.description}")]
[assembly: AssemblyProduct("${metadata.product}")]
[assembly: AssemblyCompany("${metadata.publisher}")]
[assembly: AssemblyVersion("1.2.3.4")]
class Listener {
  static string Identity(string path) {
    var info = FileVersionInfo.GetVersionInfo(path);
    return String.Join("|", info.ProductName.Trim(), info.CompanyName.Trim(), info.FileDescription.Trim());
  }
  static void Main() {
    Console.OutputEncoding = new System.Text.UTF8Encoding(false);
    var server = new TcpListener(IPAddress.Loopback, int.Parse(Environment.GetEnvironmentVariable("ATG_BIND")));
    server.Start();
    try {
      var location = Assembly.GetExecutingAssembly().Location;
      Console.WriteLine("{0}|{1}|{2}|{3}|{4}", location, Process.GetCurrentProcess().Id, ((IPEndPoint)server.LocalEndpoint).Port,
        Identity(Environment.GetEnvironmentVariable("ATG_ENTRY")), Identity(location));
      using (var deadline = new System.Threading.Timer(_ => Environment.Exit(1), null, 90000, -1)) {
        Console.ReadLine();
      }
    } finally { server.Stop(); }
  }
}`);
  const manifest = join(fixture.directory, 'listener.manifest');
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity name="Discovery.Listener.${randomUUID()}" version="1.0.0.0" type="win32"/>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v2">
    <security><requestedPrivileges xmlns="urn:schemas-microsoft-com:asm.v3">
      <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
    </requestedPrivileges></security>
  </trustInfo>
</assembly>`;
  writeFileSync(manifest, xml, 'utf8');
  const compiler = join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');
  const result = spawnSync(compiler, ['/nologo', '/target:exe', '/win32manifest:' + manifest, '/out:' + path, source], {
    windowsHide: true, encoding: 'utf8', timeout: 15000,
  });
  expect(result.error, label).toBeUndefined();
  expect(result.status, label + ': ' + result.stdout + result.stderr).toBe(0);
  expect(lstatSync(path, { throwIfNoEntry: false })?.isFile(), label).toBe(true);
  expect(readFileSync(path).includes(xml), label + ' embedded manifest').toBe(true);
  complete = true;
}

// The same six auxiliaries recur at different paths, never concurrently.
// Move each binary with its original manifest back out of the installation
// after its listener closes. Every independent registration remains a new file.
function auxiliary(directory: string, name: string) {
  const path = join(directory, name + '.exe');
  const parked = join(fixtureRoot, 'unused', name + '.exe');
  mkdirSync(dirname(parked), { recursive: true });
  compile(path, identity, parked);
  return path;
}

type StartOptions = {
  extra?: string[]; declared?: number | null; metadata?: typeof identity; entryMetadata?: typeof identity;
};

async function start(path: string, options: StartOptions = {}) {
  const fixture = scope();
  const started = Date.now();
  const label = 'listener #' + ++launch + ' ' + relative(fixtureRoot, path);
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  scope();
  const flags = options.declared === null ? [] : ['--remote-debugging-port=' + (options.declared ?? port)];
  let stage = 'spawn';
  try {
    const child = spawn(path, [...flags, ...(options.extra ?? [])], {
      windowsHide: true, env: { ...process.env, ATG_BIND: String(port), ATG_ENTRY: fixture.variables.ATG_ENTRY },
    });
    if (!child.pid) {
      // A failed spawn may have no stdio handles. Preserve the OS error.
      const [error] = await once(child, 'error');
      throw error;
    }
    const item: Listener = { child, label, closed: false };
    fixture.children.push(item);
    pending.add(item);
    const lines = createInterface({ input: child.stdout });
    child.stderr.resume();
    child.once('spawn', () => { stage = 'ready'; });
    child.once('close', () => { item.closed = true; pending.delete(item); });
    try {
      const line = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no readiness response')), 8000);
        const failed = (error: Error) => {
          clearTimeout(timer);
          item.error = error;
          reject(error);
        };
        child.on('error', failed);
        child.stdin.on('error', failed);
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          reject(new Error('exited before ready: ' + (code ?? signal)));
        });
        lines.once('line', value => { clearTimeout(timer); resolve(value); });
      });
      scope();
      stage = 'identity';
      const [location] = line.split('|');
      expect(realpathSync(location)).toBe(realpathSync(path));
      expect(child.pid).toBeGreaterThan(0);
      expect(line).toBe([
        location, child.pid, port, ...Object.values(options.entryMetadata ?? identity), ...Object.values(options.metadata ?? identity),
      ].join('|'));
    } finally {
      lines.close();
    }
  } catch (cause) {
    throw new Error(label + ' ' + stage + ' port=' + port + ' after ' + (Date.now() - started) + 'ms: ' +
      ((cause as NodeJS.ErrnoException).code ?? String(cause)), { cause });
  }
  return port;
}

async function startGroup(...members: (string | (StartOptions & { path: string }))[]) {
  const ports: number[] = [];
  for (let index = 0; index < members.length; index += 3) {
    // Do not start another batch or enter cleanup with launches in flight.
    const group = members.slice(index, index + 3);
    const results = await Promise.allSettled(group.map(member =>
      typeof member === 'string' ? start(member) : start(member.path, member)));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      ports.push(result.value);
    }
  }
  expect(new Set(ports).size).toBe(members.length);
  return ports;
}

async function discover(name = product, catalogRoot = root) {
  const fixture = scope();
  const result = await discoverWindowsApps(catalogRoot, name);
  scope();
  for (const { child, label } of [...sharedRelease.children, ...fixture.children]) {
    expect(child.exitCode ?? child.signalCode, label).toBeNull();
  }
  // Compare complete installations and their own ports independent of the
  // order returned by Windows. Inventory ordering has its own contract test.
  return { ...result, matches: [...result.matches].sort((a, b) => a.appPath.localeCompare(b.appPath)) };
}

function installPreset(name: string) {
  const fixture = scope();
  const scripts = join(fixture.directory, 'scripts');
  const discovery = { paths: ['Desk/' + product + '.exe'], displayNames: [product] };
  const win32 = { exe: 'auto-detect', launchScript: 'scripts/launch-target.mjs', discovery };
  const targets = [{ name, label: product, port: 9341, platforms: { win32 } }];
  mkdirSync(scripts);
  writeFileSync(join(scripts, 'targets.json'), JSON.stringify({ targets }));
  fixture.variables.ATG_OTHER = '';
}

function registerLinkedDirectory() {
  const fixture = scope();
  const link = join(fixture.directory, 'Install');
  symlinkSync(dirname(first), link, 'junction');
  onTestFinished(() => {
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(realpathSync(link)).toBe(realpathSync(dirname(first)));
    unlinkSync(link);
    expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
  });
  fixture.variables.ATG_ENTRY = join(link, product + '.exe');
  expect(realpathSync(fixture.variables.ATG_ENTRY)).toBe(realpathSync(first));
  return link;
}

function drain(fixture: Fixture) {
  // A mid-case stop and a timeout hook can overlap. Both await the same drain.
  return fixture.stopping ??= stopListeners(fixture.children).finally(() => { fixture.stopping = undefined; });
}

function closeFixture(fixture: Fixture) {
  fixture.closed = true;
  return drain(fixture);
}

async function stopListeners(owner: Listener[]) {
  const results = await Promise.allSettled(owner.map(async item => {
    const { child, label } = item;
    const waitForClose = async (timeout: number) => {
      if (!item.closed) await once(child, 'close', { signal: AbortSignal.timeout(timeout) });
      expect(item.closed, label + ' close PID=' + child.pid).toBe(true);
    };
    try {
      // ReadLine can finish without waiting for EOF on every pipe handle.
      if (!item.closed) child.stdin.end('\n');
      await waitForClose(2500);
    } catch (cause) {
      try {
        if ((child.exitCode ?? child.signalCode) === null) child.kill();
      } finally {
        await waitForClose(5000);
      }
      throw new Error(label + ' did not shut down normally', { cause });
    }
    expect(item.error, label).toBeUndefined();
    expect(child.exitCode, label).toBe(0);
  }));
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
  owner.splice(0, owner.length, ...owner.filter(item => !item.closed));
  if (failures.length) throw new AggregateError(failures, 'Listener cleanup failed: ' + failures.join(', '));
}

function expected(ports: number[] = [], running = ports.length > 0, otherPorts: number[] = []) {
  const name = expect.stringMatching(new RegExp('^' + product + '(?:\\.exe)?$', 'i'));
  return {
    matches: [
      { name, appPath: realpathSync(first), running, ports },
      { name, appPath: realpathSync(second), running: otherPorts.length > 0, ports: otherPorts },
    ],
    truncated: false,
  };
}

describe.runIf(process.platform === 'win32')('UC-01 registered entry and differently named main executable', () => {
  beforeAll(() => contexts.run(sharedRelease, () => {
    compile(first);
    compile(second);
    compile(executable);
  }), 20000);

  // Keep the three immutable binaries at stable paths. Per-case additions to
  // either installation are removed after the owning process closes.
  afterEach(async () => {
    const fixture = active;
    active = undefined;
    if (fixture) await closeFixture(fixture);
  }, 10000);
  afterAll(async () => {
    // Retain ownership of handles that did not close during an earlier hook.
    await stopListeners([...pending]);
  }, 10000);

  describe('same live release as neighboring files change', () => {
    let port: number;
    beforeAll(async () => { port = await contexts.run(sharedRelease, () => start(executable)); }, 10000);
    afterAll(() => closeFixture(sharedRelease), 10000);

    it('keeps both launch paths and attaches a verified port only to the containing installation', withFixture(async () => {
      expect(await discover()).toEqual(expected([port]));
    }), 25000);

    it('does not let an unrelated same-name file at the installation root mask the release process', withFixture(async () => {
      const shadow = join(dirname(first), runtime);
      compile(shadow, { product: 'Other' + token, publisher: 'Other Studio', description: 'Other tool' });
      expect(realpathSync(shadow)).not.toBe(realpathSync(executable));
      expect(await discover()).toEqual(expected([port]));
    }), 25000);

    it('keeps the only genuine launch entry when a branded Helper sits beside it', withFixture(async () => {
      const helper = join(dirname(first), product + ' Helper.exe');
      compile(helper);
      expect(await discover()).toEqual(expected([port]));
    }), 25000);
  });

  it('does not count branded Helper and Updater listeners in a release directory as the main program', withFixture(async () => {
    const helpers = ['Helper', 'Updater'].map(suffix => {
      const helper = join(dirname(executable), product + suffix + '.exe');
      compile(helper);
      return helper;
    });
    await startGroup(...helpers);
    expect.soft(await discover()).toEqual(expected());
    // Refusing all concurrent processes could also yield the empty set. The
    // genuine main PID must still qualify beside both auxiliary listeners.
    const port = await start(executable);
    expect(await discover()).toEqual(expected([port]));
  }), 30000);

  it.each(['install', 'release'])('excludes launcher and runtime auxiliary listeners in the %s folder with identical metadata', withFixture(async place => {
    const directory = dirname(place === 'install' ? first : executable);
    await startGroup(...relatedNames.map(name => auxiliary(directory, name)));
    expect.soft(await discover()).toEqual(expected());
    const main = await start(executable);
    expect(await discover()).toEqual(expected([main]));
  }), 35_000);

  it.each(relatedNames)('keeps only the independent registration for "%s" beside an identically named auxiliary process', withFixture(async name => {
    const entry = join(scope().directory, 'independent', name, name + '.exe');
    const metadata = { ...identity, product: name };
    const helper = auxiliary(dirname(executable), name);
    const foreign = await start(helper);
    if (name === relatedNames[0]) {
      // No independent application exists yet. A listener alone cannot make
      // another product's auxiliary executable a standalone installation.
      expect.soft(await discover(name)).toEqual({ matches: [], truncated: false });
    }
    compile(entry, metadata);
    scope().variables = { ATG_PRODUCT: name, ATG_ENTRY: entry, ATG_OTHER: first, ATG_OTHER_PRODUCT: product };
    const own = await start(entry, { entryMetadata: metadata, metadata });
    expect(own).not.toBe(foreign);
    expect(await discover(name)).toEqual({
      matches: [{
        name: expect.stringMatching(new RegExp('^' + name + '(?:\\.exe)?$', 'i')),
        appPath: realpathSync(entry), running: true, ports: [own],
      }],
      truncated: false,
    });
  }), 30_000);

  it('excludes a renderer port on the exact registered executable while preserving each main PID', withFixture(async () => {
    const [renderer, left, right] = await startGroup({ path: first, extra: ['--type=renderer'] }, first, second);
    expect(new Set([renderer, left, right]).size).toBe(3);
    expect(await discover()).toEqual(expected([left], true, [right]));
  }), 25_000);

  it('leaves a shared release unassigned when two distinct registered launch entries qualify', withFixture(async () => {
    const alternate = join(dirname(first), 'Secondary' + token + '.exe');
    compile(alternate);
    scope().variables.ATG_OTHER = alternate;
    await start(executable);
    const idle = expected();
    idle.matches[1].appPath = realpathSync(alternate);
    expect(await discover()).toEqual(idle);
  }), 25000);

  it.each(['Helper' + product, product + 'Helper', product + ' Helper', 'Update' + product, product + 'Update', product + 'Updater'])(
    'recognizes "%s" when the complete name identifies the registered software itself', withFixture(async name => {
      const entry = join(scope().directory, 'standalone', name, name + '.exe');
      const metadata = { ...identity, product: name };
      compile(entry, metadata);
      scope().variables = { ATG_PRODUCT: name, ATG_ENTRY: entry, ATG_OTHER: '' };
      const port = await start(entry, { entryMetadata: metadata, metadata });
      expect(await discover(name)).toEqual({
        matches: [{
          name: expect.stringMatching(new RegExp('^' + name + '(?:\\.exe)?$', 'i')),
          appPath: realpathSync(entry), running: true, ports: [port],
        }],
        truncated: false,
      });
    }), 25000,
  );

  it('separates two simultaneous releases of the same product at different locations', withFixture(async () => {
    const other = join(dirname(second), 'current', runtime);
    compile(other);
    const [right, left] = await startGroup(other, executable);
    expect(await discover()).toEqual(expected([left], true, [right]));
  }), 25000);

  it('rejects prefix siblings, installers, helpers, renderers and listeners without a declared port', withFixture(async () => {
    const adjacent = join(fixtureRoot, 'A Desk Preview', runtime);
    const paths = [adjacent, join(dirname(executable), 'Setup.exe'), join(dirname(executable), 'Canvas Helper.exe')];
    for (const path of paths) compile(path);
    await startGroup(...paths, { path: executable, extra: ['--type=renderer'] }, { path: executable, declared: null });
    expect(await discover()).toEqual(expected());
  }), 30000);

  it('requires three matching nonempty fields for a release inferred from version metadata (§5.93)', withFixture(async () => {
    const release = readFileSync(executable);
    const decoys = [
      { ...identity, product: product + ' Plus' }, { ...identity, publisher: publisher + ' Two' },
      { ...identity, description: description + ' Preview' }, { ...identity, publisher: '' },
    ];
    const paths = decoys.map((_, index) => join(dirname(first), 'decoy-' + index, runtime));
    for (const [index, metadata] of decoys.entries()) compile(paths[index], metadata);
    await startGroup(...paths.map((path, index) => ({ path, metadata: decoys[index] })));
    expect(await discover()).toEqual(expected());

    // Correct the metadata at the exact same paths. Ignoring every decoy
    // directory would also pass the negative half without checking identity.
    await drain(scope());
    scope();
    // Each path already has a cleanup hook. Give it a separate copy of the
    // suite's verified release, including its embedded asInvoker manifest.
    for (const path of paths) {
      unlinkSync(path);
      expect(lstatSync(path, { throwIfNoEntry: false }), path + ' found a stale target').toBeUndefined();
      copyFileSync(executable, path, constants.COPYFILE_EXCL);
      expect(lstatSync(path).isFile(), path).toBe(true);
      expect(readFileSync(path).equals(release), path + ' release copy').toBe(true);
    }
    const ports = await startGroup(...paths);
    const verified = await discover();
    expect(verified).toEqual(expected(expect.arrayContaining(ports), true));
    expect(verified.matches[0].ports).toHaveLength(paths.length);
  }), 35000);

  it('does not treat a missing publisher on both binaries as proof of a shared publisher', withFixture(async () => {
    const missing = { ...identity, publisher: '' };
    const entry = join(fixtureRoot, 'A Blank', product + '.exe');
    const release = join(dirname(entry), 'releases', '1.2.3', runtime);
    compile(entry, missing);
    compile(release, missing);
    scope().variables.ATG_ENTRY = entry;
    await start(release, { entryMetadata: missing, metadata: missing });
    const idle = expected();
    idle.matches[0].appPath = realpathSync(entry);
    expect(await discover()).toEqual(idle);
  }), 30000);

  it('finds the physical release when the preset installation is registered through a directory junction', withFixture(async () => {
    const fixture = scope();
    const name = product.toLowerCase();
    installPreset(name);

    // Two live releases have identical executable names and metadata. Only one
    // is physically below the registered installation, regardless of its spelling.
    const unrelated = join(fixture.directory, 'Unregistered', 'releases', '1.2.3', runtime);
    compile(unrelated);
    const [own, foreign] = await startGroup(executable, unrelated);
    expect(own).not.toBe(foreign);
    const result = {
      matches: [{ name: expect.stringMatching(/\S/), appPath: realpathSync(first), running: true, ports: [own] }],
      truncated: false,
    };
    expect(await discover(name, fixture.directory)).toEqual(result);

    registerLinkedDirectory();
    expect(await discover(name, fixture.directory)).toEqual(result);
  }), 30_000);

  const shortName = 'ld' + token;
  it.each<[string, string, string]>([
    ['linked process paths', product, ''],
    ['a configured short name', product, ''],
    ['a configured short name (short registration first)', shortName, product],
    ['a configured short name (full registration first)', product, shortName],
  ])(
    'identifies the verified nested release with %s despite incomplete or different products',
    withFixture(async (mode, registration, other) => {
      const fixture = scope();
      const linked = mode === 'linked process paths';
      const name = linked ? product.toLowerCase() : shortName;
      installPreset(name);
      // The two registration records identify the very same file. Only the
      // full display name matches the product metadata of both executables.
      if (other) {
        fixture.variables.ATG_PRODUCT = registration;
        fixture.variables.ATG_OTHER = first;
        fixture.variables.ATG_OTHER_PRODUCT = other;
      }
      const link = linked ? registerLinkedDirectory() : undefined;
      const wrong = { ...identity, product: product + ' Plus' };
      const unknown = { ...identity, publisher: '' };
      const paths = [executable, join(dirname(first), 'wrong', runtime), join(dirname(first), 'unknown', runtime)];
      compile(paths[1], wrong);
      compile(paths[2], unknown);
      const entries = paths.map(path => link ? join(link, relative(dirname(first), path)) : path);
      const [own] = await startGroup(entries[0], { path: entries[1], metadata: wrong }, { path: entries[2], metadata: unknown });
      if (link) {
        // A host may resolve junctions before returning Win32_Process. Keep
        // the spelling deterministic and verify the exact paths actually read.
        entries.forEach((path, i) => expect(realpathSync(path)).toBe(realpathSync(paths[i])));
        const rows = fixture.children.map(({ child }) => [child.pid, child.spawnfile]);
        fixture.variables.ATG_LINKED_PATHS = JSON.stringify(Object.fromEntries(rows));
        fixture.variables.ATG_LINKED_TRACE = join(fixture.directory, 'linked.txt');
      }
      const result = await discover(name, fixture.directory);
      if (link) {
        const read = readFileSync(fixture.variables.ATG_LINKED_TRACE, 'utf8').trim().split(/\r?\n/);
        expect(read.sort()).toEqual([...entries].sort());
      }
      expect(result).toEqual({
        matches: [{ name: expect.stringMatching(/\S/), appPath: realpathSync(first), running: true, ports: [own] }],
        truncated: false,
      });
    }), 30_000,
  );

  it('excludes a listener launched via a junction outside the verified installation', withFixture(async () => {
    const neighbor = join(scope().directory, 'Unregistered');
    const link = join(dirname(first), 'linked-release');
    compile(join(neighbor, runtime));
    symlinkSync(neighbor, link, 'junction');
    // Release the process first, then remove only this test's junction before
    // the suite cleans its own temporary root and the neighboring directory.
    onTestFinished(() => {
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(realpathSync(link)).toBe(realpathSync(neighbor));
      unlinkSync(link);
      expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
    });
    const throughLink = join(link, runtime);
    expect(realpathSync(throughLink)).toBe(realpathSync(join(neighbor, runtime)));
    await start(throughLink);
    expect(await discover()).toEqual(expected());
  }), 25000);

  it('never attributes another PID’s port or an undeclared listener to the main executable', withFixture(async () => {
    const owner = join(scope().directory, 'unrelated', runtime);
    compile(owner);
    const foreign = await start(owner, { declared: null });
    const own = await start(executable, { declared: foreign });
    expect(own).not.toBe(foreign);
    // This process has neither a verified debug listener nor a user window.
    expect(await discover()).toEqual(expected());
  }), 25000);

  it.each(['absent', 'foreign'])('recognizes a main window with a %s declared port (window properties simulated)', withFixture(async mode => {
    const declared = mode === 'foreign' ? await start(executable, { extra: ['--type=renderer'] }) : null;
    await start(executable, { declared });
    const { children, variables } = scope();
    variables.ATG_VISIBLE_PID = String(children[children.length - 1].child.pid);
    expect(await discover()).toEqual(expected([], true));
  }), 25000);

  it('does not borrow another PID’s window or listener for a windowless release with the same filename', withFixture(async () => {
    const other = join(dirname(second), 'other-release', runtime);
    compile(other);
    const foreign = await start(other, { declared: null });
    const { children, variables } = scope();
    variables.ATG_VISIBLE_PID = String(children[0].child.pid);
    const own = await start(executable, { declared: foreign });
    expect(own).not.toBe(foreign);
    const result = expected();
    result.matches[1].running = true;
    expect(await discover()).toEqual(result);
  }), 25_000);
});
