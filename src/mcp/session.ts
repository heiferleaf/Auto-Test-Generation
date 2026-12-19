// Production MCP owns launch handles; all application control goes through the shared workbench.

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { InteractionEvent } from '../recorder/recorder';
import type { Script } from '../types/step';
import { launchOwnedTarget, runLaunchTarget, type OwnedTarget } from './launch-target';
import { startWorkbench, stopWorkbench, type WorkbenchHandle } from './workbench';
import WebSocket from 'ws';
import { RpcClient, type RpcSocket } from '../transport/rpc-client';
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
  let workbench: WorkbenchHandle | undefined;
  const recorded: InteractionEvent[] = [];

  let rpc: RpcClient | undefined;
  let starting: Promise<WorkbenchHandle> | undefined;
  const ensureWorkbench = async (): Promise<WorkbenchHandle> => {
    if (workbench) return workbench;
    if (options.workbenchUrl) return workbench = { url: options.workbenchUrl, reused: true };
    starting ??= startWorkbench({ root, cdpPort: lastPort });
    try { return workbench = await starting; } finally { starting = undefined; }
  };
  const getRpc = async () => {
    const handle = await ensureWorkbench();
    if (!rpc || rpc.isClosed) rpc = new RpcClient(httpToKernelWs(handle.url), { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    return rpc;
  };
  const inner = new WorkbenchAdapter(getRpc, () => lastPort);

  const deps: McpDeps & { dispose: () => Promise<void> } = {
    adapter: inner,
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
      const handle = await launchOwnedTarget(request);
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
      const stopped = await owned.stop();
      if (stopped) ownedTargets.delete(port);
      return { stopped, port };
    },
    async startWorkbench(opts) {
      if (!workbench && !opts?.port && !opts?.cdpPort) {
        const handle = await ensureWorkbench(); return { url: handle.url, reused: handle.reused };
      }
      if (workbench?.url && workbench.child && workbench.child.exitCode === null) {
        if (opts?.port && Number(new URL(workbench.url).port) !== opts.port) throw new Error('本会话已有工作台，请先停止再选择新端口');
        return { url: workbench.url, reused: false };
      }
      const selected = await startWorkbench({
        root,
        port: opts?.port,
        cdpPort: opts?.cdpPort ?? lastPort,
      });
      if (workbench?.url !== selected.url) { rpc?.close(); rpc = undefined; }
      workbench = selected;
      return { url: workbench.url, reused: workbench.reused };
    },
    async stopWorkbench() {
      rpc?.close(); rpc = undefined;
      const result = stopWorkbench(workbench);
      if (result.stopped) workbench = undefined;
      return result;
    },
    async loadScript(raw: unknown): Promise<Script> {
      const script = parseLoadScriptArg(raw);
      await (await getRpc()).call('loadScript', [script]);
      return script;
    },
    async dispose() {
      rpc?.close(); rpc = undefined;
      stopWorkbench(workbench);
    },
  };
  return deps;
}
