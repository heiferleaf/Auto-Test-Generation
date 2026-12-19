// 拉起 / 停止测试步骤中台（npm run ui → src/ui/serve.ts）。
// 子进程 stdout 必须 pipe：MCP 自己的 stdout 专给 JSON-RPC，不能被工作台日志污染。

import { spawn, type ChildProcess } from 'node:child_process';
import { createConnection } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parseWorkbenchUrl } from './parse-output';
import { asOptionalNumber } from './json-args';

export type WorkbenchHandle = {
  url: string;
  child?: ChildProcess;
  reused?: boolean;
};

export type StartWorkbenchOpts = {
  root: string;
  port?: unknown;
  cdpPort?: unknown;
  /** 探测已在听的工作台；测试可注入。 */
  probe?: (port: number) => Promise<boolean>;
  spawnUi?: (cmd: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  waitMs?: number;
};

async function defaultProbe(port: number): Promise<boolean> {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 1500);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: ac.signal });
      if (!res.ok) return false;
      const identity = await res.json() as { service?: unknown; protocol?: unknown };
      return identity.service === 'electron-auto-test' && identity.protocol === 1;
    } finally { clearTimeout(t); }
  } catch {
    return false;
  }
}

async function portOccupied(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const done = (occupied: boolean) => { socket.destroy(); resolve(occupied); };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(500, () => done(true)); // An unconfirmed listener must not trigger another launch.
  });
}

export async function findExistingWorkbench(
  probe: (port: number) => Promise<boolean> = defaultProbe,
  from = 5173,
  to = 5183,
): Promise<string | undefined> {
  const ports = Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
  const results = await Promise.all(ports.map(port => probe(port)));
  const index = results.findIndex(Boolean);
  return index < 0 ? undefined : `http://localhost:${ports[index]}/`;
}

function collectText(child: ChildProcess): { get: () => string } {
  let out = '';
  child.stdout?.on('data', (b: Buffer) => { out += b.toString('utf8'); });
  child.stderr?.on('data', (b: Buffer) => { out += b.toString('utf8'); });
  return { get: () => out };
}

export async function startWorkbench(opts: StartWorkbenchOpts): Promise<WorkbenchHandle> {
  const probe = opts.probe ?? defaultProbe;
  const requested = asOptionalNumber(opts.port);
  const existing = await findExistingWorkbench(probe, requested ?? 5173, requested ?? 5183);
  if (existing) {
    return { url: existing, reused: true };
  }

  const uiPort = asOptionalNumber(opts.port);
  if (await portOccupied(uiPort ?? 5173)) throw new Error(`工作台端口 ${uiPort ?? 5173} 已占用，服务身份未确认；请核实服务或指定其他端口`);
  const cdpPort = asOptionalNumber(opts.cdpPort);
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (uiPort) env.UI_PORT = String(uiPort);
  if (cdpPort) env.CDP_PORT = String(cdpPort);

  const spawnUi = opts.spawnUi ?? ((cmd, args, e) => spawn(cmd, args, {
    cwd: opts.root,
    env: e,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  }));

  const require = createRequire(join(opts.root, 'package.json'));
  const child = spawnUi(process.execPath, [require.resolve('tsx/cli'), join(opts.root, 'src/ui/serve.ts')], env);
  let spawnError: Error | undefined;
  child.once('error', error => { spawnError = error; });
  const buf = collectText(child);
  const deadline = Date.now() + (opts.waitMs ?? 20_000);

  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    const url = parseWorkbenchUrl(buf.get());
    if (url) return { url: url.endsWith('/') ? url : `${url}/`, child, reused: false };
    if (child.exitCode !== null) {
      throw new Error(`工作台进程已退出（${child.exitCode}）: ${buf.get().slice(-800)}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  stopWorkbench({ child, url: '' });
  throw new Error(`工作台未在超时内打印 URL。输出: ${buf.get().slice(-800)}`);
}

export function stopWorkbench(handle: WorkbenchHandle | undefined): { stopped: boolean; url?: string; reused?: boolean } {
  if (!handle) return { stopped: false };
  if (handle.reused || !handle.child) {
    return { stopped: false, url: handle.url, reused: true };
  }
  try {
    if (handle.child.exitCode !== null) return { stopped: true, url: handle.url };
    // Windows uses spawn's retained handle. Node's job closes its non-detached children on exit.
    return { stopped: handle.child.kill(), url: handle.url };
  } catch {
    return { stopped: false, url: handle.url };
  }
}
