import { expect, it } from 'vitest';
import WebSocket from 'ws';
import type { PlaywrightCdpAdapter as Adapter } from '../src/cdp/adapter';
import type { attachKernelBridge as Attach } from '../src/ui/bridge-server';
import type { SessionSnapshot } from '../src/session/shared-state';
import type { Script, Step } from '../src/types/step';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { sourceModule, evidence } from './helpers/independent-rd0305-source';
import { OwnedChrome, live } from './helpers/independent-rd0305-owned-chrome';

it.runIf(live)('RD03-L01 real HTTP/WS/CDP failure evidence follows actual execution and one-time side effects', async () => {
  const owned = new OwnedChrome('rd03-live'); let adapter: Adapter | undefined;
  let bridge: ReturnType<typeof Attach> | undefined; let rpc: RpcClient | undefined;
  const observations: unknown[] = [];
  try {
    await owned.start();
    const target = await owned.nativeId(owned.page);
    const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ sourceModule('src/cdp/adapter.ts')) as { PlaywrightCdpAdapter: new () => Adapter };
    const { attachKernelBridge } = await import(/* @vite-ignore */ sourceModule('src/ui/bridge-server.ts')) as { attachKernelBridge: typeof Attach };
    adapter = new PlaywrightCdpAdapter(); bridge = attachKernelBridge(owned.server, owned.port, adapter);
    rpc = new RpcClient(`ws://127.0.0.1:${owned.httpPort}/kernel-ws`, { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    await rpc.call('connect', [{ port: owned.port }]);
    const run = async (label: string, extra: Partial<Step>, expectedRect: [number, number, number, number] | undefined, expectedCount: number, disabled = false) => {
      await owned.reset(); if (disabled) await owned.page.locator('#save').evaluate(n => { (n as HTMLButtonElement).disabled = true; });
      const input: Script = { schema: 'electron-auto-test/step/v1', app: { name: 'Real HTTP fixture' }, steps: [{ id: label, type: 'click', target, source: 'agent', locator: { css: '#save' }, ...extra }] };
      const output = await rpc!.call<Record<string, unknown>>('playback', [input]);
      const state = await rpc!.call<SessionSnapshot>('session.state');
      const failure = state.run?.failure;
      const count = await owned.count();
      observations.push({ label, output, failure: failure && { ...failure, pngBase64: `<${failure.pngBase64?.length ?? 0} base64 chars>` }, count });
      if (failure?.pngBase64) await owned.png(label, failure.pngBase64);
      expect.soft(output.ok).toBe(false); expect.soft(output.failedStepId).toBe(label);
      expect.soft(count).toBe(expectedCount);
      expect.soft(Object.keys(output).sort()).toEqual(['error', 'failedStepId', 'ok']);
      expect.soft(Buffer.from(failure?.pngBase64 ?? '', 'base64').subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect.soft(failure?.rect ? [failure.rect.x, failure.rect.y, failure.rect.width, failure.rect.height] : undefined).toEqual(expectedRect);
    };
    await run('RD03-L01-postcondition', { expect: { kind: 'textContains', locator: { css: '#result' }, value: 'Saved successfully' } }, [350, 260, 220, 70], 1);
    await run('RD03-L02-action-failed', { expect: { kind: 'exists', locator: { css: '#result' } } }, [60, 80, 140, 50], 0, true);
    await run('RD03-L03-whole-page', { expect: { kind: 'titleIs', value: 'A title that never appears' } }, undefined, 1);
    await run('RD03-L04-wait-primary', { type: 'waitUntil', params: { timeoutMs: 0, assertion: { kind: 'textContains', locator: { css: '#ready' }, value: 'not ready' } }, expect: { kind: 'textContains', locator: { css: '#result' }, value: 'saved' } }, [650, 40, 80, 30], 0);
    await run('RD03-L05-wait-expect', { type: 'waitUntil', params: { timeoutMs: 0, assertion: { kind: 'exists', locator: { css: '#ready' } } }, expect: { kind: 'textContains', locator: { css: '#result' }, value: 'saved' } }, [350, 260, 220, 70], 0);
  } finally {
    evidence('rd03-live-observations', observations);
    rpc?.close(); await bridge?.close(); await adapter?.disconnect().catch(() => undefined); await owned.stop();
  }
}, 60000);
