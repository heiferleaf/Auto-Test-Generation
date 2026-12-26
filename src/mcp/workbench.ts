// 拉起 / 停止测试步骤中台（npm run ui → src/ui/serve.ts）。
// 子进程 stdout 必须 pipe：MCP 自己的 stdout 专给 JSON-RPC，不能被工作台日志污染。

import { spawn, type ChildProcess } from 'node:child_process';
import { get } from 'node:http';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { parseWorkbenchUrl } from './parse-output';
import { asOptionalNumber } from './json-args';

export type WorkbenchHandle = {
  url: string;
  child?: ChildProcess;
  reused?: boolean;
  /** Recheck the actual endpoint before an explicit restart or a new RPC connection. */
  check?: () => Promise<WorkbenchIdentity | undefined>;
  sessionId?: string;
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

type WorkbenchIdentity = { sessionId?: string };

// The loopback endpoint is selected by its own response. Node HTTP neither follows
// redirects nor rejects otherwise valid TCP ports based on browser fetch policy.
function readHealth(port: number): Promise<WorkbenchIdentity | undefined> {
  return new Promise(resolve => {
    const request = get({ host: '127.0.0.1', port, path: '/health', agent: false }, response => {
      if (response.statusCode !== 200) { response.destroy(); resolve(undefined); return; }
      let data = '';
      response.setEncoding('utf8');
      response.on('error', () => resolve(undefined));
      response.on('data', chunk => {
        data += chunk;
        // A different local service might stream an entire page at this address.
        if (data.length > 16_384) { response.destroy(); resolve(undefined); }
      });
      response.on('end', () => {
        try {
          const identity = JSON.parse(data);
          if (identity?.service === 'electron-auto-test' && identity.protocol === 1 &&
              (identity.sessionId === undefined || typeof identity.sessionId === 'string' && identity.sessionId)) {
            resolve({ sessionId: identity.sessionId });
            return;
          }
        } catch { /* A non-JSON service cannot be reused. */ }
        resolve(undefined);
      });
    });
    const timer = setTimeout(() => { request.destroy(); resolve(undefined); }, 1500);
    request.once('error', () => resolve(undefined));
    request.once('upgrade', (_, socket) => { socket.destroy(); resolve(undefined); });
    request.once('close', () => { clearTimeout(timer); resolve(undefined); });
  });
}

async function defaultProbe(port: number): Promise<boolean> {
  return !!await readHealth(port);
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
  const requested = asOptionalNumber(opts.port);
  // Keep the chosen identity across reconnects. An explicit new start performs a fresh discovery.
  const known = new Map<number, string | undefined>();
  const inspect = async (port: number): Promise<WorkbenchIdentity | undefined> => {
    if (opts.probe) return await opts.probe(port) ? {} : undefined;
    const identity = await readHealth(port);
    if (known.has(port) && known.get(port) !== identity?.sessionId) return;
    // An explicitly selected legacy endpoint without an ID is distinct from an unprobed port.
    if (identity) known.set(port, identity.sessionId);
    return identity;
  };
  const availability = (url: string) => {
    const port = Number(new URL(url).port || 80);
    return () => inspect(port);
  };
  const existing = await findExistingWorkbench(async port => !!await inspect(port), requested ?? 5173, requested ?? 5183);
  if (existing) {
    const port = Number(new URL(existing).port || 80);
    return { url: existing, reused: true, sessionId: known.get(port), check: availability(existing) };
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

  // Keep the server's own handle. A CLI wrapper can outlive a crashed server and its port.
  const child = spawnUi(process.execPath, ['--import', 'tsx', join(opts.root, 'src/ui/serve.ts')], env);
  let spawnError: Error | undefined;
  child.once('error', error => { spawnError = error; });
  const buf = collectText(child);
  const deadline = Date.now() + (opts.waitMs ?? 20_000);

  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    const url = parseWorkbenchUrl(buf.get());
    if (url) return { url: url.endsWith('/') ? url : `${url}/`, child, reused: false, check: availability(url) };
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
