// Shared process and CDP identity checks for explicit Electron launches.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import WebSocket from 'ws';

const exec = promisify(execFile);
const spawnErrors = new WeakMap<ChildProcess, Error>();

/** Parse exact listening ports; this only verifies ownership and is never a source of kill targets. */
export function pidsListeningOnPort(netstatOut: string, port: number): number[] {
  const pids = new Set<number>();
  for (const line of netstatOut.split(/\r?\n/)) {
    if (!/LISTEN/i.test(line)) continue;
    const columns = line.trim().split(/\s+/);
    if (!columns[1]?.endsWith(`:${port}`)) continue;
    const pid = Number(columns[columns.length - 1]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

export async function tcpListeners(): Promise<string> {
  return (await exec('netstat.exe', ['-ano', '-p', 'tcp'], {
    windowsHide: true, timeout: 8000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
  })).stdout;
}

export async function listeningProcesses(port: number): Promise<number[]> {
  return pidsListeningOnPort(await tcpListeners(), port);
}

export async function chooseFreePort(port: number, explicit: boolean): Promise<number> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`非法调试端口 ${port}`);
  const listening = process.platform === 'win32' ? await tcpListeners() : '';
  for (let candidate = port; candidate <= Math.min(65535, explicit ? port : port + 256); candidate++) {
    // A Windows ghost listener may still allow a bind; never launch into an existing listener.
    if (pidsListeningOnPort(listening, candidate).length) continue;
    const free = await new Promise<boolean>((resolve, reject) => {
      const server = createServer();
      server.once('error', (error: NodeJS.ErrnoException) => ['EADDRINUSE', 'EACCES'].includes(error.code ?? '') ? resolve(false) : reject(error));
      server.listen(candidate, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (free) return candidate;
  }
  throw new Error(`调试端口 ${port} 已占用，未启动应用`);
}

export function requireRunningLauncher(child: ChildProcess): void {
  const spawnError = spawnErrors.get(child);
  if (spawnError) throw spawnError;
  if (child.exitCode === null && child.signalCode === null) return;
  const reason = `应用在 CDP 就绪前退出（${child.exitCode ?? child.signalCode}）`;
  if (child.exitCode === 0) {
    throw new Error(reason + '。本次未接入应用。若已有实例开启了调试端口，可用 app.connect 连接实际端口；否则请先保存工作、完整退出应用（包括系统托盘）后重试。');
  }
  throw new Error(reason);
}

export class TargetReadinessTimeout extends Error {}

export async function waitForTargetReady(child: ChildProcess, port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  let ready = false;
  while (Date.now() < deadline) {
    requireRunningLauncher(child);
    try {
      const get = async (path: string) => {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(Math.max(1, Math.min(800, deadline - Date.now()))) });
        if (!response.ok) throw new Error(`CDP ${path}: HTTP ${response.status}`);
        return response.json();
      };
      const version = await get('/json/version') as { webSocketDebuggerUrl?: unknown };
      const targets: unknown = await get('/json');
      ready = typeof version.webSocketDebuggerUrl === 'string' && Array.isArray(targets) && targets.some(t => ['page', 'webview'].includes(t?.type) && typeof t?.webSocketDebuggerUrl === 'string');
      if (ready) break;
      lastError = new Error('CDP 尚无可操作 target');
    } catch (error) { lastError = error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  // A single-instance launcher can exit while the final HTTP request is pending.
  requireRunningLauncher(child);
  if (!ready) throw new TargetReadinessTimeout(`等待 CDP ${port} 就绪超时（${timeoutMs}ms）`, { cause: lastError });
}

export function spawnTargetProcess(executable: string, args: string[], detached = false): ChildProcess {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  // An explicit GUI target must choose its own initial window state. SW_HIDE
  // leaves some Electron apps attached to CDP but unable to process a click.
  const desktopTarget = args.some(arg => arg.startsWith('--remote-debugging-port='));
  const launchArgs = desktopTarget && process.platform === 'win32' && !args.includes('--disable-backgrounding-occluded-windows')
    ? [...args, '--disable-backgrounding-occluded-windows'] : args;
  const child = spawn(executable, launchArgs, { env, detached, stdio: 'ignore', windowsHide: !desktopTarget, shell: false });
  child.on('error', error => spawnErrors.set(child, error));
  return child;
}

async function readBrowserEndpoint(port: number): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
  if (!response.ok) throw new Error(`CDP version: HTTP ${response.status}`);
  const data = await response.json() as { webSocketDebuggerUrl?: string };
  if (!data.webSocketDebuggerUrl) throw new Error('CDP 缺少 browser WebSocket 地址');
  return data.webSocketDebuggerUrl;
}

/** Constrain discovery to the requested local port. Ownership is checked on the command socket. */
export async function localBrowserEndpoint(port: number): Promise<string | undefined> {
  const endpoint = await readBrowserEndpoint(port);
  const url = new URL(endpoint);
  if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || Number(url.port || 80) !== port || url.username || url.password) return;
  return endpoint;
}

/** Keep the verified WebSocket URL so attaching does not rediscover a different browser by port. */
export async function ownedBrowserEndpoint(pid: number, port: number): Promise<string | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid owned process id');
  const endpoint = await localBrowserEndpoint(port);
  if (!endpoint) return;
  const info = await sendBrowserCommand(endpoint, 'SystemInfo.getProcessInfo', { pid });
  return info ? endpoint : undefined;
}

export async function browserCommand(port: number, method: string): Promise<unknown> {
  return sendBrowserCommand(await readBrowserEndpoint(port), method);
}

/** One bounded read/close CDP command; no input action is retried. */
export function sendBrowserCommand(
  endpoint: string, method: string, owner?: { pid: number; confirm?: () => Promise<boolean> },
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint, { handshakeTimeout: 1500 });
    const identity = 'SystemInfo.getProcessInfo';
    let expected = 1;
    let settled = false;
    const finish = (error?: Error, result?: unknown) => {
      if (settled) return; settled = true; clearTimeout(timer); socket.terminate();
      if (error) reject(error); else resolve(result);
    };
    const timeout = () => finish(new Error(`CDP ${method} 超时`));
    let timer = setTimeout(timeout, 2000);
    socket.on('open', () => socket.send(JSON.stringify({ id: 1, method: owner ? identity : method })));
    socket.on('error', error => finish(error));
    socket.on('close', () => finish(new Error(`CDP ${method} 连接关闭`)));
    socket.on('message', async raw => {
      try {
        const message = JSON.parse(String(raw));
        if (settled || !expected || message.id !== expected) return;
        if (message.error) return finish(new Error(message.error.message));
        if (owner && expected === 1) {
          const entries = message.result?.processInfo;
          const browsers = Array.isArray(entries) && entries.filter(entry => entry?.type === 'browser');
          if (!browsers || browsers.length !== 1 || browsers[0].id !== owner.pid) return finish();
          if (method !== identity) {
            // Pin this socket across the OS identity check. Reconnecting by URL
            // after the check could send Browser.close to a replacement listener.
            expected = 0;
            clearTimeout(timer);
            timer = setTimeout(timeout, 13_000);
            if (!await owner.confirm?.() || settled) return finish();
            clearTimeout(timer);
            timer = setTimeout(timeout, 2000);
            expected = 2;
            socket.send(JSON.stringify({ id: 2, method }));
            return;
          }
        }
        finish(undefined, message.result);
      } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    });
  });
}
