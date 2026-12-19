// Windows process operations are isolated from launch orchestration and never kill by listening port.
import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';
import { sendBrowserCommand, chooseFreePort, ownedBrowserEndpoint, spawnTargetProcess, waitForTargetReady } from '../cdp/launch-process';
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
  terminate(child: ChildProcess, port: number): Promise<boolean>;
};

let shellExecutable: Promise<string> | undefined;
async function powershell(script: string): Promise<string> {
  shellExecutable ??= exec('where.exe', ['pwsh.exe'], { windowsHide: true, timeout: 2000 }).then(result => result.stdout.trim().split(/\r?\n/)[0] || 'powershell.exe', () => 'powershell.exe');
  const started = Date.now();
  const result = await exec(await shellExecutable, ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${script}`], { windowsHide: true, timeout: 12000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' }).catch(error => {
    if (process.env.ATG_LAUNCH_DEBUG === '1') console.error('[launch-target] inspection failed', JSON.stringify({ elapsedMs: Date.now() - started, code: error.code, signal: error.signal, killed: error.killed }));
    throw error;
  });
  return result.stdout.trim();
}

export async function resolveInstalledExecutable(spec: TargetSpec): Promise<string> {
  if (process.platform !== 'win32') throw new Error('自动启动目前支持 Windows；其他系统请手动启动 Electron 后 app.connect');
  const overrideKey = process.env[`${spec.name.toUpperCase()}_EXE`] ? `${spec.name.toUpperCase()}_EXE` : 'ATG_TARGET_EXE';
  const override = process.env[overrideKey];
  const valid = (file: string | undefined) => file && existsSync(file) && /\.exe$/i.test(file) ? realpathSync(file) : undefined;
  if (override) {
    const found = valid(override.replace(/^"|"$/g, ''));
    if (!found) throw new Error(`${overrideKey} 指定的可执行文件不存在`);
    return found;
  }
  const relative: Record<string, string[]> = {
    chrome: ['Google/Chrome/Application/chrome.exe'],
    vscode: ['Microsoft VS Code/Code.exe', 'Microsoft VS Code Insiders/Code - Insiders.exe'],
    codebuddy: ['CodeBuddy CN/CodeBuddy CN.exe', 'CodeBuddy/CodeBuddy.exe'],
    workbuddy: ['WorkBuddy/WorkBuddy.exe'],
  };
  const roots = [process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs') : undefined, process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter((s): s is string => !!s);
  if (spec.name === 'chrome' && process.env.LOCALAPPDATA) roots.push(process.env.LOCALAPPDATA);
  const candidates = [spec.exe === 'auto-detect' ? undefined : spec.exe, ...roots.flatMap(root => (relative[spec.name] ?? []).map(file => join(root, file)))];
  for (const file of candidates) { const found = valid(file); if (found) return found; }
  const command = { chrome: 'chrome', vscode: 'code', codebuddy: 'codebuddy', workbuddy: 'workbuddy' }[spec.name];
  if (command) {
    const paths = await exec('where.exe', [command], { windowsHide: true, timeout: 2000, encoding: 'utf8' }).then(result => result.stdout.trim().split(/\r?\n/), () => []);
    for (const file of paths) {
      const found = valid(file);
      if (found) return found;
      for (const relativePath of relative[spec.name] ?? []) {
        const adjacent = valid(join(dirname(dirname(file)), relativePath.split('/').pop()!));
        if (adjacent) return adjacent;
      }
    }
  }
  // Read installation metadata to support non-default drives without a previous user's absolute path.
  const raw = await powershell("@(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Select-Object DisplayName,DisplayIcon,InstallLocation) | ConvertTo-Json -Compress");
  const parsed = raw ? JSON.parse(raw) : [];
  const installed = (Array.isArray(parsed) ? parsed : [parsed]) as { DisplayName?: string; DisplayIcon?: string; InstallLocation?: string }[];
  const names: Record<string, RegExp> = { chrome: /^Google Chrome$/i, vscode: /^(Microsoft )?Visual Studio Code\b/i, codebuddy: /^CodeBuddy\b/i, workbuddy: /^WorkBuddy\b/i };
  for (const app of installed) {
    if (!names[spec.name]?.test(app.DisplayName ?? '')) continue;
    const icon = app.DisplayIcon?.match(/^"?(.+?\.exe)(?:"|,|$)/i)?.[1];
    const files = [icon, ...(relative[spec.name] ?? []).map(file => app.InstallLocation ? join(app.InstallLocation, file.split('/').pop()!) : undefined)];
    for (const file of files) { const found = valid(file); if (found) return found; }
  }
  throw new Error(`未找到 ${spec.label}；可用 ${spec.name.toUpperCase()}_EXE 指定安装路径`);
}

export const windowsTargetRuntime: TargetRuntime = {
  resolveExecutable: resolveInstalledExecutable,
  freePort: chooseFreePort,
  createProfile: name => mkdtemp(join(tmpdir(), `atg-${name.replace(/[^a-z0-9-]/gi, '')}-`)),
  spawn: spawnTargetProcess,
  ready: waitForTargetReady,
  async ownsPort(pid, port) {
    return await ownedBrowserEndpoint(pid, port) !== undefined;
  },
  async terminate(child, port) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
    // Graceful close is addressed only after CDP confirms this exact spawned browser PID.
    try {
      const endpoint = await ownedBrowserEndpoint(child.pid, port);
      if (endpoint && child.exitCode === null && child.signalCode === null) {
        await sendBrowserCommand(endpoint, 'Browser.close');
      }
    } catch { /* A failed launch may not have a debugger yet; the pinned process handle still belongs to us. */ }
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    const untilExit = async (timeoutMs: number) => {
      const deadline = Date.now() + timeoutMs;
      while (!exited() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      return exited();
    };
    if (await untilExit(1000)) return true;
    // ChildProcess.kill uses the handle retained by spawn, so a reused numeric PID is not a kill target.
    child.kill();
    return untilExit(3000);
  },
};
