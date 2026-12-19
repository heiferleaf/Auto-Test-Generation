import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { Browser } from 'playwright';
import type { WebSocket } from 'ws';
import type { enumerateTargets as Enumerate } from '../src/cdp/targets';
import { sourceModule } from './helpers/independent-rd0305-source';

const { enumerateTargets } = await import(/* @vite-ignore */ sourceModule('src/cdp/targets.ts')) as { enumerateTargets: typeof Enumerate };

it('RD05-W01 native-webview-only discovery never attaches an unrelated Page or waits for its identity', async () => {
  let release!: (session: { send: () => Promise<unknown>; detach: () => Promise<void> }) => void;
  const pending = new Promise<{ send: () => Promise<unknown>; detach: () => Promise<void> }>(r => { release = r; });
  const page = { isClosed: () => false, url: () => 'https://unrelated.invalid/' };
  const context = { pages: () => [page], newCDPSession: vi.fn(async () => pending) };
  Object.assign(page, { context: () => context });
  class NativeSocket extends EventEmitter { send() {} close() { this.removeAllListeners(); } }
  let completed = false;
  const enumeration = enumerateTargets({ contexts: () => [context] } as unknown as Browser, [{ id: 'WV', type: 'iframe', title: 'Native embedded UI', url: 'https://embedded.invalid/', webSocketDebuggerUrl: 'ws://fixture.invalid/webview' }], NativeSocket as unknown as new (url: string) => WebSocket).then(entries => { completed = true; return entries; });
  for (let i = 0; i < 30; i++) await Promise.resolve();
  expect.soft(completed, 'No Page target is requested, so no identity await belongs in this path').toBe(true);
  expect.soft(context.newCDPSession).not.toHaveBeenCalled();
  // A broken candidate is released without waiting five wall-clock seconds, then its native result is checked.
  release({ send: async () => ({ targetInfo: { targetId: 'irrelevant-page' } }), detach: async () => undefined });
  const entries = await enumeration;
  expect(entries.map(e => ({ id: e.info.id, type: e.info.type, implementation: e.target.type }))).toEqual([{ id: 'WV', type: 'webview', implementation: 'webview' }]);
  for (const entry of entries) entry.target.dispose?.();
});
