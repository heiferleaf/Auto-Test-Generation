import { afterEach, describe, expect, it, vi } from 'vitest';
import { chromium } from 'playwright';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import * as probes from '../src/ui/cdp-port';
import { EventEmitter } from 'node:events';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('CDP connection identity and rollback', () => {
  it('an explicit port never falls back to a different live application', async () => {
    const adapter = new PlaywrightCdpAdapter();
    const connect = vi.spyOn(chromium, 'connectOverCDP').mockRejectedValue(new Error('requested app unavailable'));
    const probe = vi.spyOn(probes, 'probeLiveCdpPort').mockResolvedValue(9223);
    await expect(adapter.connect({ port: 9444 })).rejects.toMatchObject({ code: 'CDP_CONNECT_FAILED' });
    expect(probe).not.toHaveBeenCalled();
    expect(connect.mock.calls.map(call => call[0])).toEqual(['http://127.0.0.1:9444']);
  });

  it('a failed switch preserves the usable original connection and releases the lease', async () => {
    const adapter = new PlaywrightCdpAdapter();
    const state = adapter as any;
    const old = { close: vi.fn(async () => {}) };
    const target = { info: { id: 'original', type: 'page', title: 'original' }, target: { dispose: vi.fn() } };
    state.browser = old; state.port = 9333; state.targets = [target]; state.current = target;
    const connect = vi.spyOn(chromium, 'connectOverCDP').mockRejectedValue(new Error('unavailable'));
    vi.spyOn(probes, 'probeLiveCdpPort').mockResolvedValue(undefined);
    await expect(adapter.connect({ port: 9444 })).rejects.toThrow(/CDP_CONNECT_FAILED/);
    await adapter.connect();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(state.port).toBe(9333);
    expect(state.current).toBe(target);
    expect(adapter.listTargets().map(t => t.id)).toEqual(['original']);
    expect(old.close).not.toHaveBeenCalled();
  });

  it('a replacement with no usable targets closes only the new connection and restores the old one', async () => {
    const adapter = new PlaywrightCdpAdapter();
    const state = adapter as any;
    const old = { close: vi.fn(async () => {}) };
    // A candidate Browser with no pages expresses the external failure without mutating committed adapter state.
    const next = Object.assign(new EventEmitter(), { close: vi.fn(async () => {}), contexts: () => [], isConnected: () => true });
    const target = { info: { id: 'original', type: 'page', title: 'original' }, target: { dispose: vi.fn() } };
    state.browser = old; state.port = 9333; state.targets = [target]; state.current = target;
    vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(next as any);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => [] })));
    await expect(adapter.connect({ port: 9444 })).rejects.toMatchObject({ code: 'CDP_NO_TARGET' });
    expect(next.close).toHaveBeenCalledTimes(1);
    expect(old.close).not.toHaveBeenCalled();
    expect(state.current).toBe(target);
    expect(state.browser).toBe(old);
    expect(state.port).toBe(9333);
  });
});
