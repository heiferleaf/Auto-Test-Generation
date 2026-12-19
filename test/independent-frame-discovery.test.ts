import type { Browser, Frame, Page } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enumerateTargets, findTarget, type TargetEntry } from '../src/cdp/targets';

const raw = [{ id: 'orders-window', type: 'page', title: '订单主页' }];

// Model an attached page with verified native identity. The supplied renderer read can
// outlive its requested timeout, for example if an already dispatched CDP reply stalls.
function orderWindow() {
  const main = {};
  const children: Frame[] = [];
  const page = {
    isClosed: () => false, title: async () => raw[0].title, mainFrame: () => main,
    frames: () => [main, ...children], context: () => context,
  } as unknown as Page;
  const context = {
    pages: () => [page],
    newCDPSession: async () => ({
      send: async () => ({ targetInfo: { targetId: raw[0].id } }),
      detach: async () => {},
    }),
  };
  const browser = { contexts: () => [context] } as unknown as Browser;
  const handles: { frame: Frame; dispose: () => Promise<void> }[] = [];
  function addFrame(read = async () => '订单明细') {
    const frame = {
      page: () => page, isDetached: () => !children.includes(frame),
      name: () => '订单明细', url: () => 'https://orders.test/item',
      frameElement: async () => {
        const dispose = vi.fn(async () => {});
        handles.push({ frame, dispose });
        return { evaluate: read, dispose };
      },
      locator: () => ({ evaluate: read }),
    } as unknown as Frame;
    children.push(frame);
    return frame;
  }
  return { browser, page, children, addFrame, handles };
}

afterEach(() => { vi.useRealTimers(); });

describe('同源子页面发现不阻塞其它页面，也不复用旧目标', () => {
  it('每次刷新只读取一次每个子页，成功和异常均释放宿主元素句柄', async () => {
    const { browser, addFrame, handles } = orderWindow();
    const available = vi.fn(async () => '订单明细');
    const inaccessible = vi.fn(async () => { throw new Error('Frame detached during evaluation'); });
    const ready = addFrame(available);
    const absent = addFrame(inaccessible);
    const entries = await enumerateTargets(browser, raw);
    expect(entries.some(entry => entry.frame === ready)).toBe(true);
    expect(entries.some(entry => entry.frame === absent)).toBe(false);
    expect(available).toHaveBeenCalledTimes(1);
    expect(inaccessible).toHaveBeenCalledTimes(1);
    for (const frame of [ready, absent]) {
      const owned = handles.filter(handle => handle.frame === frame);
      expect(owned).toHaveLength(1);
      expect(owned[0].dispose).toHaveBeenCalledTimes(1);
    }
  });

  it('一秒后可取得主页面和正常的同级子页面，重复刷新不堆积探测或接纳迟到结果', async () => {
    vi.useFakeTimers();
    const { browser, page, addFrame, handles } = orderWindow();
    let release!: (title: string) => void;
    const delayed = new Promise<string>(resolve => { release = resolve; });
    const read = vi.fn(() => delayed);
    const stalled = addFrame(read);
    const ready = addFrame();
    const published: TargetEntry[][] = [];
    const pending: Promise<void>[] = [];
    for (let round = 1; round <= 3; round++) {
      pending.push(enumerateTargets(browser, raw, undefined, published.at(-1)).then(entries => {
        published.push(entries);
      }));
      await vi.advanceTimersByTimeAsync(1001);
      expect.soft(published.length, '第 ' + round + ' 次刷新应已返回').toBe(round);
      const entries = published[round - 1];
      if (entries) {
        expect.soft(findTarget(entries, raw[0].id)?.page).toBe(page);
        expect.soft(entries.some(entry => entry.frame === ready)).toBe(true);
        expect.soft(entries.some(entry => entry.frame === stalled)).toBe(false);
      }
    }
    expect.soft(read).toHaveBeenCalledTimes(1);
    release('迟到的标题');
    await Promise.all(pending);
    await vi.advanceTimersByTimeAsync(0);
    for (const handle of handles) expect(handle.dispose).toHaveBeenCalledTimes(1);
    for (const entries of published) {
      expect(findTarget(entries, raw[0].id)?.page).toBe(page);
      expect(entries.some(entry => entry.frame === ready)).toBe(true);
      expect.soft(entries.some(entry => entry.frame === stalled)).toBe(false);
    }
    // A late success no longer describes this document. An inaccessible frame must stay
    // absent on the next refresh, and a later successful read can make it available again.
    read.mockRejectedValueOnce(new Error('Frame inaccessible'));
    const inaccessible = await enumerateTargets(browser, raw, undefined, published.at(-1));
    expect(inaccessible.some(entry => entry.frame === stalled)).toBe(false);
    expect(inaccessible.some(entry => entry.frame === ready)).toBe(true);
    read.mockResolvedValueOnce('恢复的订单');
    const recovered = await enumerateTargets(browser, raw, undefined, inaccessible);
    expect(recovered.some(entry => entry.frame === stalled)).toBe(true);
    expect(read).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])('原生清单与回退路径切换时同名替换不能接收旧 ID，首次有清单为 %s', async startRaw => {
    const { browser, children, addFrame } = orderWindow();
    let previous: TargetEntry[] = [];
    const retired = new Set<string>();
    for (let generation = 0; generation < 2; generation++) {
      children.length = 0;
      const current = addFrame();
      const issued = new Set<string>();
      for (const native of [startRaw, !startRaw]) {
        previous = await enumerateTargets(browser, native ? raw : undefined, undefined, previous);
        for (const id of retired) expect.soft(findTarget(previous, id)?.info.id, '旧标识已失效').toBeUndefined();
        const frames = previous.filter(entry => entry.info.type === 'webview');
        expect(frames).toHaveLength(1);
        expect(frames[0].frame).toBe(current);
        issued.add(frames[0].info.id);
      }
      expect.soft(issued.size, '原对象跨路径使用同一标识').toBe(1);
      for (const id of issued) retired.add(id);
    }
  });
});
