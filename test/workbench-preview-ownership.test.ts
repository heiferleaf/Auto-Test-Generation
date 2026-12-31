// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionSnapshot } from '../src/session/shared-state';
import type { Step } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

const png = (colour: string) => readFileSync(`test/fixtures/independent-png/${colour}-2x1-stored.png`).toString('base64');
const red = png('red'), blue = png('blue');
const reason = '订单未完成审批';
const detail = '整页检查没有单个可框选对象';
const card = (id: string) => document.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`)!;
const stage = () => document.querySelector<HTMLElement>('[data-stage]')!;
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function openFailure(withRect: boolean) {
  const app = await bootAppFixture();
  // 工作台收到共享回放的终态。前一步有自己的配图，下一步的失败现场使用另一种颜色。
  const snapshot: SessionSnapshot = {
    sessionId: 'orders', revision: 1, connected: true, mode: 'idle', targets: [{ id: 'main', type: 'page', title: '订单' }],
    script: {
      schema: 'electron-auto-test/step/v2', app: { name: '订单' }, shots: { open: 'data:image/png;base64,' + blue },
      steps: [click('open'), withRect ? click('approval') : {
        id: 'approval', type: 'waitUntil', source: 'agent', params: { assertion: { kind: 'textContains', value: '审批完成' } },
      }],
    },
    run: {
      id: 'order-run', kind: 'script', status: 'failed', steps: { open: 'pass', approval: 'fail' },
      error: reason, result: { ok: false, failedStepId: 'approval', error: reason },
      failure: { stepId: 'approval', target: 'main', pngBase64: red, ...(withRect ? {
        rect: { x: 1, y: 0, width: 1, height: 1, visible: true, inViewport: true, viewportWidth: 2, viewportHeight: 1 },
      } : { error: detail }) },
    },
  };
  app.session(snapshot);
  const unchanged = () => {
    expect(card('open').dataset.cfgStatus).toBe('pass');
    expect(card('approval').dataset.cfgStatus).toBe('fail');
    expect(document.querySelector('[data-run-notice]')?.textContent).toContain(reason);
    const live = ['playback', 'screenshot', 'captureStepShot', 'locateVisual', 'locateHighlight'];
    expect(app.requests.filter(r => live.includes(r.method))).toEqual([]);
  };
  unchanged();
  expect(stage().dataset.failureCapture).toBe('ready');
  displayed('approval', red);
  return unchanged;
}

function displayed(id: string, colour: string) {
  expect(stage().dataset.previewStep).toBe(id);
  expect(Array.from(stage().querySelectorAll('img'), img => img.src)).toEqual(['data:image/png;base64,' + colour]);
}

function notice() {
  return Array.from(stage().querySelectorAll<HTMLElement>('[data-scene-notice]'), node => {
    for (let el: HTMLElement | null = node; el; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (el.hidden || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return '';
    }
    return node.textContent;
  }).join('\n');
}

function frames() {
  return Array.from(stage().querySelectorAll<HTMLElement>('[data-highlight]'), box => ({
    step: box.dataset.highlightStep, failed: box.classList.contains('is-fail'),
  }));
}

it('悬停已通过步骤时不沿用失败现场的整页说明，移回失败步可恢复且结果不变', async () => {
  const unchanged = await openFailure(false);
  expect(notice()).toContain(detail);
  expect(stage().querySelector('[data-highlight]')).toBeNull();
  card('open').dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
  await vi.waitFor(() => displayed('open', blue), { timeout: 2000 });
  expect.soft(notice()).not.toContain(detail);
  expect.soft(stage().querySelector('[data-highlight]')).toBeNull();
  unchanged();
  card('open').dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
  card('approval').dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
  await vi.waitFor(() => displayed('approval', red), { timeout: 2000 });
  expect(notice()).toContain(detail);
  expect(frames()).toEqual([]);
  unchanged();
});

it('切到前一步的正常配图后，旧失败图迟到的 load 不得在新图上补画失败框', async () => {
  const unchanged = await openFailure(true);
  const old = stage().querySelector('img')!;
  expect(frames()).toEqual([{ step: 'approval', failed: true }]);
  card('open').click();
  displayed('open', blue);
  expect(old.isConnected).toBe(false);
  expect(stage().querySelector('[data-highlight]')).toBeNull();
  old.dispatchEvent(new Event('load'));
  displayed('open', blue);
  expect.soft(frames()).toEqual([]);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  displayed('open', blue);
  expect.soft(frames()).toEqual([]);
  unchanged();
  card('approval').click();
  displayed('approval', red);
  expect(frames()).toEqual([{ step: 'approval', failed: true }]);
  unchanged();
});
