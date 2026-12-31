import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { browserLive, browserWorkbench, launchContractBrowser } from './helpers/independent-ui-browser';
import { identity } from './helpers/independent-ui-contract';

const script: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: '审批' },
  steps: Array.from({ length: 263 }, (_, index) => ({
    id: 'row' + (index + 1), type: 'click', source: 'agent', target: 'nested',
    locator: { role: 'button', name: '审核订单 ' + (index + 1) },
  })),
};
const session = {
  sessionId: 'owned-ui-contract', connected: true, connectedPort: 9123, script,
  targets: [{ id: 'nested', type: 'webview', title: identity, url: 'app://owned/nested' }],
};

async function expectWholeCard(page: Page, position: number, status: 'pending' | 'running' | 'fail') {
  const id = 'row' + position;
  const labels = { pending: /未执行|待执行/, running: /运行中|执行中|正在执行/, fail: /失败|未通过/ };
  // 不点击或滚动卡片。Chromium 的交集包含视口与沿途所有 overflow 裁剪区。
  const card = page.locator('.ui-shell-cfg [data-cfg-node="' + id + '"]');
  await card.waitFor({ state: 'attached' });
  await vi.waitFor(async () => {
    const observed = await card.evaluate(async node => {
      // 等待节点和画布祖先的入场、布局和平移动画。持续循环的运行指示器不阻塞测量。
      await new Promise<number>(resolve => requestAnimationFrame(resolve));
      const ancestors: Element[] = [];
      for (let parent: Element | null = node; parent; parent = parent.parentElement) ancestors.push(parent);
      const moving = () => ancestors.flatMap(parent => parent.getAnimations()).filter(animation =>
        animation.playState === 'running' && animation.playbackRate !== 0 &&
        Number.isFinite(animation.effect?.getComputedTiming().endTime));
      await Promise.allSettled(moving().map(animation => animation.finished));
      await new Promise<number>(resolve => requestAnimationFrame(resolve));
      const entry = await new Promise<IntersectionObserverEntry>(resolve => {
        const observer = new IntersectionObserver(([sample]) => {
          observer.disconnect();
          resolve(sample);
        });
        observer.observe(node);
      });
      const box = entry.boundingClientRect;
      const visible = entry.intersectionRect;
      const panel = node.closest('.ui-shell-cfg')!.getBoundingClientRect();
      const css = getComputedStyle(node);
      await new Promise<number>(resolve => requestAnimationFrame(resolve));
      const after = node.getBoundingClientRect();
      const [title, state] = ['.ui-shell-cfg-label', '[data-cfg-status-label]'].map(selector => {
        const label = node.querySelector<HTMLElement>(selector);
        if (!label) return '';
        const text = document.createRange();
        text.selectNodeContents(label);
        const ink = text.getBoundingClientRect();
        if (!ink.width || !ink.height) return '';
        for (let parent: HTMLElement | null = label; parent; parent = parent.parentElement) {
          const style = getComputedStyle(parent);
          const bounds = parent.getBoundingClientRect();
          if (style.visibility !== 'visible' || Number(style.opacity) === 0) return '';
          if (style.overflowX !== 'visible' && (ink.left < bounds.left - 1 || ink.right > bounds.right + 1)) return '';
          if (style.overflowY !== 'visible' && (ink.top < bounds.top - 1 || ink.bottom > bounds.bottom + 1)) return '';
        }
        return label.innerText;
      });
      return {
        title, state,
        settled: moving().length === 0 && Math.max(Math.abs(box.left - after.left), Math.abs(box.top - after.top),
          Math.abs(box.right - after.right), Math.abs(box.bottom - after.bottom)) <= 1,
        status: node.getAttribute('data-cfg-status'),
        shown: node.isConnected && entry.isIntersecting && css.visibility === 'visible' && Number(css.opacity) > 0,
        width: box.width, height: box.height,
        clipped: {
          left: Math.max(visible.left, panel.left) - box.left,
          top: Math.max(visible.top, panel.top) - box.top,
          right: box.right - Math.min(visible.right, panel.right),
          bottom: box.bottom - Math.min(visible.bottom, panel.bottom),
        },
      };
    });
    expect(observed.settled).toBe(true);
    expect(observed.status).toBe(status);
    expect(observed.shown, JSON.stringify(observed)).toBe(true);
    expect(observed.title).toContain('审核订单 ' + position);
    expect(observed.state).toMatch(labels[status]);
    expect(observed.width).toBeGreaterThan(0);
    expect(observed.height).toBeGreaterThan(0);
    // 平移和缩放时，交集与边界框可能有亚像素舍入差异。
    for (const [edge, pixels] of Object.entries(observed.clipped)) {
      expect(pixels, id + ' ' + edge + ' ' + JSON.stringify(observed)).toBeLessThanOrEqual(1);
    }
  }, { timeout: 3000, interval: 80 });
}

let browser: Browser;
beforeAll(async () => { if (browserLive) browser = await launchContractBrowser(); }, 30_000);
afterAll(async () => { await browser?.close(); });

// 工作台规范 E、F。两种情形都从第一页开始，避免先前的运行跟随替失败定位兜底。
describe.runIf(browserLive)('长稿跨页定位的实际裁剪范围', () => {
  it.each([
    { position: 200, status: 'running' },
    { position: 257, status: 'failed' },
  ])('第 $position 步 $status 时整张卡片自动进入画布', async ({ position, status }) => {
    const ui = await browserWorkbench(browser, 1280, 800, 1);
    try {
      ui.emit('session-state', { ...session, revision: 2, mode: 'idle' });
      await expectWholeCard(ui.page, 1, 'pending');
      const id = 'row' + position;
      expect(await ui.page.locator('[data-cfg-node="' + id + '"]').count()).toBe(0);
      const failed = status === 'failed';
      const current = failed ? 'fail' : 'running';
      // 首步未执行，按通过数量加一猜测当前步骤会定位到错误卡片。
      const passed = Object.fromEntries(script.steps.slice(1, position - 1).map(step => [step.id, 'pass']));
      ui.emit('session-state', {
        ...session, revision: 3, mode: failed ? 'idle' : 'running',
        run: { id: 'order-review', kind: 'script', status, steps: { ...passed, [id]: current },
          ...(failed ? { result: { ok: false, failedStepId: id, error: '订单 ' + position + ' 未找到' } } : {}) },
      });
      await expectWholeCard(ui.page, position, current);
      expect(ui.requests.filter(request => request.method === 'playback')).toHaveLength(0);
      expect(ui.errors).toEqual([]);
    } finally { await ui.close(); }
  }, 20_000);
});

it.runIf(browserLive)('首页框选两步后直接运行，末页失败接管选区和预览，返回首页不再提供旧打包操作', async () => {
  const ui = await browserWorkbench(browser, 1280, 800, 1);
  const { page } = ui;
  const selected = () => page.locator('[data-cfg-node][data-cfg-selected="true"]')
    .evaluateAll(cards => cards.map(card => card.getAttribute('data-cfg-node')));
  const pack = page.locator('[data-pack-set="marquee"] [data-pack-choice="sequence"]');
  try {
    ui.emit('session-state', { ...session, revision: 2, mode: 'idle' });
    await expectWholeCard(page, 1, 'pending');
    const drag = await page.locator('.ui-shell-cfg-canvas').evaluate(canvas => {
      const area = canvas.getBoundingClientRect();
      const [first, second, third] = ['row1', 'row2', 'row3'].map(id =>
        canvas.querySelector('[data-cfg-node="' + id + '"]')!.getBoundingClientRect());
      const x = Math.max(area.left + 2, Math.min(first.left, second.left) - 6);
      const y = Math.max(area.top + 2, first.top - 6);
      const start = document.elementFromPoint(x, y);
      return { x, y, blank: canvas.contains(start) && !start?.closest('[data-cfg-node], button'),
        right: Math.min(area.right - 2, Math.max(first.right, second.right) + 6),
        bottom: Math.min(area.bottom - 2, (second.bottom + third.top) / 2) };
    });
    expect(drag.blank).toBe(true);
    await page.mouse.move(drag.x, drag.y);
    await page.mouse.down();
    try { await page.mouse.move(drag.right, drag.bottom, { steps: 12 }); }
    finally { await page.mouse.up(); }
    await pack.waitFor({ state: 'visible' });
    expect(await pack.isEnabled()).toBe(true);
    expect(await selected()).toEqual(['row1', 'row2']);
    expect(await page.locator('[data-cfg-node="row262"]').count()).toBe(0);

    ui.setPlaybackResult({ ok: false, failedStepId: 'row262', error: '审核订单 262 失败' });
    await page.locator('[data-action="run-all"]').click();
    await expectWholeCard(page, 262, 'fail');
    expect.soft(await selected()).toEqual(['row262']);
    expect.soft(await pack.isVisible()).toBe(false);
    const scene = page.locator('[data-stage][data-preview-step="row262"][data-failure-capture="ready"] img:visible');
    await scene.waitFor();
    expect(await scene.evaluate(async image => {
      await (image as HTMLImageElement).decode();
      return (image as HTMLImageElement).naturalWidth;
    })).toBeGreaterThan(0);

    await page.locator('[data-action="steps-first"]').click();
    // 只观测，不点击卡片或调用可能自动滚动的动作。旧平移位置可能仍把首步留在画布外。
    await vi.waitFor(async () => {
      const canvas = await page.locator('.ui-shell-cfg-canvas').boundingBox();
      const first = await page.locator('[data-cfg-node="row1"]').boundingBox();
      expect(first?.width).toBeGreaterThan(0);
      expect(first?.height).toBeGreaterThan(0);
      expect(first!.x).toBeGreaterThanOrEqual(canvas!.x - 1);
      expect(first!.y).toBeGreaterThanOrEqual(canvas!.y - 1);
      expect(first!.x + first!.width).toBeLessThanOrEqual(canvas!.x + canvas!.width + 1);
      expect(first!.y + first!.height).toBeLessThanOrEqual(canvas!.y + canvas!.height + 1);
    }, { timeout: 3000 });
    expect(await selected()).toEqual([]);
    expect(await page.locator('[data-pack-choice]:visible:enabled, [data-action="wrap-sequence"]:visible:enabled').count()).toBe(0);
    const runs = ui.requests.filter(request => request.method === 'playback');
    expect(runs).toHaveLength(1);
    expect(runs[0].args[0].steps).toEqual(script.steps);
    expect(ui.errors).toEqual([]);
  } finally { await ui.close(); }
}, 20_000);
