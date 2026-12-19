import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import WebSocket from 'ws';
import { chromium } from 'playwright';
import { expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { launchOwnedTarget, type OwnedTarget } from '../src/mcp/launch-target';
import { WorkbenchAdapter } from '../src/mcp/workbench-adapter';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { SessionSnapshot } from '../src/session/shared-state';

const enabled = process.env.INDEPENDENT_CONNECTION_LIVE === '1';
type State = SessionSnapshot & { connectedPort?: number };

it.runIf(enabled)('real owned Electron A closes for both clients while independently launched B remains untouched', async () => {
  if (process.platform !== 'win32') throw new Error('This owned Electron acceptance currently requires Windows');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const evidence: Record<string, unknown> = { startedAt: new Date().toISOString(), application: 'vscode', actionsDispatched: 0, outcome: 'running' };
  const adapter = new PlaywrightCdpAdapter(); const server = createServer(); const bridge = attachKernelBridge(server, 9222, adapter);
  const owned: OwnedTarget[] = []; const clients: RpcClient[] = []; const snapshots: State[][] = [];
  let restoreConnect: (() => void) | undefined;
  try {
    const a = await launchOwnedTarget({ root, name: 'vscode' }); owned.push(a);
    evidence.a = { port: a.result.port, pid: a.pid, profile: a.profile };
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/kernel-ws`;
    for (let index = 0; index < 2; index++) {
      const rpc = new RpcClient(address, { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
      const states: State[] = []; rpc.on('session-state', value => states.push(value as State)); clients.push(rpc); snapshots.push(states);
    }
    const cdpConnect = vi.spyOn(chromium, 'connectOverCDP'); restoreConnect = () => cdpConnect.mockRestore();
    await clients[0].call('connect', [{ port: a.result.port }]);
    const b = await launchOwnedTarget({ root, name: 'vscode' }); owned.push(b);
    evidence.b = { port: b.result.port, pid: b.pid, profile: b.profile };
    expect(b.result.port).not.toBe(a.result.port);
    const mcp = new WorkbenchAdapter(async () => clients[0], () => b.result.port);
    await mcp.connect();
    for (const client of clients) {
      const state = await client.call<State>('session.state');
      expect(state.connected).toBe(true); expect(state.connectedPort).toBe(a.result.port); expect(state.targets.length).toBeGreaterThan(0);
    }
    evidence.beforeClose = await clients[1].call('session.state');
    expect(await a.stop()).toBe(true);
    await vi.waitFor(() => {
      for (const states of snapshots) { const last = states.at(-1); expect(last?.connected).toBe(false); expect(last?.targets).toEqual([]); expect(last?.connectedPort).toBeUndefined(); }
    }, { timeout: 10_000 });
    evidence.afterClose = await clients[1].call('session.state');
    const bResponse = await fetch(b.result.jsonUrl); const bTargets = await bResponse.json();
    expect(bResponse.ok).toBe(true); expect(Array.isArray(bTargets) && bTargets.length > 0).toBe(true);
    expect(cdpConnect).toHaveBeenCalledTimes(1); evidence.cdpConnectCalls = cdpConnect.mock.calls.map(call => call[0]);
    evidence.bRemainedReachable = true; evidence.outcome = 'passed';
  } catch (error) {
    evidence.outcome = 'failed'; evidence.error = error instanceof Error ? error.stack : String(error); throw error;
  } finally {
    restoreConnect?.(); for (const client of clients) client.close();
    await bridge.close(); await new Promise<void>(resolve => server.close(() => resolve()));
    await adapter.disconnect().catch(() => {});
    const cleanup: unknown[] = [];
    for (const target of [...owned].reverse()) { try { cleanup.push({ port: target.result.port, stopped: await target.stop() }); } catch (error) { cleanup.push({ port: target.result.port, error: String(error) }); } }
    evidence.cleanup = cleanup; evidence.finishedAt = new Date().toISOString();
    const report = join(root, 'test', 'reports', 'independent-connection-live-result.json'); mkdirSync(join(root, 'test', 'reports'), { recursive: true }); writeFileSync(report, JSON.stringify(evidence, null, 2), 'utf8');
  }
}, 120_000);
