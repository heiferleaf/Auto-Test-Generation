// Windows process operations are isolated from launch orchestration and never kill by listening port.
import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, dirname } from 'node:path';
import { promisify } from 'node:util';
import { sendBrowserCommand, chooseFreePort, listeningProcesses, localBrowserEndpoint, ownedBrowserEndpoint, spawnTargetProcess, waitForTargetReady } from '../cdp/launch-process';
import { REGISTRATION_READER } from './windows-registration';
import { adoptLaunchedBrowser, type AdoptedBrowser } from './launcher-handoff';
export { browserCommand, chooseFreePort, pidsListeningOnPort, waitForTargetReady } from '../cdp/launch-process';
import type { TargetSpec } from './launch-target';

const exec = promisify(execFile);
export type TargetRuntime = {
  resolveExecutable(spec: TargetSpec): Promise<string>;
  freePort(port: number, explicit: boolean): Promise<number>;
  createProfile(name: string): Promise<string>;
  spawn(executable: string, args: string[], detached?: boolean): ChildProcess;
  ready(child: ChildProcess, port: number, timeoutMs: number): Promise<void>;
  ownsPort(pid: number, port: number): Promise<boolean>;
  adoptBrowser?(child: ChildProcess, port: number, profile: string): Promise<AdoptedBrowser | undefined>;
  terminate(child: ChildProcess, port: number, scope?: 'launcher-only'): Promise<boolean>;
};

let shellExecutable: Promise<string> | undefined;
export async function inspectWindows(script: string, variables?: Record<string, string>): Promise<string> {
  shellExecutable ??= exec('where.exe', ['pwsh.exe'], { windowsHide: true, timeout: 2000 }).then(result => result.stdout.trim().split(/\r?\n/)[0] || 'powershell.exe', () => 'powershell.exe');
  const started = Date.now();
  const result = await exec(await shellExecutable, ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${script}`], { windowsHide: true, timeout: 12000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
    ...(variables && { env: { ...process.env, ...variables } }) }).catch(error => {
    if (process.env.ATG_LAUNCH_DEBUG === '1') console.error('[launch-target] inspection failed', JSON.stringify({ elapsedMs: Date.now() - started, code: error.code, signal: error.signal, killed: error.killed }));
    throw error;
  });
  return result.stdout.trim();
}

const validExecutable = (file: string | undefined) => file && existsSync(file) && /\.exe$/i.test(file) ? realpathSync(file) : undefined;

export async function resolveInstalledExecutable(spec: TargetSpec): Promise<string> {
  if (process.platform !== 'win32') throw new Error('自动启动目前支持 Windows；其他系统请手动启动 Electron 后 app.connect');
  const overrideKey = process.env[`${spec.name.toUpperCase()}_EXE`] ? `${spec.name.toUpperCase()}_EXE` : 'ATG_TARGET_EXE';
  const override = process.env[overrideKey];
  if (override) {
    const found = validExecutable(override.replace(/^"|"$/g, ''));
    if (!found) throw new Error(`${overrideKey} 指定的可执行文件不存在`);
    return found;
  }
  const platform = spec.platforms?.win32;
  const configured = spec.exe ?? platform?.exe;
  if (configured && configured !== 'auto-detect') {
    const explicit = validExecutable(configured);
    if (explicit) return explicit;
  }
  for await (const candidate of installedExecutables(spec)) return candidate;
  throw new Error(`未找到 ${spec.label}；可用 ${spec.name.toUpperCase()}_EXE 指定安装路径`);
}

/** Launch uses the first match. Read-only discovery must retain every installation. */
export async function* installedExecutables(spec: TargetSpec): AsyncGenerator<string> {
  const discovery = spec.platforms?.win32?.discovery;
  if (!discovery?.paths.length) return;
  // Implicit candidates must match both before and after resolving links.
  const files = [...new Set(discovery.paths.map(path => basename(path)))];
  const allowed = new Set(files.map(file => file.toLowerCase()));
  const discovered = (file: string | undefined) => {
    if (!file || !allowed.has(basename(file).toLowerCase())) return;
    const resolved = validExecutable(file);
    if (resolved && allowed.has(basename(resolved).toLowerCase())) return resolved;
  };
  const local = process.env.LOCALAPPDATA;
  const roots = [local && join(local, 'Programs'), process.env.ProgramFiles, process.env['ProgramFiles(x86)']];
  if (discovery.localAppData) roots.push(local);
  for (const root of roots) {
    if (!root) continue;
    for (const path of discovery.paths) {
      const found = discovered(join(root, path));
      if (found) yield found;
    }
  }
  if (discovery.command) {
    const paths = await exec('where.exe', [discovery.command], { windowsHide: true, timeout: 2000, encoding: 'utf8' })
      .then(result => result.stdout.trim().split(/\r?\n/).filter(Boolean), () => []);
    for (const file of paths) {
      const found = discovered(file);
      if (found) yield found;
      for (const name of files) {
        const adjacent = discovered(join(dirname(dirname(file)), name));
        if (adjacent) yield adjacent;
      }
    }
  }
  if (!discovery.displayNames?.length) return;
  // Read installation metadata to support non-default drives without a previous user's absolute path.
  const raw = await inspectWindows(REGISTRATION_READER + 'ConvertTo-Json -Compress -InputObject @(Read-Installations)');
  const parsed = raw ? JSON.parse(raw) : [];
  const installed = (Array.isArray(parsed) ? parsed : [parsed]) as { DisplayName?: string; DisplayIcon?: string; InstallLocation?: string }[];
  const accepts = installationNameFilter(discovery.displayNames, discovery.excludeDisplayNames);
  for (const app of installed) {
    if (!accepts(app?.DisplayName)) continue;
    // A stale icon can point to a same-named executable from a different installation.
    const directory = app.InstallLocation?.trim().replace(/^"|"$/g, '');
    if (directory) {
      for (const name of files) {
        const found = discovered(join(directory, name));
        if (found) yield found;
      }
      continue;
    }
    const icon = discovered(app.DisplayIcon?.match(/^"?(.+?\.exe)(?:"|,|$)/i)?.[1]);
    if (icon) yield icon;
  }
}

// Literal aliases allow punctuation in product names without interpreting it as a pattern.
function installationNameFilter(include: string[], exclude: string[] = []) {
  const normalize = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
  const allowed = include.map(normalize).filter(Boolean);
  const blocked = exclude.map(normalize).filter(Boolean);
  return (displayName?: string) => {
    const name = normalize(displayName ?? '');
    const matches = (alias: string) => name === alias ||
      (name.startsWith(alias) && /[ (-]/.test(name.charAt(alias.length)));
    return allowed.some(matches) && !blocked.some(matches);
  };
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Resolve on the process event. Neither an accepted signal nor a CDP reply means it exited. */
function waitForExit(child: ChildProcess, limitMs: number, closing?: Promise<void>): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      child.off?.('exit', finish);
      resolve(hasExited(child));
    };
    const timer = setTimeout(finish, limitMs);
    child.once?.('exit', finish);
    closing?.then(() => { if (hasExited(child)) finish(); });
  });
}

export const windowsTargetRuntime: TargetRuntime = {
  resolveExecutable: resolveInstalledExecutable,
  freePort: chooseFreePort,
  createProfile: name => mkdtemp(join(tmpdir(), `atg-${name.replace(/[^a-z0-9-]/gi, '')}-`)),
  spawn: spawnTargetProcess,
  ready: waitForTargetReady,
  async ownsPort(pid, port) {
    const owners = await listeningProcesses(port);
    return owners.length === 1 && owners[0] === pid && await ownedBrowserEndpoint(pid, port) !== undefined;
  },
  adoptBrowser: (child, port, profile) => adoptLaunchedBrowser(child, port, profile, inspectWindows),
  async terminate(child, port, scope) {
    const pid = child.pid;
    if (!pid || !Number.isSafeInteger(pid) || pid < 1 || hasExited(child)) return false;
    const start = Date.now();
    const trace = (phase: string, accepted?: boolean) => {
      if (process.env.ATG_LAUNCH_DEBUG === '1') {
        console.error('[target.stop]', JSON.stringify({ phase, elapsedMs: Date.now() - start, exited: hasExited(child), accepted }));
      }
    };
    const endpoint = scope === 'launcher-only' ? undefined : await localBrowserEndpoint(port).catch(() => undefined);
    if (hasExited(child)) { trace('exit-during-check'); return true; }
    let closing: Promise<void> | undefined;
    let requested = false;
    if (endpoint) {
      // Start the grace period when the close socket has verified the PID.
      // A missing reply must neither delay an observed exit nor shorten the grace period.
      await new Promise<void>(checked => {
        closing = sendBrowserCommand(endpoint, 'Browser.close', {
          pid,
          async confirm() {
            requested = child.pid === pid && !hasExited(child);
            if (requested) trace('close-requested');
            checked();
            return requested;
          },
        }).then(
          () => { if (requested) trace('close-reply'); },
          () => { if (requested) trace('close-unconfirmed'); },
        );
        // A mismatch or connection failure skips confirm entirely.
        closing.then(checked);
      });
    }
    if (!requested) trace('no-owned-endpoint');
    if (await waitForExit(child, requested ? 6_000 : 1_000, closing)) {
      trace('exited');
      return true;
    }
    if (child.pid !== pid) return false;
    const accepted = child.kill();
    trace('terminate-requested', accepted);
    const stopped = await waitForExit(child, 5_000);
    trace(stopped ? 'terminated' : 'exit-unconfirmed');
    return stopped;
  },
};
