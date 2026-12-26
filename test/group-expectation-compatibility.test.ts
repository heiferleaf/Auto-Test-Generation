import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { KernelSession } from '../src/session/kernel-session';
import type { Locator, Script } from '../src/types/step';
import type { BridgeAdapter } from '../src/ui/bridge-server';

it('retains an unmarked failure PNG when a legacy adapter cannot identify which group check failed', async () => {
  const png = readFileSync('test/fixtures/independent-png/red-2x1-stored.png');
  const script: Script = {
    schema: 'electron-auto-test/step/v2', app: { name: 'Queue' }, steps: [{
      id: 'route', type: 'assert', source: 'agent', target: 'desk',
      control: { kind: 'if', condition: { kind: 'exists', locator: { css: '#pending' } } },
      children: [{ id: 'send', type: 'click', source: 'agent', locator: { css: '#send' }, target: 'desk' }],
      expect: { kind: 'exists', locator: { css: '#receipt' } },
    }],
  };
  // Both candidate regions are visible and locatable. A missing rectangle must result from uncertainty.
  const locateVisual = async (locator: Locator) => ({
    x: locator.css === '#pending' ? 0 : 1, y: 0, width: 1, height: 1, visible: true, inViewport: true,
    viewportWidth: 2, viewportHeight: 1,
  });
  const unexpected = () => { throw new Error('Unexpected adapter operation'); };
  const playback = vi.fn(async () => ({ ok: false, failedStepId: 'route', error: '读取失败' }));
  const adapter: BridgeAdapter = {
    connect: async () => {}, disconnect: async () => {}, selectTarget: () => {},
    listTargets: () => [{ id: 'desk', type: 'page', title: 'Queue', isMain: true }],
    playback, screenshot: async () => png, locateVisual,
    click: unexpected, query: unexpected, fill: unexpected, select: unexpected, hover: unexpected,
    wait: unexpected, snapshot: unexpected, eval: unexpected, startPick: unexpected, cancelPick: unexpected,
    startRecording: unexpected, stopRecording: unexpected,
  };
  const session = new KernelSession(adapter, () => {});
  const result = await session.playback(script);
  expect(playback).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ ok: false, failedStepId: 'route', error: '读取失败' });
  const failure = session.state.run?.failure;
  expect(failure).toMatchObject({ stepId: 'route', target: 'desk', pngBase64: png.toString('base64') });
  expect.soft(failure?.rect).toBeUndefined();
  const reason = failure?.error ?? '';
  expect.soft(reason).toMatch(/(?:阶段|环节)(?:未确认|未知|不明|不确定|无法确定)|(?:无法|不能)(?:确认|确定|区分|判断).*(?:阶段|判断.*(?:期望|后置))/);
  expect.soft(reason).toMatch(/(?:无法|不能)(?:确定|确认|选择|判定).*高亮|高亮(?:对象|区域|位置).*(?:不确定|未确认|无法确定)/);
});
