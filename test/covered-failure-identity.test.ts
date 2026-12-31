import { PNG } from 'pngjs';
import { expect, it, vi } from 'vitest';
import type { ScreenshotOptions } from '../src/cdp/contracts';
import { runCli } from '../src/cli';
import { KernelSession } from '../src/session/kernel-session';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import { SCRIPT_SCHEMA, type Locator, type Script } from '../src/types/step';

const box = { x: 12, y: 10, width: 48, height: 24, visible: true, inViewport: true };
const locator = { css: '#confirm' };
const cause = '订单已取消，拒绝提交';

it.each([
  ['原位', '原位'], ['遮挡', '原位'], ['原位', '遮挡'], ['原位', '移位'],
  ['原位', '变宽'], ['查询异常', '原位'], ['原位', '查询异常'],
])('失败截图取像前%s、返回时%s，保留现场和本次失败，不重做动作', async (before, after) => {
  const scene = new PNG({ width: 160, height: 60 });
  scene.data.fill(255);
  const preview = PNG.sync.write(scene);
  scene.data[0] = before === '遮挡' ? 20 : 180;
  const png = PNG.sync.write(scene);
  let rejected = false;
  const captureFailure = vi.fn(async () => png);
  const adapter = {
    connect: async () => undefined,
    disconnect: async () => undefined,
    getConnectionState: () => ({ connected: true }),
    listTargets: () => [{ id: 'orders', type: 'page', title: '订单' }],
    selectTarget: async () => undefined,
    click: vi.fn(async () => { rejected = true; throw new Error(cause); }),
    playback: async (script: Script) => runCli({ adapter: adapter as unknown as KernelAdapter, script }),
    screenshot: async (opts?: ScreenshotOptions) => rejected && !opts?.highlight ? captureFailure() : preview,
    locateVisual: async (loc: Locator, purpose?: 'highlight') => {
      if (loc.css !== locator.css) throw new Error('定位到其他对象');
      // 仅测量几何位置时，面板下的控件仍有正常的布局矩形。
      const state = captureFailure.mock.calls.length ? after : before;
      if (state === '查询异常') throw new Error('取景位置查询失败');
      if (state === '遮挡' && purpose === 'highlight') return { ...box, visible: false };
      if (state === '移位') return { ...box, x: 96 };
      if (state === '变宽') return { ...box, width: 70 };
      return { ...box };
    },
  };
  const session = new KernelSession(adapter as unknown as KernelAdapter, () => undefined);
  try {
    const result = await session.playback({ schema: SCRIPT_SCHEMA, app: { name: '订单' }, steps: [
      { id: 'confirm', type: 'click', target: 'orders', source: 'agent', locator },
    ] });
    expect(result).toMatchObject({ ok: false, failedStepId: 'confirm', error: expect.stringContaining(cause) });
    expect(adapter.click).toHaveBeenCalledOnce();
    expect(captureFailure).toHaveBeenCalledOnce();
    const failure = session.state.run?.failure;
    expect(failure).toMatchObject({ stepId: 'confirm', target: 'orders', pngBase64: png.toString('base64') });
    expect(failure?.rect).toEqual(before === '原位' && after === '原位' ? box : undefined);
  } finally { session.dispose(); }
});
