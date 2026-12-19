import { setImmediate } from 'node:timers/promises';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TargetInfo } from '../src/cdp/targets';
import { contractDom, scriptOf } from './helpers/independent-ui-contract';

const listed: TargetInfo[] = [
  { id: 'nested', type: 'webview', title: '订单' },
  { id: 'billing', type: 'page', title: '账单' },
];
const updated: TargetInfo[] = [listed[0], { id: 'receipt', type: 'page', title: '回单' }];

function heldList() {
  let reply!: (targets: TargetInfo[]) => void;
  const promise = new Promise<TargetInfo[]>(resolve => { reply = resolve; });
  return { reply, promise };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('工作台连接中的草稿与页面生命周期', () => {
  it.each(['连接返回目标列表', '空闲会话刷新目标列表'])('%s时更新窗口选择器，保留正在编辑的字段', async phase => {
    const list = heldList();
    const app = await contractDom(1, undefined, { listedTargets: list.promise });
    try {
      await vi.waitFor(() => {
        expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接');
        expect(app.requests.some(request => request.method === 'listTargets')).toBe(true);
      });
      const options = () => Array.from(app.document.querySelectorAll<HTMLOptionElement>('[data-target-select] option'), option => option.value);
      if (phase === '空闲会话刷新目标列表') {
        list.reply(listed);
        await vi.waitFor(() => expect(options()).toEqual(['nested', 'billing']));
      }
      const original = scriptOf({ id: 'approval', type: 'waitUntil', source: 'agent', target: 'nested', params: { assertion: { kind: 'textContains', value: '草稿' } } });
      app.import(original);
      const group = () => app.document.querySelector<HTMLElement>('[data-cfg-node="approval"]');
      await vi.waitFor(() => expect(group()).toBeTruthy());
      group()!.click();
      app.click('edit');
      const field = () => app.document.querySelector<HTMLInputElement>('[data-edit-field="assertion.value"]')!;
      const draft = '  已审核  ';
      app.set('assertion.value', draft);
      expect((await app.exported()).steps).toEqual(original.steps);
      field().focus();
      if (phase === '连接返回目标列表') list.reply(updated);
      else app.emit('session-state', { sessionId: 'owned-ui-contract', revision: 2, mode: 'idle', connected: true, targets: updated });

      await vi.waitFor(() => expect(options()).toEqual(['nested', 'receipt']));
      expect.soft(field().value).toBe(draft);
      expect.soft(app.document.activeElement === field()).toBe(true);
      expect.soft((await app.exported()).steps).toEqual(original.steps);
      app.click('save-edit');
      expect((await app.exported()).steps[0].params.assertion.value).toBe(draft);
    } finally {
      list.reply(listed);
      await app.close();
    }
  }, 15_000);

  it('窗口关闭时仍在等待目标列表，连接中断不会产生未处理异常', async () => {
    const list = heldList();
    let socketClosed!: () => void;
    const closed = new Promise<void>(resolve => { socketClosed = resolve; });
    class ObservedSocket extends WebSocket {
      constructor(url: string) { super(url); this.once('close', socketClosed); }
    }
    const app = await contractDom(1, undefined, { listedTargets: list.promise, socket: ObservedSocket });
    const errors: unknown[] = [];
    const onUnhandled = (error: unknown) => { errors.push(error); };
    process.on('unhandledRejection', onUnhandled);
    try {
      await vi.waitFor(() => expect(app.requests.some(request => request.method === 'listTargets')).toBe(true));
    } finally {
      try {
        await app.close();
        await closed;
        // Node reports an unhandled rejection after the socket-close callbacks and their microtasks.
        await setImmediate();
      } finally {
        list.reply([]);
        process.off('unhandledRejection', onUnhandled);
      }
    }
    expect(errors).toEqual([]);
  });
});
