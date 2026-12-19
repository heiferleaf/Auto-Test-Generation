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

function fallbackAdapter(pages: () => ReturnType<typeof desk>[]) {
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [{ pages }], isConnected: () => true, close: async () => {},
  });
  vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 503 }));
  return new PlaywrightCdpAdapter();
}

describe('原生目标清单不可用时，显式页面标识始终对应原来的窗口', () => {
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
      expect.soft(adapter.listTargets()).toEqual([expect.objectContaining({ type: 'page', isMain: true })]);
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
