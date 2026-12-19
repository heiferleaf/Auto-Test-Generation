import type { Frame, Page } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { frameResolver } from '../src/cdp/frame-target';
import type { TargetEntry } from '../src/cdp/targets';

const order = { frameText: '订单 A17', timeoutMs: 100 };
type Blocked = 'page' | 'document' | 'contentFrame';

// Capture the document identity at dispatch, even if the reply comes back after
// navigation. Every RPC allocates its own handle and can stay pending indefinitely.
function hostPage(blocked?: Blocked) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const handles: { kind: string; dispose: () => Promise<void> }[] = [];
  function handle(kind: string) {
    const result = { kind, dispose: vi.fn(async () => {}) };
    handles.push(result);
    return result;
  }
  const pending = { page: 0, document: 0, contentFrame: 0 };
  async function wait(phase: Blocked) {
    if (phase !== blocked) return;
    pending[phase]++;
    try { await gate; }
    finally { pending[phase]--; }
  }
  function newFrame(): Frame {
    return {
      page: () => page, isDetached: () => false, name: () => 'detail',
      url: () => 'http://orders.test/detail', title: async () => '订单 A17',
    } as unknown as Frame;
  }
  let current = newFrame();
  const scan = vi.fn(async () => {
    const atDispatch = current;
    await wait('page');
    const document = {
      ...handle('document'),
      asElement() { return this; },
      evaluate: async () => true,
      evaluateHandle: async () => {
        await wait('document');
        const element = {
          ...handle('iframe'),
          asElement() { return this; },
          evaluate: async () => atDispatch === current,
          contentFrame: async () => {
            await wait('contentFrame');
            return atDispatch;
          },
        };
        return element;
      },
    };
    return document;
  });
  const page = { isClosed: () => false, evaluateHandle: scan, evaluate: async () => true } as unknown as Page;
  const host = { info: { id: 'host', type: 'page', isMain: true }, page } as TargetEntry;
  return {
    host, scan, pending, handles, get frame() { return current; },
    recover() {
      current = newFrame();
      blocked = undefined;
      release();
    },
  };
}

async function verifyFresh(fixture: ReturnType<typeof hostPage>) {
  const resolver = frameResolver(fixture.host);
  const before = fixture.scan.mock.calls.length;
  try {
    const result = await resolver.resolveFrame(order);
    expect(result.frame).toBe(fixture.frame);
    expect(fixture.scan.mock.calls.length).toBeGreaterThan(before);
  } finally { resolver.releaseFrames(); }
  await vi.advanceTimersByTimeAsync(0);
  for (const handle of fixture.handles) expect(handle.dispose, handle.kind).toHaveBeenCalledTimes(1);
}

afterEach(() => { vi.useRealTimers(); });

describe('同源业务页查找的超时与句柄归属', () => {
  it.each(['page', 'document', 'contentFrame'] as const)('%s 调用长期未回，跨运行不堆积也不借用迟到的结果', async phase => {
    vi.useFakeTimers();
    const stuck = hostPage(phase);
    try {
      for (let round = 0; round < 4; round++) {
        const resolver = frameResolver(stuck.host);
        const outcome = vi.fn();
        try {
          void resolver.resolveFrame(order).then(() => outcome('accepted'), () => outcome('rejected'));
          await vi.advanceTimersByTimeAsync(order.timeoutMs + 1);
          expect.soft(outcome).toHaveBeenCalledWith('rejected');
        } finally { resolver.releaseFrames(); }
        await vi.advanceTimersByTimeAsync(0);
        expect.soft(stuck.pending[phase]).toBe(1);
        expect.soft(stuck.scan).toHaveBeenCalledTimes(1);
        if (phase === 'document') expect.soft(stuck.handles.map(h => h.kind)).toEqual(['document']);
        if (phase === 'contentFrame') expect.soft(stuck.handles.map(h => h.kind)).toEqual(['document', 'iframe']);
        for (const h of stuck.handles) expect.soft(h.dispose, h.kind).toHaveBeenCalledTimes(1);
      }
      // The same business label and public host ID on a different Page must still work.
      await verifyFresh(hostPage());
    } finally {
      stuck.recover();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(stuck.pending).toEqual({ page: 0, document: 0, contentFrame: 0 });
    expect(stuck.handles.some(h => h.kind === (phase === 'page' ? 'document' : 'iframe'))).toBe(true);
    for (const h of stuck.handles) expect.soft(h.dispose, '迟到的 ' + h.kind).toHaveBeenCalledTimes(1);
    await verifyFresh(stuck);
    expect(vi.getTimerCount()).toBe(0);
  });
});
