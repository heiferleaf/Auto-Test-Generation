import { EventEmitter } from 'node:events';
import { chromium, type Browser } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { SCRIPT_SCHEMA, type Script } from '../src/types/step';
import { independentDom } from './helpers/independent-dom';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function desk(label: string, submissions: string[]) {
  const { window } = independentDom(
    '<title>订单</title><output></output><button id="save">提交</button>', 'https://orders.test/');
  window.document.querySelector('output').textContent = label;
  window.document.querySelector('button').addEventListener('click', () => submissions.push(label));
  const frame = {};
  let closed = false;
  return {
    native: { targetId: label, type: 'page', title: window.document.title, url: window.location.href },
    title: async () => window.document.title, url: () => window.location.href,
    isClosed: () => closed, mainFrame: () => frame, frames: () => [frame],
    evaluate: async (code: string) => {
      if (closed) throw new Error('Page closed');
      return window.eval(code);
    },
    close() {
      if (!closed) window.close();
      closed = true;
    },
  };
}

type Desk = ReturnType<typeof desk>;
type Change = '一致' | '唯一目标已换成 B' | '无法读取页面身份' | '缺少浏览器会话' | '浏览器会话创建失败' | '无法读取目标清单';

function fallbackAdapter(pages: () => Desk[], state: { change?: Change } = {}) {
  const context = {
    pages: (): Desk[] => pages().map(page => Object.assign(page, { context: () => context })),
    newCDPSession: async (page: Desk) => ({
      send: async (method: string) => {
        if (method !== 'Target.getTargetInfo' || !pages().includes(page)) throw new Error('Unexpected Page probe');
        if (state.change === '无法读取页面身份') throw new Error('Page target unavailable');
        return { targetInfo: page.native };
      },
      detach: async () => {},
    }),
  };
  async function openBrowserSession() {
    if (state.change === '浏览器会话创建失败') throw new Error('Browser session unavailable');
    return {
      send: async (method: string) => {
        if (method !== 'Target.getTargets') throw new Error('Unexpected Browser probe');
        if (state.change === '无法读取目标清单') throw new Error('Target list unavailable');
        const targetInfos = pages().map(page => page.native);
        if (state.change === '唯一目标已换成 B') return { targetInfos: [{ ...targetInfos[0], targetId: 'B' }] };
        return { targetInfos };
      },
      detach: async () => {},
    };
  }
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context], isConnected: () => true, close: async () => {},
  });
  Object.defineProperty(browser, 'newBrowserCDPSession', {
    get: () => state.change === '缺少浏览器会话' ? undefined : openBrowserSession,
  });
  vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 503 }));
  return new PlaywrightCdpAdapter();
}

describe('原生目标清单不可用时，显式页面标识始终对应原来的窗口', () => {
  it.each<Change>(['一致', '唯一目标已换成 B', '无法读取页面身份', '缺少浏览器会话', '浏览器会话创建失败', '无法读取目标清单'])(
    '页面仍是 A，运行时浏览器和页面的身份核对结果为%s', async change => {
      const submissions: string[] = [];
      const a = desk('A', submissions);
      const state: { change?: Change } = {};
      const adapter = fallbackAdapter(() => [a], state);
      const script: Script = {
        schema: SCRIPT_SCHEMA, app: { name: '订单' },
        steps: [{ id: 'save', type: 'eval', source: 'agent',
          params: { code: 'document.querySelector("#save").click()' } }],
      };
      try {
        await adapter.connect({ port: 39447 });
        expect(adapter.listTargets()).toEqual([expect.objectContaining({ type: 'page', isMain: true })]);
        state.change = change;
        const result = await adapter.playback(script);
        const valid = change === '一致';
        expect.soft(submissions).toEqual(valid ? ['A'] : []);
        expect(result).toMatchObject(valid ? { ok: true } : { ok: false, failedStepId: 'save' });
      } finally {
        try { await adapter.disconnect(); }
        finally { a.close(); }
      }
    },
  );

  it('读取 B 的标题时 A 关闭，发布时只列出 B 并让无目标操作进入 B', async () => {
    const submissions: string[] = [];
    const a = desk('A', submissions), b = desk('B', submissions);
    const adapter = fallbackAdapter(() => [a, b].filter(page => !page.isClosed()));
    const title = b.title;
    vi.spyOn(b, 'title').mockImplementationOnce(async () => {
      // 第一次取得的页面清单仍含 A，另一页的标题读取期间 A 退出。
      a.close();
      return title();
    });
    try {
      await adapter.connect({ port: 39447 });
      expect(a.isClosed()).toBe(true);
      const published = adapter.listTargets();
      expect(published).toEqual([expect.objectContaining({ type: 'page', isMain: true })]);
      adapter.selectTarget(published[0].id);
      expect(await adapter.eval('document.querySelector("output").textContent')).toBe('B');
      expect(submissions).toEqual([]);
      const result = await adapter.playback({
        schema: SCRIPT_SCHEMA, app: { name: '订单' },
        steps: [{ id: 'save', type: 'eval', source: 'agent',
          params: { code: 'document.querySelector("#save").click()' } }],
      });
      expect.soft(result).toMatchObject({ ok: true });
      expect(submissions).toEqual(['B']);
    } finally {
      try { await adapter.disconnect(); }
      finally { a.close(); b.close(); }
    }
  });

  it.each(['重排', '关闭', '同名重建', '同名重建尚未刷新'])('%s后重放原稿，按每个窗口收到的业务提交计数', async change => {
    const submissions: string[] = [];
    const a = desk('A', submissions), b = desk('B', submissions);
    let pages = [a, b];
    const adapter = fallbackAdapter(() => [...pages]);
    try {
      await adapter.connect({ port: 39447 });
      // 先读业务内容来认领 A 和 B。两个窗口标题、地址相同，不能从排序或 ID 格式猜测。
      const ids = new Map<string, string>();
      for (const target of adapter.listTargets()) {
        adapter.selectTarget(target.id);
        const label = await adapter.eval('document.querySelector("output").textContent');
        ids.set(String(label), target.id);
      }
      expect([...ids.keys()].sort()).toEqual(['A', 'B']);
      const original = ids.get('A')!;
      const script: Script = {
        schema: SCRIPT_SCHEMA, app: { name: '订单' },
        steps: [{ id: 'save', type: 'eval', target: original, source: 'agent',
          params: { code: 'document.querySelector("#save").click()' } }],
      };
      expect(await adapter.playback(script)).toMatchObject({ ok: true });
      expect(submissions).toEqual(['A']);

      if (change === '重排') {
        pages = [b, a];
      } else {
        a.close();
        pages = change === '关闭' ? [b] : [desk('新页', submissions), b];
      }
      // 单独保留首次派发发生在刷新前的场景，避免刷新清理旧绑定后掩盖误投。
      if (change !== '同名重建尚未刷新') {
        const targets = await adapter.refreshTargets();
        expect.soft(targets).toHaveLength(pages.length);
      }
      const result = await adapter.playback(script);
      if (change === '重排') {
        expect.soft(result).toMatchObject({ ok: true });
        expect.soft(submissions).toEqual(['A', 'A']);
      } else {
        expect.soft(result).toMatchObject({ ok: false, failedStepId: 'save' });
        expect.soft(submissions).toEqual(['A']);
        if (change === '同名重建尚未刷新') await adapter.refreshTargets();
        expect.soft(() => adapter.selectTarget(original)).toThrow(/CDP_TARGET_NOT_FOUND/);
      }
      // 拒绝旧稿不应使仍然存在的 B 失去可访问性。
      adapter.selectTarget(ids.get('B')!);
      expect(await adapter.eval('document.querySelector("output").textContent')).toBe('B');
    } finally {
      try { await adapter.disconnect(); }
      finally { for (const page of pages) page.close(); }
    }
  });
});
