// Windows 通过进程句柄和 CDP 身份管理独立实例。其他平台由目录指定的 Node 启动器返回实际端口。
import { windowsTargetRuntime, type TargetRuntime } from './target-process';
import type { AdoptedBrowser } from './launcher-handoff';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCdpPortFromLaunchOutput } from './parse-output';
import { asOptionalNumber, asOptionalString } from './json-args';

/** Node 的 process.platform 取值，targets.json 用同样的键。 */
export type PlatformKey = 'win32' | 'darwin' | 'linux';

export const PLATFORM_KEYS: readonly PlatformKey[] = ['win32', 'darwin', 'linux'] as const;

export type PlatformSpec = {
  /** 可执行文件完整路径；'auto-detect' 表示交给启动脚本按平台默认位置找。 */
  exe: string;
  launchScript: string;
  /** 可选安装元数据。显式路径不依赖自动发现。 */
  discovery?: {
    paths: string[];
    command?: string;
    displayNames?: string[];
    excludeDisplayNames?: string[];
    localAppData?: boolean;
  };
};

export type TargetSpec = {
  name: string;
  label: string;
  /** 无平台分支时的兜底端口；平台分支本身不带端口。 */
  port: number;
  /** 仅在传给 Windows 安装发现时填入本平台的可执行文件。 */
  exe?: string;
  platforms?: Partial<Record<PlatformKey, PlatformSpec>>;
  liveEnv?: string;
};

export type LaunchResult = {
  name: string;
  port: number;
  jsonUrl: string;
  label?: string;
  platform: PlatformKey;
  exe?: string;
};

export function loadTargetCatalog(root: string): TargetSpec[] {
  const raw = JSON.parse(readFileSync(join(root, 'scripts', 'targets.json'), 'utf8')) as {
    targets?: TargetSpec[];
  };
  const list = raw.targets ?? [];
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('scripts/targets.json 没有 targets 数组');
  }
  return list;
}

export function resolveTargetSpec(name: unknown, catalog: TargetSpec[]): TargetSpec {
  const key = asOptionalString(name)?.toLowerCase();
  if (!key) {
    throw new Error(`launch-target 需要 name（${catalog.map((t) => t.name).join(' / ')}）`);
  }
  const found = catalog.find((t) => t.name.toLowerCase() === key);
  if (!found) {
    throw new Error(`未知靶机 ${key}；可选: ${catalog.map((t) => t.name).join(' / ')}`);
  }
  return found;
}

/**
 * 按平台取分支。缺分支/平台不支持都抛错——静默回落到 win32 会拿一个 macOS 上
 * 根本不存在的路径去拉起，错误信息会比现在这句难懂得多。
 */
export function resolvePlatformSpec(spec: TargetSpec, platform: PlatformKey): PlatformSpec {
  const branch = spec.platforms?.[platform];
  if (branch) return branch;
  if (!spec.platforms) {
    throw new Error(`靶机 ${spec.name} 缺少 platforms 字段（需含 ${PLATFORM_KEYS.join(' / ')}）`);
  }
  throw new Error(
    `靶机 ${spec.name} 不支持平台 ${platform}；已配置: ${Object.keys(spec.platforms).join(' / ')}`,
  );
}

export type SpawnLaunch = (scriptPath: string, env: NodeJS.ProcessEnv) => Promise<string>;

/** Run the platform script with Node so no shell interpolates the executable path. */
const defaultSpawn: SpawnLaunch = (scriptPath, env) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [scriptPath, 'nopause'], {
    env,
    windowsHide: true,
  });
  let out = '';
  // stdout 只收启动脚本打印的端口行；诊断在 stderr，也收进来便于失败时定位。
  child.stdout?.on('data', (b: Buffer) => { out += b.toString('utf8'); });
  child.stderr?.on('data', (b: Buffer) => { out += b.toString('utf8'); });
  child.on('error', reject);
  child.on('close', (code) => {
    if (code !== 0) {
      reject(new Error(`启动脚本退出码 ${code}: ${out.slice(-800)}`));
      return;
    }
    resolve(out);
  });
});

/**
 * 跑 scripts/launch-target.mjs。优先用 stdout 里打印的端口（脚本可能因幽灵口 +1）。
 * 解析不到才用目录默认 / 调用方覆盖，绝不回退成写死的 9222。
 */
export async function runLaunchTarget(opts: LaunchOptions & {
  platform?: PlatformKey;
  spawnLaunch?: SpawnLaunch;
}): Promise<LaunchResult> {
  const o = opts ?? {};
  const catalog = o.catalog ?? loadTargetCatalog(o.root);
  const platform = o.platform ?? (process.platform as PlatformKey);
  // 手动入口也要等 CDP 与进程身份确认。显式注入的脚本启动器仍按目录参数调用。
  if (platform === 'win32' && !o.spawnLaunch) {
    return (await launchOwnedTarget({ ...o, catalog })).result;
  }
  const spec = resolveTargetSpec(o.name, catalog);
  const branch = resolvePlatformSpec(spec, platform);
  const override = asOptionalNumber(o.port);
  if (o.port != null && override === undefined) throw new Error('port 必须是整数');
  const intended = override ?? spec.port;
  if (!Number.isInteger(intended) || intended < 1 || intended > 65535) throw new Error('port 必须在 1–65535 之间');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ATG_NOPAUSE: '1',
    CDP_PORT: String(intended),
    ATG_PORT_MODE: override === undefined ? 'catalog' : 'explicit',
    ATG_TARGET_NAME: spec.name,
    // auto-detect 表示目录里没有写死路径，交给启动脚本按平台默认位置找。
    ...(branch.exe && branch.exe !== 'auto-detect' ? { ATG_TARGET_EXE: branch.exe } : {}),
  };
  const scriptPath = join(o.root, branch.launchScript);
  const spawnLaunch = o.spawnLaunch ?? defaultSpawn;
  const output = await spawnLaunch(scriptPath, env);
  const parsed = parseCdpPortFromLaunchOutput(output);
  if (override !== undefined && parsed !== undefined && parsed !== override) {
    throw new Error(`启动结果端口 ${parsed} 与指定端口 ${override} 不一致`);
  }
  const port = parsed ?? intended;
  if (!port) {
    throw new Error(`启动脚本未打印调试端口，且未提供 port（靶机 ${spec.name}）`);
  }
  return {
    name: spec.name,
    label: spec.label,
    port,
    jsonUrl: `http://localhost:${port}/json`,
    platform,
    ...(branch.exe && branch.exe !== 'auto-detect' ? { exe: branch.exe } : {}),
  };
}

export type OwnedTarget = { result: LaunchResult; pid: number; profile: string; stop(): Promise<boolean> };
export type LaunchOptions = {
  root: string;
  name?: unknown;
  port?: unknown;
  runtime?: TargetRuntime;
  timeoutMs?: number;
  catalog?: TargetSpec[];
  /** Let a manual launcher return to its caller while the verified desktop application stays open. */
  detached?: boolean;
};

export async function launchOwnedTarget(opts: LaunchOptions): Promise<OwnedTarget> {
  const trace = (phase: string) => { if (process.env.ATG_LAUNCH_DEBUG === '1') console.error(`[launch-target] ${phase} ${Date.now()}`); };
  const spec = resolveTargetSpec(opts.name, opts.catalog ?? loadTargetCatalog(opts.root));
  const { exe } = resolvePlatformSpec(spec, 'win32');
  const runtime = opts.runtime ?? windowsTargetRuntime;
  const override = asOptionalNumber(opts.port);
  if (opts.port !== undefined && opts.port !== null && override === undefined) throw new Error('port 必须是整数');
  trace('resolve'); const executable = await runtime.resolveExecutable({ ...spec, exe });
  trace('port'); const port = await runtime.freePort(override ?? spec.port, override !== undefined);
  const profile = await runtime.createProfile(spec.name);
  const child = runtime.spawn(executable, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], opts.detached ?? false);
  trace(`spawned ${child.pid} port ${port}`);
  let adopted: AdoptedBrowser | undefined;
  let direct = false;
  const stop = async (): Promise<boolean> => {
    // Keep both identities available for another stop attempt if the browser
    // did not exit. The launcher handle alone says nothing about its child.
    const browser = await adopted?.stopBrowser();
    if (browser === 'unconfirmed') return false;
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return browser === 'stopped';
    const exited = !direct && runtime.adoptBrowser
      ? await runtime.terminate(child, port, 'launcher-only')
      : await runtime.terminate(child, port);
    return exited && browser !== 'already-exited';
  };
  try {
    if (!child.pid) { await runtime.ready(child, port, opts.timeoutMs ?? 20_000); throw new Error('启动应用未返回进程号'); }
    trace('ready'); await runtime.ready(child, port, opts.timeoutMs ?? 20_000);
    trace('ownsPort');
    direct = await runtime.ownsPort(child.pid, port);
    if (!direct) {
      try { adopted = await runtime.adoptBrowser?.(child, port, profile); }
      catch (cause) { throw new Error(`无法核实 CDP 端口 ${port} 的进程身份`, { cause }); }
      if (!adopted) throw new Error(`CDP 端口 ${port} 的所有权不属于本次启动`);
    }
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('应用在就绪检查期间退出');
    if (opts.detached) child.unref?.();
    trace('returned');
    return {
      result: {
        name: spec.name, label: spec.label, port, platform: 'win32',
        ...(exe !== 'auto-detect' ? { exe } : {}),
        jsonUrl: `http://127.0.0.1:${port}/json`,
      },
      pid: adopted?.pid ?? child.pid, profile, stop,
    };
  } catch (error) {
    try {
      if (!await stop() && child.pid && child.exitCode === null && child.signalCode === null) {
        throw new Error(`未确认应用退出（端口 ${port}），请在重试前检查原实例`);
      }
    } catch (cleanup) {
      if (opts.detached) child.unref?.();
      throw new Error(`${error instanceof Error ? error.message : String(error)}；清理失败：${cleanup instanceof Error ? cleanup.message : String(cleanup)}`, { cause: error });
    }
    throw error;
  }
}
