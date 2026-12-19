import { expect, it } from 'vitest';
import WebSocket from 'ws';
import type { PlaywrightCdpAdapter as Adapter } from '../src/cdp/adapter';
import type { attachKernelBridge as Attach } from '../src/ui/bridge-server';
import type { SessionSnapshot } from '../src/session/shared-state';
import type { Script } from '../src/types/step';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { sourceModule, evidence } from './helpers/independent-rd0305-source';
import { OwnedChrome, live } from './helpers/independent-rd0305-owned-chrome';

it.runIf(live)('RD03-E02 real HTTP/WS title failure ignores an unused stale locator after one click', async () => {
  const owned = new OwnedChrome('rd03-effective-live'); let adapter: Adapter | undefined;
  let bridge: ReturnType<typeof Attach> | undefined; let rpc: RpcClient | undefined;
  try {
    await owned.start(); const target = await owned.nativeId(owned.page);
    const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ sourceModule('src/cdp/adapter.ts')) as { PlaywrightCdpAdapter: new () => Adapter };
    const { attachKernelBridge } = await import(/* @vite-ignore */ sourceModule('src/ui/bridge-server.ts')) as { attachKernelBridge: typeof Attach };
    adapter = new PlaywrightCdpAdapter(); bridge = attachKernelBridge(owned.server, owned.port, adapter);
    rpc = new RpcClient(`ws://127.0.0.1:${owned.httpPort}/kernel-ws`, { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    await rpc.call('connect', [{ port: owned.port }]);
    const input: Script = { schema: 'electron-auto-test/step/v1', app: { name: 'Real observer fixture' }, steps: [{ id: 'title-observer', type: 'click', target, source: 'agent', locator: { css: '#save' }, expect: { kind: 'titleIs', value: 'Never the actual title', locator: { css: '#result' } } }] };
    const output = await rpc.call<Record<string, unknown>>('playback', [input]);
    const state = await rpc.call<SessionSnapshot>('session.state'); const failure = state.run?.failure;
    const count = await owned.count();
    evidence('rd03-effective-live-observation', { output, count, failure: failure && { ...failure, pngBase64: `<${failure.pngBase64?.length ?? 0} base64 chars>` } });
    if (failure?.pngBase64) await owned.png('RD03-E02-title-stale-locator', failure.pngBase64);
    expect(output.ok).toBe(false); expect(output.failedStepId).toBe('title-observer'); expect(count).toBe(1);
    expect(Buffer.from(failure?.pngBase64 ?? '', 'base64').subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(failure?.rect).toBeUndefined();
    expect(Object.keys(output).sort()).toEqual(['error', 'failedStepId', 'ok']);
  } finally { rpc?.close(); await bridge?.close(); await adapter?.disconnect().catch(() => undefined); await owned.stop(); }
}, 30000);
