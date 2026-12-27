import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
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
// Only the window cases override Get-Process window properties for one owned PID.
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
  return {
    ...actual,
    inspectWindows: (script: string, variables?: Record<string, string>) => {
      const fixture = scope();
      const prefix = fixture.variables.ATG_VISIBLE_PID ? mainWindow : '';
      return actual.inspectWindows(prefix + script, { ...variables, ...fixture.variables });
    },
  };
});
vi.mock('../src/mcp/windows-registration', () => ({
  REGISTRATION_READER: `
function Read-Installations {
  foreach ($entry in @($env:ATG_ENTRY, $env:ATG_OTHER)) {
    if (!$entry) { continue }
    $name = $env:ATG_PRODUCT
    if ($entry -eq $env:ATG_OTHER -and $env:ATG_OTHER_PRODUCT) { $name = $env:ATG_OTHER_PRODUCT }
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

// Compile each installation target in place with its own default manifest.
// Windows reported SideBySide activation errors on copied listener binaries.
function compile(path: string, metadata = identity) {
  const fixture = scope();
  const source = join(fixture.directory, 'listener.cs');
  const label = 'compile ' + relative(fixtureRoot, path);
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
      unlinkSync(path);
    });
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
    var server = new TcpListener(IPAddress.Loopback, int.Parse(Environment.GetEnvironmentVariable("ATG_BIND")));
    server.Start();
    try {
      Console.WriteLine("{0}|{1}|{2}|{3}", Process.GetCurrentProcess().Id, ((IPEndPoint)server.LocalEndpoint).Port,
        Identity(Environment.GetEnvironmentVariable("ATG_ENTRY")), Identity(Assembly.GetExecutingAssembly().Location));
      using (var deadline = new System.Threading.Timer(_ => Environment.Exit(1), null, 90000, -1)) {
        Console.ReadLine();
      }
    } finally { server.Stop(); }
  }
}`);
  const compiler = join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');
  const result = spawnSync(compiler, ['/nologo', '/target:exe', '/out:' + path, source], {
    windowsHide: true, encoding: 'utf8', timeout: 15000,
  });
  expect(result.error, label).toBeUndefined();
  expect(result.status, label + ': ' + result.stdout + result.stderr).toBe(0);
  expect(lstatSync(path, { throwIfNoEntry: false })?.isFile(), label).toBe(true);
}

async function start(path: string, options: {
  extra?: string[]; declared?: number | null; metadata?: typeof identity; entryMetadata?: typeof identity;
} = {}) {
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
      expect(child.pid).toBeGreaterThan(0);
      expect(line).toBe([
        child.pid, port, ...Object.values(options.entryMetadata ?? identity), ...Object.values(options.metadata ?? identity),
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

async function discover(name = product) {
  const fixture = scope();
  const result = await discoverWindowsApps(root, name);
  scope();
  for (const { child, label } of [...sharedRelease.children, ...fixture.children]) {
    expect(child.exitCode ?? child.signalCode, label).toBeNull();
  }
  // Compare complete installations and their own ports independent of the
  // order returned by Windows. Inventory ordering has its own contract test.
  return { ...result, matches: [...result.matches].sort((a, b) => a.appPath.localeCompare(b.appPath)) };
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
    for (const suffix of ['Helper', 'Updater']) {
      const helper = join(dirname(executable), product + suffix + '.exe');
      compile(helper);
      await start(helper);
    }
    expect.soft(await discover()).toEqual(expected());
    // Refusing all concurrent processes could also yield the empty set. The
    // genuine main PID must still qualify beside both auxiliary listeners.
    const port = await start(executable);
    expect(await discover()).toEqual(expected([port]));
  }), 30000);

  it.each(['install', 'release'])('excludes launcher and runtime auxiliary listeners in the %s folder with identical metadata', withFixture(async place => {
    for (const name of relatedNames) {
      const helper = join(dirname(place === 'install' ? first : executable), name + '.exe');
      compile(helper);
      await start(helper);
    }
    expect.soft(await discover()).toEqual(expected());
    const main = await start(executable);
    expect(await discover()).toEqual(expected([main]));
  }), 35_000);

  it.each(relatedNames)('keeps only the independent registration for "%s" beside an identically named auxiliary process', withFixture(async name => {
    const entry = join(scope().directory, 'independent', name, name + '.exe');
    const metadata = { ...identity, product: name };
    const helper = join(dirname(executable), name + '.exe');
    compile(helper);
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
    const renderer = await start(first, { extra: ['--type=renderer'] });
    const left = await start(first);
    const right = await start(second);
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
    const right = await start(other);
    const left = await start(executable);
    expect(await discover()).toEqual(expected([left], true, [right]));
  }), 25000);

  it('rejects prefix siblings, installers, helpers, renderers and listeners without a declared port', withFixture(async () => {
    const adjacent = join(fixtureRoot, 'A Desk Preview', runtime);
    for (const path of [adjacent, join(dirname(executable), 'Setup.exe'), join(dirname(executable), 'Canvas Helper.exe')]) {
      compile(path);
      await start(path);
    }
    await start(executable, { extra: ['--type=renderer'] });
    await start(executable, { declared: null });
    expect(await discover()).toEqual(expected());
  }), 30000);

  it('requires three matching nonempty fields for a release inferred from version metadata (§5.93)', withFixture(async () => {
    const decoys = [
      { ...identity, product: product + ' Plus' }, { ...identity, publisher: publisher + ' Two' },
      { ...identity, description: description + ' Preview' }, { ...identity, publisher: '' },
    ];
    const paths = decoys.map((_, index) => join(dirname(first), 'decoy-' + index, runtime));
    for (const [index, metadata] of decoys.entries()) {
      compile(paths[index], metadata);
      await start(paths[index], { metadata });
    }
    expect(await discover()).toEqual(expected());

    // Correct the metadata at the exact same paths. Ignoring every decoy
    // directory would also pass the negative half without checking identity.
    await drain(scope());
    scope();
    const ports: number[] = [];
    for (const path of paths) {
      unlinkSync(path);
      compile(path);
      ports.push(await start(path));
    }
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
