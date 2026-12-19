import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Browser } from 'playwright';
import type { enumerateTargets as Enumerate } from '../src/cdp/targets';
import { sourceModule } from './helpers/independent-rd0305-source';

const { enumerateTargets } = await import(/* @vite-ignore */ sourceModule('src/cdp/targets.ts')) as { enumerateTargets: typeof Enumerate };
const raw = (id: string) => ({ id, type: 'page', title: 'same', url: 'https://fixture.invalid/same' });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
async function microtasks() { for (let i = 0; i < 30; i++) await Promise.resolve(); }
afterEach(() => { vi.useRealTimers(); });

describe('RD05 bounded native identity discovery (five second per-Page budget)', () => {
  for (const pending of ['attach', 'send'] as const) {
    it(`RD05-T01-${pending} timeout preserves another trustworthy Page and retires late identity`, async () => {
      vi.useFakeTimers();
      const a = { url: () => raw('A').url, isClosed: () => false }; const b = { url: () => raw('B').url, isClosed: () => false };
      const info = (id: string) => ({ targetInfo: { targetId: id } });
      const lateSend = deferred<ReturnType<typeof info>>();
      const aSession = { send: vi.fn(async () => pending === 'send' ? lateSend.promise : info('A')), detach: vi.fn(async () => undefined) };
      const bSession = { send: vi.fn(async () => info('B')), detach: vi.fn(async () => undefined) };
      const lateAttach = deferred<typeof aSession>();
      const context = { pages: () => [a, b], newCDPSession: vi.fn(async (page: unknown) => page === a ? pending === 'attach' ? lateAttach.promise : aSession : bSession) };
      Object.assign(a, { context: () => context }); Object.assign(b, { context: () => context });
      const browser = { contexts: () => [context] } as unknown as Browser;
      let completed = false; let observed: Awaited<ReturnType<typeof Enumerate>> | undefined;
      const enumeration = enumerateTargets(browser, [raw('A'), raw('B')]).then(entries => { completed = true; observed = entries; return entries; });
      await microtasks(); await vi.advanceTimersByTimeAsync(6000); await microtasks();
      expect.soft(completed, 'A stalled identity must not prevent B enumeration after 6 seconds').toBe(true);
      expect.soft(observed?.map(e => e.info.id)).toEqual(['B']);
      if (pending === 'send') expect.soft(aSession.detach).toHaveBeenCalledOnce();
      // Release after the deadline so even a broken candidate can finish; late identity remains retired.
      if (pending === 'attach') lateAttach.resolve(aSession); else lateSend.resolve(info('A'));
      await enumeration; await microtasks();
      expect.soft(observed?.map(e => e.info.id)).toEqual(['B']);
      expect.soft(aSession.detach).toHaveBeenCalledOnce(); expect.soft(bSession.detach).toHaveBeenCalledOnce();
      if (pending === 'attach') expect.soft(aSession.send).not.toHaveBeenCalled();
    });
  }
});
