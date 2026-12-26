import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchOwnedTarget, loadTargetCatalog, resolveTargetSpec } from '../src/mcp/launch-target';
import { resolveInstalledExecutable, type TargetRuntime } from '../src/mcp/target-process';

type Registration = { hive: 'HKCU' | 'HKLM' | 'HKLM32'; DisplayName: string; DisplayIcon?: string; InstallLocation?: string };
const root = fileURLToPath(new URL('../', import.meta.url));
const machine = vi.hoisted(() => ({
  files: new Map<string, string>(),
  registrations: [] as Registration[],
  path: new Map<string, string>(),
}));

// Keep repository reads real. Every Windows executable below is a virtual file, including
// those on the non-system drive. No PATH search, registry access, or launch reaches the host.
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    existsSync: (path: string) => /\.(exe|cmd)$/i.test(path) ? machine.files.has(fileKey(path)) : fs.existsSync(path),
    realpathSync: (path: string) => {
      if (!/\.(exe|cmd)$/i.test(path)) return fs.realpathSync(path);
      const file = machine.files.get(fileKey(path));
      if (!file) throw new Error('ENOENT ' + path);
      return file;
    },
  };
});

vi.mock('node:child_process', async () => {
  const { promisify } = await import('node:util');
  function output(command: string, args: string[]) {
    if (/\bwhere\.exe$/i.test(command)) {
      const match = machine.path.get(args[0].toLowerCase());
      if (!match) throw new Error('No PATH match');
      return match + '\r\n';
    }
    const query = args.join(' ');
    const providerRead = /\bGet-ItemProperty\b/i.test(query);
    const keyRead = /\bOpenSubKey\s*\(/i.test(query) && /\bGetSubKeyNames\s*\(/i.test(query);
    if (/(pwsh|powershell)\.exe$/i.test(command) && (providerRead || keyRead)) {
      // Neither API can see entries outside the queried roots or return values it never requested.
      const hives = {
        HKCU: /\b(?:HKCU:|HKEY_CURRENT_USER)\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\b/i,
        HKLM: /\b(?:HKLM:|HKEY_LOCAL_MACHINE)\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\b/i,
        HKLM32: /\b(?:HKLM:|HKEY_LOCAL_MACHINE)\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\b/i,
      };
      const fields = new Set<string>();
      if (providerRead) {
        for (const name of query.match(/\b(?:DisplayName|DisplayIcon|InstallLocation)\b/gi) ?? []) fields.add(name.toLowerCase());
      }
      if (keyRead) {
        for (const [, name] of query.matchAll(/\bGetValue\s*\(\s*['"](\w+)['"]/gi)) fields.add(name.toLowerCase());
      }
      const records = machine.registrations
        .filter(record => hives[record.hive].test(query))
        .map(({ hive, ...metadata }) => Object.fromEntries(Object.entries(metadata).filter(([name]) => fields.has(name.toLowerCase()))));
      return JSON.stringify(records.length === 1 ? records[0] : records);
    }
    throw new Error('Unexpected system query ' + command);
  }
  const execFile = Object.assign(vi.fn(), {
    [promisify.custom]: async (command: string, args: string[]) => ({ stdout: output(command, args), stderr: '' }),
  });
  return { execFile, spawn: vi.fn(() => { throw new Error('Real launch forbidden'); }) };
});

const editor = 'D:\\Dev Tools\\WorkBuddy Code CN\\WorkBuddy Code CN.exe';
const legacy = 'D:\\Dev Tools\\Old Editor\\CodeBuddy CN.exe';
const assistant = 'D:\\Office Tools\\WorkBuddy\\WorkBuddy.exe';
const renamedRecord = { hive: 'HKCU', DisplayName: 'WorkBuddy Code CN (User)', DisplayIcon: '"' + editor + '",0' } as const;
const legacyRecord = { hive: 'HKCU', DisplayName: 'CodeBuddy CN (User)', DisplayIcon: legacy + ',0' } as const;
const assistantRecord = { hive: 'HKLM', DisplayName: 'WorkBuddy 5.13.2', DisplayIcon: assistant } as const;

function fileKey(path: string) {
  return win32.normalize(path).toLowerCase();
}

function install(files: string[], ...registrations: Registration[]) {
  for (const file of files) machine.files.set(fileKey(file), file);
  machine.registrations.push(...registrations);
}

function resolve(name: string, directory = root) {
  return resolveInstalledExecutable(resolveTargetSpec(name, loadTargetCatalog(directory)));
}

function launcher(directory = root) {
  const child = Object.assign(new EventEmitter(), { pid: 4567, exitCode: null, signalCode: null }) as ChildProcess;
  const runtime: TargetRuntime = {
    resolveExecutable: resolveInstalledExecutable,
    freePort: async port => port,
    createProfile: async () => 'C:\\Temp\\isolated-profile',
    spawn: vi.fn(() => child),
    ready: async () => {},
    ownsPort: async () => true,
    terminate: async () => true,
  };
  return { runtime, launch: (name: string) => launchOwnedTarget({ root: directory, name, runtime }) };
}

const launchScript = 'scripts/launch-target.mjs';
const discovery = {
  paths: ['Studio Suite/Ink+ Pad.exe', 'Legacy/Plume.exe'],
  command: 'quillctl',
  displayNames: ['Ink+ Pad', 'Plume'],
  excludeDisplayNames: ['Ink+ Pad Studio'],
};
const automatic = { exe: 'auto-detect', launchScript, discovery };

function writeCatalog(directory: string, platforms: Record<string, unknown>) {
  mkdirSync(join(directory, 'scripts'), { recursive: true });
  const targets = [{ name: 'quill', label: 'Fixture writer', port: 9584, platforms }];
  writeFileSync(join(directory, 'scripts/targets.json'), JSON.stringify({ targets }));
}

async function availablePort() {
  const server = createServer();
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (!address || typeof address === 'string') return reject(new Error('Missing TCP port'));
        resolve(address.port);
      });
    });
  });
}

// The script reads its own adjacent catalog. Exercise its real CLI without launching a desktop app.
it.each(['linux', 'darwin', ...(process.platform === 'win32' ? ['win32'] : [])])(
  'UC-01 catalog-only product in the %s launcher dry run', async platform => {
    const directory = mkdtempSync(join(tmpdir(), 'atg-quill-cli-'));
    try {
      const paths = {
        linux: '~/tools/quill-linux', darwin: '~/Applications/Quill.app/Contents/MacOS/Quill',
        win32: 'Studio Suite/Ink+ Pad.exe',
      };
      const files = new Map<string, string>();
      const platforms = Object.fromEntries(Object.entries(paths).map(([key, path]) => {
        const file = key === 'win32' ? join(directory, 'Programs', path) : join(directory, path.slice(2));
        files.set(key, file);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, '', { mode: 0o700 });
        return [key, { exe: 'auto-detect', launchScript, discovery: { paths: [path] } }];
      }));
      writeCatalog(directory, platforms);
      copyFileSync(join(root, launchScript), join(directory, launchScript));
      const preload = `
        import cp from 'node:child_process';
        import { syncBuiltinESMExports } from 'node:module';
        Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
        cp.spawn = () => { throw new Error('Dry run must not launch an app'); };
        syncBuiltinESMExports();
      `;
      const { execFile } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      const port = await availablePort();
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [
        '--import', 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64'),
        launchScript, '--name', 'quill', '--dry-run', '--port', String(port),
      ], {
        cwd: directory, timeout: 8000, windowsHide: true,
        env: { ...process.env, HOME: directory, USERPROFILE: directory, LOCALAPPDATA: directory,
          QUILL_EXE: undefined, ATG_TARGET_EXE: undefined, CDP_PORT: undefined },
      });
      expect(stderr).toContain(files.get(platform)!);
      expect(stdout).toContain('http://localhost:' + port + '/json');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 12_000);

async function captureLaunch(directory: string, command: string[], env: NodeJS.ProcessEnv, setup = '') {
  const preload = `
    import cp from 'node:child_process';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    ${setup}
    cp.spawn = (executable, args) => {
      fs.writeFileSync('attempt.json', JSON.stringify({ executable, args }));
      process.exit(0);
    };
    syncBuiltinESMExports();
  `;
  const { execFile } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const port = await availablePort();
  await promisify(execFile)(process.execPath, [
    '--import', 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64'),
    ...command, '--port', String(port),
  ], {
    cwd: directory, timeout: 8000, windowsHide: true, env: { ...process.env, ...env, CDP_PORT: undefined },
  });
  const { executable, args } = JSON.parse(readFileSync(join(directory, 'attempt.json'), 'utf8'));
  return { executable, args, port };
}

it.each([true, false])('UC-01 direct launcher selects the first valid file when the first candidate is a wrong link: %s',
  async wrongLink => {
    const directory = mkdtempSync(join(tmpdir(), 'atg-quill-link-'));
    try {
      const windows = process.platform === 'win32';
      const base = windows ? join(directory, 'Programs') : directory;
      const paths = ['Preferred/Quill.exe', 'Fallback/Quill.exe'] as const;
      const first = join(base, paths[0]);
      const fallback = join(base, paths[1]);
      const unrelated = join(directory, 'Calendar.exe');
      for (const file of [first, fallback, unrelated]) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, '');
      }
      writeCatalog(directory, { [process.platform]: {
        exe: 'auto-detect', launchScript, discovery: { paths: windows ? paths : paths.map(path => '~/' + path) },
      } });
      copyFileSync(join(root, launchScript), join(directory, launchScript));
      // Avoid requesting Windows symlink privileges. Only the CLI child sees this redirected file.
      const redirect = `
        import { normalize } from 'node:path';
        const redirect = fn => (file, ...rest) => typeof file === 'string' && normalize(file) === ${JSON.stringify(first)}
          ? ${JSON.stringify(unrelated)} : fn(file, ...rest);
        fs.realpathSync = Object.assign(redirect(fs.realpathSync), { native: redirect(fs.realpathSync.native) });
        fs.promises.realpath = redirect(fs.promises.realpath);
      `;
      const { executable } = await captureLaunch(directory, [launchScript, '--name', 'quill'], {
        LOCALAPPDATA: directory, USERPROFILE: directory, HOME: directory, QUILL_EXE: undefined, ATG_TARGET_EXE: undefined,
      }, wrongLink ? redirect : '');
      expect(executable).toBe(wrongLink ? fallback : first);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 12_000);

it.each(['present', 'missing'])('UC-01 manual --exe is %s and conflicts with an inherited ATG_TARGET_EXE',
  async state => {
    const directory = mkdtempSync(join(tmpdir(), 'atg-quill-explicit-'));
    try {
      const requested = join(directory, 'Requested.exe');
      const inherited = join(directory, 'Inherited.exe');
      writeFileSync(inherited, '');
      if (state === 'present') writeFileSync(requested, '');
      const attempt = captureLaunch(directory, [join(root, launchScript), '--exe', requested], {
        ATG_TARGET_EXE: inherited, ATG_TARGET_NAME: undefined,
      });
      if (state === 'present') {
        await expect(attempt).resolves.toMatchObject({ executable: requested });
      } else {
        await expect(attempt).rejects.toMatchObject({
          code: expect.any(Number), stderr: expect.stringMatching(/Requested\.exe|--exe/i),
        });
        expect(existsSync(join(directory, 'attempt.json'))).toBe(false);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 12_000);

it.each([...loadTargetCatalog(root).map(spec => spec.name), 'unlisted-quill'])(
  'UC-01 %s never receives permission-changing arguments based on the product identifier', async name => {
    const directory = mkdtempSync(join(tmpdir(), 'atg-quill-args-'));
    try {
      // Even without interception the only supplied executable is an empty, non-executable file.
      const exe = join(directory, 'Fixture.exe');
      writeFileSync(exe, '');
      const { executable, args, port } = await captureLaunch(directory, [
        join(root, launchScript), '--name', name, '--exe', exe,
      ], { ATG_TARGET_EXE: exe, [name.toUpperCase() + '_EXE']: exe });
      expect(executable).toBe(exe);
      expect(args).toContain('--remote-debugging-port=' + port);
      expect(args).not.toContainEqual(expect.stringMatching(/^--(disable-workspace-trust|disable-web-security|no-sandbox)(=|$)/));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 12_000);

describe.runIf(process.platform === 'win32')('UC-01 desktop editor and assistant discovery', () => {
  beforeEach(() => {
    for (const key of ['CODEBUDDY_EXE', 'WORKBUDDY_EXE', 'QUILL_EXE', 'ATG_TARGET_EXE', 'PATH']) vi.stubEnv(key, '');
    vi.stubEnv('LOCALAPPDATA', 'C:\\Fixture User\\Local');
    vi.stubEnv('ProgramFiles', 'C:\\Fixture Programs');
    vi.stubEnv('ProgramFiles(x86)', 'C:\\Fixture Programs (x86)');
    machine.path.set('pwsh.exe', 'C:\\Shell\\pwsh.exe');
    install(['C:\\Shell\\pwsh.exe']);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    machine.files.clear();
    machine.registrations.length = 0;
    machine.path.clear();
  });

  describe('catalog-only product', () => {
    let directory: string;
    const user = 'C:\\Fixture User\\Local';
    const current = 'D:\\Independent\\Ink+ Pad.exe';
    const previous = 'E:\\Earlier\\Plume.exe';
    const wrong = 'D:\\Studio\\Studio.exe';

    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), 'atg-quill-'));
      expect([process.env.QUILL_EXE, process.env.ATG_TARGET_EXE]).toEqual(['', '']);
      writeCatalog(directory, { win32: automatic });
    });
    afterEach(() => rmSync(directory, { recursive: true, force: true }));

    it.each(['C:\\Fixture Programs', 'C:\\Fixture Programs (x86)', user + '\\Programs'])(
      'finds the configured executable below %s without a registration', async base => {
        const file = win32.join(base, 'Studio Suite', 'Ink+ Pad.exe');
        install([file]);
        const { launch, runtime } = launcher(directory);
        const owned = await launch('quill');
        try {
          expect(vi.mocked(runtime.spawn).mock.calls.map(call => call[0])).toEqual([file]);
        } finally {
          await owned.stop();
        }
      });

    it('prefers user Programs and honors the order of paths in that directory', async () => {
      const file = win32.join(user, 'Programs', 'Studio Suite', 'Ink+ Pad.exe');
      install([file, win32.join(user, 'Programs', 'Legacy', 'Plume.exe'), 'C:\\Fixture Programs\\Studio Suite\\Ink+ Pad.exe']);
      await expect(resolve('quill', directory)).resolves.toBe(file);
    });

    it('only searches the local application data root when opted in', async () => {
      const file = win32.join(user, 'Studio Suite', 'Ink+ Pad.exe');
      install([file]);
      await expect(resolve('quill', directory)).rejects.toThrow(/QUILL_EXE/);
      writeCatalog(directory, { win32: { ...automatic, discovery: { ...discovery, localAppData: true } } });
      await expect(resolve('quill', directory)).resolves.toBe(file);
    });

    it('uses the application next to a PATH command’s bin directory before a registry fallback', async () => {
      const command = 'D:\\Independent\\bin\\quillctl.cmd';
      machine.path.set('quillctl', command);
      install([command, current, previous], { hive: 'HKLM', DisplayName: 'Plume', DisplayIcon: previous });
      await expect(resolve('quill', directory)).resolves.toBe(current);
    });

    it.each([
      ['iNk+ pAd (User)', current],
      ['Plume-3.4', previous],
    ])('finds the literal alias %s', async (DisplayName, file) => {
      install([file], { hive: 'HKCU', DisplayName, InstallLocation: win32.dirname(file) });
      await expect(resolve('quill', directory)).resolves.toBe(file);
    });

    it.each(['Ink+ PadPro', 'Ink+ Pad Studio (User)', 'Inkk Pad', 'Other Plume', 'Winter Calendar'])(
      'refuses a different product named %s even if its executable basename matches', async DisplayName => {
        install([current], { hive: 'HKLM', DisplayName, DisplayIcon: current });
        const { launch, runtime } = launcher(directory);
        await expect(launch('quill')).rejects.toThrow(/QUILL_EXE/);
        expect(runtime.spawn).not.toHaveBeenCalled();
      });

    it('skips an incorrect icon and accepts the next matching installation', async () => {
      install([wrong, current],
        { hive: 'HKCU', DisplayName: 'Ink+ Pad 1.0', DisplayIcon: wrong },
        { hive: 'HKCU', DisplayName: 'Ink+ Pad 2.0', DisplayIcon: '"' + current + '",0' });
      await expect(resolve('quill', directory)).resolves.toBe(current);
    });

    describe('installation directory and same-name icon', () => {
      const other = 'D:\\Independent Studio\\Ink+ Pad.exe';
      const registration = {
        hive: 'HKCU', DisplayName: 'Ink+ Pad 2.0', InstallLocation: win32.dirname(current), DisplayIcon: '"' + other + '",0',
      } as const;

      it('prefers the declared installation over an icon pointing to another product', async () => {
        install([current, other], registration);
        await expect(resolve('quill', directory)).resolves.toBe(current);
      });

      it('refuses the unrelated icon when the declared installation is missing', async () => {
        install([other], registration);
        const { launch, runtime } = launcher(directory);
        await expect(launch('quill')).rejects.toThrow(/QUILL_EXE/);
        expect(runtime.spawn).not.toHaveBeenCalled();
      });

      it('accepts a valid icon when the registration supplies no installation directory', async () => {
        install([current], { hive: 'HKCU', DisplayName: 'Ink+ Pad 2.0', DisplayIcon: '"' + current + '",0' });
        await expect(resolve('quill', directory)).resolves.toBe(current);
      });
    });

    it.each([[wrong, wrong], [wrong, current], [current, wrong]])(
      'rejects an installation icon %s resolving to %s', async (candidate, real) => {
        install([real], { hive: 'HKCU', DisplayName: 'Ink+ Pad 2.0', DisplayIcon: '"' + candidate + '",0' });
        machine.files.set(fileKey(candidate), real);
        const { launch, runtime } = launcher(directory);
        await expect(launch('quill')).rejects.toThrow(/QUILL_EXE/);
        expect(runtime.spawn).not.toHaveBeenCalled();
      });

    it.each(['default directory', 'command directory'])('rejects a %s link to an unrelated program', async source => {
      const command = 'D:\\Independent\\bin\\quillctl.cmd';
      const candidate = source === 'default directory' ? win32.join(user, 'Programs', 'Studio Suite', 'Ink+ Pad.exe') : current;
      install([wrong, command]);
      if (source === 'command directory') machine.path.set('quillctl', command);
      machine.files.set(fileKey(candidate), wrong);
      const { launch, runtime } = launcher(directory);
      await expect(launch('quill')).rejects.toThrow(/QUILL_EXE/);
      expect(runtime.spawn).not.toHaveBeenCalled();
    });

    it('accepts a dedicated executable override outside the discovered names', async () => {
      const custom = 'D:\\Custom\\Portable.exe';
      install([custom, current], { hive: 'HKCU', DisplayName: 'Ink+ Pad', DisplayIcon: current });
      vi.stubEnv('QUILL_EXE', custom);
      await expect(resolve('quill', directory)).resolves.toBe(custom);
    });

    it('uses only the explicit executable from a legacy catalog regardless of other installations', async () => {
      const custom = 'D:\\Custom\\Portable.exe';
      const other = win32.join(user, 'Programs', 'Quill', 'Quill.exe');
      install([custom, other], { hive: 'HKCU', DisplayName: 'Quill', DisplayIcon: other });
      machine.path.set('quill', other);
      writeCatalog(directory, { win32: { exe: custom, launchScript } });
      await expect(resolve('quill', directory)).resolves.toBe(custom);
      machine.files.delete(fileKey(custom));
      const { launch, runtime } = launcher(directory);
      await expect(launch('quill')).rejects.toThrow();
      expect(runtime.spawn).not.toHaveBeenCalled();
    });
  });

  describe.each([
    { name: 'codebuddy', record: legacyRecord, file: legacy, absent: 'workbuddy' },
    { name: 'codebuddy', record: renamedRecord, file: editor, absent: 'workbuddy' },
    { name: 'workbuddy', record: assistantRecord, file: assistant, absent: 'codebuddy' },
  ] as const)('$record.DisplayName alone', ({ name, record, file, absent }) => {
    it.each(['HKCU', 'HKLM', 'HKLM32'] as const)('finds the installed product using only %s', async hive => {
      install([file], { ...record, hive });
      await expect(resolve(name)).resolves.toBe(file);
    });
    it('does not launch it as the missing product', async () => {
      install([file], record);
      const { launch, runtime } = launcher();
      await expect(launch(absent)).rejects.toThrow(absent.toUpperCase() + '_EXE');
      expect(runtime.spawn).not.toHaveBeenCalled();
    });
  });

  it('keeps both editor generations distinct from the assistant when all three are installed', async () => {
    install([legacy, editor, assistant], renamedRecord, legacyRecord, assistantRecord);
    expect([legacy, editor]).toContain(await resolve('codebuddy'));
    await expect(resolve('workbuddy')).resolves.toBe(assistant);
  });

  it('skips a missing legacy executable when the current editor is installed', async () => {
    install([editor, assistant], legacyRecord, assistantRecord, renamedRecord);
    await expect(resolve('codebuddy')).resolves.toBe(editor);
  });

  it.each([
    [renamedRecord, assistantRecord, editor],
    [assistantRecord, renamedRecord, editor],
    [legacyRecord, assistantRecord, legacy],
  ] as const)('launches the right executable for %j and %j', async (first, second, expectedEditor) => {
    install([expectedEditor, assistant], first, second);
    const { launch, runtime } = launcher();
    for (const [name, expected] of [['codebuddy', expectedEditor], ['workbuddy', assistant]] as const) {
      const owned = await launch(name);
      expect(owned.result.name).toBe(name);
      expect(vi.mocked(runtime.spawn).mock.lastCall?.[0]).toBe(expected);
      await owned.stop();
    }
    expect(runtime.spawn).toHaveBeenCalledTimes(2);
  });

  it('finds the renamed editor from InstallLocation alone beside the assistant', async () => {
    install([editor, assistant], assistantRecord, {
      hive: 'HKCU', DisplayName: renamedRecord.DisplayName, InstallLocation: win32.dirname(editor),
    });
    await expect(resolve('codebuddy')).resolves.toBe(editor);
    await expect(resolve('workbuddy')).resolves.toBe(assistant);
  });

  it.each([
    ['codebuddy', renamedRecord, assistant],
    ['workbuddy', assistantRecord, editor],
  ] as const)('refuses %s when the installation icon points to the other product', async (name, record, wrongFile) => {
    install([wrongFile], { ...record, DisplayIcon: wrongFile });
    const { launch, runtime } = launcher();
    await expect(launch(name)).rejects.toThrow(name.toUpperCase() + '_EXE');
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  describe.each([
    ['codebuddy', renamedRecord, editor, assistant],
    ['workbuddy', assistantRecord, assistant, editor],
  ] as const)('%s executable aliases', (name, record, alias, other) => {
    it.each(['registry', 'default directory'])('refuses a %s alias resolving to the other product', async source => {
      const candidate = source === 'registry' ? alias
        : win32.join('C:\\Fixture Programs', win32.basename(alias, '.exe'), win32.basename(alias));
      install([other], ...(source === 'registry' ? [record] : []));
      machine.files.set(fileKey(candidate), other);
      const { launch, runtime } = launcher();
      await expect(launch(name)).rejects.toThrow(name.toUpperCase() + '_EXE');
      expect(runtime.spawn).not.toHaveBeenCalled();
    });

    it('accepts a matching installation link and an explicitly configured custom executable', async () => {
      const installed = win32.join('E:\\Installed', win32.basename(alias));
      const custom = 'E:\\Custom\\PrivateBuild.exe';
      install([installed, custom], record);
      machine.files.set(fileKey(alias), installed);
      await expect(resolve(name)).resolves.toBe(installed);
      vi.stubEnv(name.toUpperCase() + '_EXE', custom);
      await expect(resolve(name)).resolves.toBe(custom);
    });
  });

  it.each([
    ['C:\\Fixture User\\Local\\Programs', 'WorkBuddy Code CN'],
    ['C:\\Fixture Programs', 'WorkBuddy Code CN'],
    ['C:\\Fixture Programs (x86)', 'WorkBuddy Code CN'],
    ['C:\\Fixture User\\Local\\Programs', 'CodeBuddy CN'],
  ])('finds %s\\%s without an uninstall record', async (base, product) => {
    const path = win32.join(base, product, product + '.exe');
    install([path]);
    await expect(resolve('codebuddy')).resolves.toBe(path);
    await expect(resolve('workbuddy')).rejects.toThrow(/WORKBUDDY_EXE/);
  });

  it('finds the assistant alone in its default directory without an uninstall record', async () => {
    const path = 'C:\\Fixture Programs\\WorkBuddy\\WorkBuddy.exe';
    install([path]);
    await expect(resolve('workbuddy')).resolves.toBe(path);
    await expect(resolve('codebuddy')).rejects.toThrow(/CODEBUDDY_EXE/);
  });

  it.each([
    ['codebuddy', 'CODEBUDDY_EXE', legacy, 'D:\\Custom Editor\\CodeBuddy CN.exe'],
    ['workbuddy', 'WORKBUDDY_EXE', assistant, 'D:\\Custom Assistant\\WorkBuddy.exe'],
  ] as const)('checks installation, common override and dedicated override for %s', async (name, key, registered, dedicated) => {
    const common = 'D:\\Custom Folder\\Generic.exe';
    install([legacy, assistant, common, dedicated], legacyRecord, assistantRecord);
    await expect(resolve(name)).resolves.toBe(registered);
    vi.stubEnv('ATG_TARGET_EXE', common);
    await expect(resolve(name)).resolves.toBe(common);
    vi.stubEnv(key, dedicated);
    await expect(resolve(name)).resolves.toBe(dedicated);
    await expect(resolve(name === 'codebuddy' ? 'workbuddy' : 'codebuddy')).resolves.toBe(common);
    vi.stubEnv(key, 'D:\\Missing\\App.exe');
    await expect(resolve(name)).rejects.toThrow(key);
  });
});
