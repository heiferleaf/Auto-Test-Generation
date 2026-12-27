// Production MCP owns launch handles; all application control goes through the shared workbench.

import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { InteractionEvent } from '../recorder/recorder';
import type { Script } from '../types/step';
import { launchOwnedTarget, runLaunchTarget, type OwnedTarget } from './launch-target';
import { discoverWindowsApps } from './windows-discovery';
import { PendingWorkbenchCleanup, WorkbenchExitedDuringStart, startWorkbench, stopWorkbench, type WorkbenchHandle } from './workbench';
import WebSocket from 'ws';
import { RpcClient, type RpcSocket } from '../transport/rpc-client';
import { WORKBENCH_MESSAGE_BYTES } from '../session/transfer-limit';
import { WorkbenchAdapter } from './workbench-adapter';
import { httpToKernelWs } from './bridge-rpc';
import { parseLoadScriptArg } from '../ui/bridge-server';
import type { McpDeps } from './dispatch';

const here = dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = join(here, '..', '..');

// Preserve the existing read-only helper export for callers.
export { pidsListeningOnPort } from './target-process';

export function createLiveSession(root = PROJECT_ROOT, options: { workbenchUrl?: string } = {}): McpDeps & { dispose: () => Promise<void> } {
  let lastPort: number | undefined;
  const ownedTargets = new Map<number, OwnedTarget>();
  const stopping = new WeakMap<OwnedTarget, Promise<boolean>>();
  let workbench: WorkbenchHandle | undefined;
  const recorded: InteractionEvent[] = [];

  let rpc: RpcClient | undefined;
  let openingSocket: RpcClient | undefined;
  const closeRpc = () => {
    rpc?.close();
    rpc = undefined;
    openingSocket?.close();
    openingSocket = undefined;
  };
  let starting: Promise<WorkbenchHandle> | undefined;
  // Concurrent implicit calls may share the default startup. An explicit selection
  // must not adopt a request that was still reading a file with no destination.
  let selectionRevision = 0;
  let disposal: Promise<void> | undefined;
  let stoppingWorkbench: ReturnType<typeof stopWorkbench> | undefined;
  let cleanupOnly = false;
  let disposed = false;
  // After an unexpected loss, an implicit RPC must not deliver a script to a different session.
  let needsSelection = false;
  const loseWorkbench = () => {
    closeRpc();
    workbench = undefined;
    cleanupOnly = false;
    needsSelection = true;
  };
  const requireLive = () => {
    if (disposed) throw new Error('MCP 会话已关闭');
    if (stoppingWorkbench) throw new Error('工作台正在停止，未发送请求。请等待停止结果后再连接');
  };
  const stopCurrent = (signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') => {
    if (stoppingWorkbench) return stoppingWorkbench;
    const selected = workbench;
    if (!selected || selected.reused) return stopWorkbench(selected);
    closeRpc();
    stoppingWorkbench = stopWorkbench(selected, signal)
      .then(result => {
        if (result.stopped && workbench === selected) loseWorkbench();
        return result;
      })
      .finally(() => { stoppingWorkbench = undefined; });
    return stoppingWorkbench;
  };
  const openWorkbench = async (opts: Parameters<typeof startWorkbench>[0]): Promise<WorkbenchHandle> => {
    requireLive();
    const selected = await startWorkbench(opts);
    // Disposal waits for this acquisition and reclaims any late child itself.
    if (disposed) {
      if (!selected.reused) workbench = selected;
      requireLive();
    }
    // An upgraded socket to A can outlive the HTTP listener when B takes its address.
    if (workbench?.reused && selected.reused && selected.url === workbench.url &&
        selected.sessionId && selected.sessionId === workbench.sessionId) return workbench;
    closeRpc();
    needsSelection = false;
    return workbench = selected;
  };
  const ensureWorkbench = async (opts?: { port?: number; cdpPort?: number }): Promise<WorkbenchHandle> => {
    requireLive();
    const requested = opts?.port;
    const portOf = (handle: WorkbenchHandle) => Number(new URL(handle.url).port || 80);
    const conflicts = (handle: WorkbenchHandle) => !!requested && portOf(handle) !== requested;
    if (!starting) {
      const child = workbench?.child;
      // Windows can release a crashed process and its port before Node emits 'exit'.
      let gone = !!child && (child.exitCode !== null || child.signalCode != null);
      if (!gone && opts && child?.pid && workbench?.check) {
        try { process.kill(child.pid, 0); } // Existence only. Never signal a PID to stop a workbench.
        catch (error) { gone = (error as NodeJS.ErrnoException).code === 'ESRCH'; }
      }
      if (gone) loseWorkbench();
      if (cleanupOnly) throw new Error('上一次启动的工作台退出未确认，请先调用 workbench.stop');
      if (needsSelection && !opts) throw new Error('工作台会话已失联，请显式调用 workbench.start 后再继续');
      if (!workbench && !requested && !opts?.cdpPort && options.workbenchUrl) {
        workbench = { url: options.workbenchUrl, reused: true };
      }
      const recheck = workbench?.reused && opts !== undefined && workbench.url !== options.workbenchUrl;
      if (workbench && !conflicts(workbench) && !recheck) return workbench;
      if (workbench && !workbench.reused) throw new Error('本会话已有工作台，请先停止再选择新端口');
      // Another session owns a borrowed endpoint. It may have exited and lost its port.
      const port = requested ?? (workbench ? portOf(workbench) : undefined);
      const sameBorrowedPort = recheck && workbench && !conflicts(workbench);
      // Explicit starts and the first RPC must not race to replace the same owned handle.
      if (opts) selectionRevision++;
      starting = openWorkbench({ root, port, cdpPort: opts?.cdpPort ?? lastPort })
        .catch(error => {
          if (error instanceof PendingWorkbenchCleanup) {
            closeRpc();
            workbench = error.handle;
            cleanupOnly = true;
          } else if (error instanceof WorkbenchExitedDuringStart || (sameBorrowedPort && workbench?.reused)) loseWorkbench();
          throw error;
        })
        .finally(() => { starting = undefined; });
    }
    const selected = await starting;
    requireLive();
    if (workbench !== selected) throw new Error('工作台已停止或已切换，请重新连接');
    if (conflicts(selected)) throw new Error('本会话已有工作台，请先停止再选择新端口');
    return selected;
  };
  const assertCurrent = (handle: WorkbenchHandle) => {
    requireLive();
    if (workbench !== handle) throw new Error('工作台已停止或已切换，请重新连接');
    if (handle.child?.exitCode != null || handle.child?.signalCode != null) {
      loseWorkbench();
      throw new Error('工作台进程已退出，未发送请求。请通过 workbench.start 重新选择');
    }
  };
  // One connector per handle. Do not publish a socket to other requests until it is verified.
  const connecting = new WeakMap<WorkbenchHandle, Promise<RpcClient>>();
  const connectWorkbench = async (handle: WorkbenchHandle) => {
    const identity = await handle.check?.();
    if (handle.check && !identity) throw new Error('工作台端口不可用或服务身份已更换，未发送请求');
    if (handle.reused && handle.check && rpc?.isClosed && !identity?.sessionId) {
      throw new Error('旧工作台连接已断开，无法核实原会话，请通过 workbench.start 重新选择');
    }
    assertCurrent(handle);
    const candidate = new RpcClient(httpToKernelWs(handle.url), {
      createSocket: url => new WebSocket(url, { headers: { 'x-atg-session-view': 'connection' } }) as unknown as RpcSocket,
      validateRequest(method, payload) {
        if (Buffer.byteLength(payload) <= WORKBENCH_MESSAGE_BYTES) return;
        throw new Error(method === 'previewScript'
          ? '预览脚本超过传输上限，请从工作台离线查看页打开本地文件'
          : '请求超过工作台传输上限，未发送。执行带图稿请直接传文件 path');
      },
    });
    openingSocket = candidate;
    try {
      // A server may hand its port to another process between /health and the WS upgrade.
      if (identity) {
        const state = await candidate.call<{ sessionId?: string }>('session.state', [], 3000);
        if (state?.sessionId !== identity.sessionId) throw new Error('工作台会话身份已更换，请重新连接');
      }
      assertCurrent(handle);
      return rpc = candidate;
    } catch (error) {
      candidate.close();
      throw error;
    } finally {
      if (openingSocket === candidate) openingSocket = undefined;
    }
  };
  // Reading a script from disk may yield to a concurrent workbench.start. A request
  // that began on A must never send the document to B, even before its first RPC.
  const requests = new AsyncLocalStorage<{
    initial?: WorkbenchHandle | Promise<WorkbenchHandle>;
    revision: number;
    connection: object;
    connectionGeneration?: number;
    selected?: Promise<WorkbenchHandle>;
    client?: Promise<RpcClient>;
  }>();
  const requestWorkbench = () => {
    const scope = requests.getStore();
    if (!scope) return ensureWorkbench();
    return scope.selected ??= (async () => {
      if (!scope.initial && scope.revision !== selectionRevision) throw new Error('工作台已切换，未发送请求');
      const initial = scope.initial && await scope.initial;
      if (initial) assertCurrent(initial);
      const handle = await ensureWorkbench();
      if (initial && initial !== handle) throw new Error('工作台已切换，未发送请求');
      return handle;
    })();
  };
  const resolveRpc = async () => {
    const handle = await requestWorkbench();
    assertCurrent(handle);
    if (rpc && !rpc.isClosed) return rpc;
    let pending = connecting.get(handle);
    if (!pending) {
      pending = connectWorkbench(handle).finally(() => connecting.delete(handle));
      connecting.set(handle, pending);
    }
    return pending;
  };
  // A tool may read state, wait for a port, then write. Never reacquire a
  // replacement endpoint halfway through that sequence, even after a stop.
  const getRpc = () => {
    const request = requests.getStore();
    if (!request) return resolveRpc();
    return request.client ??= resolveRpc();
  };
  const inner = new WorkbenchAdapter(getRpc, () => lastPort, () => requests.getStore());

  const deps: McpDeps & { dispose: () => Promise<void> } = {
    adapter: inner,
    withWorkbenchRequest: call => requests.run({
      initial: workbench ?? starting, revision: selectionRevision, connection: inner.currentConnection,
    }, call),
    async observeFileDestination() {
      // A borrowed workbench may already be connected by another client. Subscribe
      // before yielding to file I/O, without launching anything for a missing file.
      const request = requests.getStore();
      if (!request || starting || (!workbench && !options.workbenchUrl)) return false;
      const generation = await inner.observeConnection();
      // An older workbench cannot reject a stale file when its connection
      // notification is still in flight. Only file playback needs this protocol.
      if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) {
        throw new Error('无法核实被测软件连接，未执行操作。请更新并重启工作台后再按文件运行');
      }
      request.connectionGeneration = generation;
      request.connection = inner.currentConnection;
      return true;
    },
    discoverApp: name => discoverWindowsApps(root, name),
    executeWithTrace: (script, fromStepId) => inner.executeWithTrace(script, fromStepId),
    executeScript: (script, fromStepId, kind, includeProgress) => inner.execute(script, fromStepId, kind, includeProgress),
    recorded,
    async launchTarget(opts) {
      const request = { root, name: opts.name, port: opts.port };
      if (process.platform !== 'win32') {
        // The platform script reports a ready endpoint, but no handle authorizing process termination.
        const result = await runLaunchTarget(request);
        lastPort = result.port;
        return result;
      }
      // On Windows a child in Node's default job can be killed on stdio EOF.
      // Keep its explicit stop handle, but allow the user to keep using the application.
      const handle = await launchOwnedTarget({ ...request, detached: true });
      const result = handle.result;
      ownedTargets.set(result.port, handle);
      lastPort = result.port;
      return result;
    },
    async stopTarget(opts) {
      const port = opts?.port ?? lastPort;
      if (!port) return { stopped: false };
      const owned = ownedTargets.get(port);
      if (!owned) throw new Error(`端口 ${port} 没有属于当前会话的启动记录，拒绝停止应用`);
      // The port can be reused while the old process is still exiting.
      let pending = stopping.get(owned);
      if (!pending) {
        pending = owned.stop().then(stopped => {
          if (stopped && ownedTargets.get(port) === owned) ownedTargets.delete(port);
          return stopped;
        }).finally(() => stopping.delete(owned));
        stopping.set(owned, pending);
      }
      return { stopped: await pending, port };
    },
    async startWorkbench(opts) {
      const selected = await ensureWorkbench(opts ?? {});
      // A server can stop responding before Node delivers the child exit notification.
      if (!selected.reused && selected.check && !await selected.check()) {
        throw new Error('工作台端口已被占用或服务身份未确认，请核实服务后重新启动');
      }
      assertCurrent(selected);
      return { url: selected.url, reused: selected.reused };
    },
    async stopWorkbench() {
      if (starting) throw new Error('工作台正在启动，请等待启动完成后再停止');
      return stopCurrent();
    },
    async loadScript(raw: unknown): Promise<Script> {
      const script = parseLoadScriptArg(raw);
      await inner.loadScript(script);
      return script;
    },
    async previewScript(script) {
      const selected = await requestWorkbench();
      assertCurrent(selected);
      const url = new URL('/?preview=1', selected.url);
      if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password) {
        throw new Error('离线预览需要本机工作台地址');
      }
      url.hash = await inner.previewScript(script);
      // The original WebSocket can outlive the HTTP listener serving the preview.
      if (selected.check && !await selected.check()) throw new Error('预览工作台已失联或更换，请重新选择工作台');
      assertCurrent(selected);
      return url.href;
    },
    async exportRun(runId) {
      if (!workbench && !starting && !options.workbenchUrl) {
        throw new Error('尚未选择工作台，请在完成这次运行的工作台导出');
      }
      return inner.exportRun(runId);
    },
    dispose() {
      if (disposal) return disposal;
      disposed = true;
      closeRpc();
      disposal = (async () => {
        if (starting) await starting.catch(() => undefined);
        if (!workbench || workbench.reused) {
          workbench = undefined;
          return;
        }
        // Only EOF permits escalation, and only on the original owned child.
        const owned = workbench;
        // A stop retried by the owner can already be in flight after a failed launch.
        // Await that precise signal before deciding whether to escalate.
        const result = await (stoppingWorkbench ?? (cleanupOnly ? undefined : stopCurrent()));
        if (!result?.stopped && workbench === owned && !(await stopCurrent('SIGKILL')).stopped) {
          process.stderr.write('工作台进程退出仍未确认，保留原句柄以便重新清理。\n');
          // A failing OS stop must not keep the stdio server alive indefinitely.
          owned.child?.unref();
          for (const pipe of [owned.child?.stdout, owned.child?.stderr]) {
            if (pipe && 'unref' in pipe && typeof pipe.unref === 'function') pipe.unref();
          }
        }
      })().finally(() => { if (workbench && !workbench.reused) disposal = undefined; });
      return disposal;
    },
  };
  return deps;
}
