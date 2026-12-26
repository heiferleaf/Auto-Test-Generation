// 拉起 / 停止测试步骤中台（npm run ui → src/ui/serve.ts）。
// 子进程 stdout 必须 pipe：MCP 自己的 stdout 专给 JSON-RPC，不能被工作台日志污染。

import { spawn, type ChildProcess } from 'node:child_process';
import { get } from 'node:http';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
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

/** Failed launches have no usable address, but the session still owns the child. */
export class PendingWorkbenchCleanup extends Error {
  constructor(message: string, readonly handle: WorkbenchHandle) {
    super(message);
  }
}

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

export class WorkbenchExitedDuringStart extends Error {}

function collectStartup(child: ChildProcess) {
  let diagnostics = '';
  let partial = '';
  let ready: { url: string; sessionId: string } | undefined;
  const decoder = new StringDecoder('utf8');
  const record = (text: string) => { diagnostics = (diagnostics + text).slice(-800); };
  child.stderr?.on('data', (chunk: Buffer) => record(chunk.toString('utf8')));
  child.stdout?.on('data', (chunk: Buffer) => {
    if (ready) return;
    const text = decoder.write(chunk);
    record(text);
    // Bind the first complete ready line to this child, never to a URL in diagnostics.
    const lines = (partial + text).split(/\r?\n/);
    partial = lines.pop()!.slice(-1024);
    for (const line of lines) {
      const match = /^可视化蒙版面板已启动: +(http:\/\/localhost:\d{1,5}\/?)[ \t]+sessionId=([\w-]+)(?:\s|$)/.exec(line);
      if (!match) continue;
      const url = parseWorkbenchUrl(match[1]);
      if (url) { ready = { url: url + '/', sessionId: match[2] }; break; }
    }
  });
  return { ready: () => ready, diagnostics: () => diagnostics };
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
  const startup = collectStartup(child);
  const deadline = Date.now() + (opts.waitMs ?? 20_000);

  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    if (child.exitCode != null || child.signalCode != null) {
      throw new WorkbenchExitedDuringStart(`工作台进程已退出（${child.exitCode ?? child.signalCode}）: ${startup.diagnostics()}`);
    }
    const ready = startup.ready();
    if (ready) {
      const port = Number(new URL(ready.url).port || 80);
      known.set(port, ready.sessionId);
      return { ...ready, child, reused: false, check: availability(ready.url) };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const pending = { child, url: '' };
  const result = await stopWorkbench(pending);
  if (!result.stopped) {
    throw new PendingWorkbenchCleanup('工作台启动超时且退出未确认，请先调用 workbench.stop 再重新启动', pending);
  }
  throw new Error(`工作台未在超时内打印 URL。输出: ${startup.diagnostics()}`);
}

type StopReceipt = { stopped: boolean; url?: string; reused?: boolean };

export async function stopWorkbench(
  handle: WorkbenchHandle | undefined, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM',
): Promise<StopReceipt> {
  if (!handle) return { stopped: false };
  if (handle.reused || !handle.child) {
    return { stopped: false, url: handle.url, reused: true };
  }
  const { child, url } = handle;
  const exited = () => child.exitCode != null || child.signalCode != null;
  if (exited()) return { stopped: true, url };

  // A successfully sent signal is not an exit receipt. Listen before signalling,
  // and use only the retained child handle, even when the port has a new owner.
  return new Promise(resolve => {
    const finish = (stopped: boolean) => {
      clearTimeout(deadline);
      child.off('exit', onExit);
      child.off('error', onError);
      resolve({ stopped, url });
    };
    const onExit = () => finish(true);
    const onError = () => finish(exited());
    const deadline = setTimeout(onError, 2000);
    child.once('exit', onExit);
    child.once('error', onError);
    try {
      if (!child.kill(signal)) onError();
    } catch {
      onError();
    }
  });
}
