import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { recoveryServer } from './helpers/online-recovery-server';

const targets = [
  { id: 'main', type: 'page', title: '订单' },
  { id: 'receipt', type: 'webview', title: '回单' },
];
const image = readFileSync(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url));
const draft = (value = '原文'): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: '订单' },
  shots: { open: 'data:image/png;base64,' + image.toString('base64') },
  steps: [{ id: 'open', source: 'agent', type: 'waitUntil', target: 'main',
    params: { assertion: { kind: 'textContains', value } } }],
});
const typed = '  仍在编辑的回单  ';
const confirmed = targets[0].id;
const next = targets[1].id;

function visibleText(element: Element): string {
  const style = element.ownerDocument.defaultView!.getComputedStyle(element);
  if (element.matches('[hidden], [aria-hidden="true"]') || style.display === 'none' ||
      style.visibility === 'hidden' || style.opacity === '0') return '';
  return Array.from(element.childNodes, node => node.nodeType === 1 ? visibleText(node as Element)
    : node.nodeType === 3 ? node.textContent : '').join('');
}

async function editing() {
  const ui = await recoveryServer({ sessionId: 'orders', revision: 1, connectedPort: 9123,
    connected: true, targets, mode: 'idle', script: draft() });
  const { doc } = ui;
  const selection = () => doc.querySelector<HTMLSelectElement>('[data-target-select]')!;
  const field = () => doc.querySelector<HTMLInputElement>('[data-edit-field="assertion.value"]');
  const calls = () => ui.deliveries.filter(request => request.method === 'selectTarget');
  await vi.waitFor(() => {
    expect(selection()?.options.length).toBe(2);
    expect(doc.querySelector('[data-cfg-node="open"]')).toBeTruthy();
    expect(ui.deliveries.some(request => request.method === 'listTargets')).toBe(true);
  });
  await ui.flush();
  doc.querySelector<HTMLElement>('[data-cfg-node="open"]')!.click();
  ui.click('edit');
  field()!.value = typed;
  field()!.dispatchEvent(new Event('input', { bubbles: true }));
  expect(selection().value).toBe(confirmed);
  expect(field()?.value).toBe(typed);
  function check(id: string) {
    expect.soft(selection().value).toBe(id);
    expect.soft(field()?.value).toBe(typed);
  }
  async function choose(id: string, previous = confirmed) {
    const before = calls().length;
    const release = ui.hold('selectTarget');
    const select = selection();
    expect(select.disabled).toBe(false);
    select.value = id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    check(previous);
    await vi.waitFor(() => expect(calls()).toHaveLength(before + 1));
    const request = calls()[before];
    expect(request.args).toEqual([id]);
    check(previous);
    return async (error?: string) => {
      const socket = ui.clients[request.connection - 1];
      let delivered = 0;
      const observe = (raw: unknown) => { if (JSON.parse(String(raw)).id === request.id) delivered++; };
      socket.on('message', observe);
      try {
        // 失败时保持服务端成功包挂起，按实际收到的请求编号投递拒绝回执。
        if (error) socket.emit('message', Buffer.from(JSON.stringify({ id: request.id, ok: false, error })), false);
        else release();
        await ui.flush();
        expect(delivered).toBe(1);
      } finally { socket.off('message', observe); }
    };
  }
  async function save() {
    expect((await ui.exported()).steps).toEqual(draft().steps);
    ui.click('save-edit');
    expect((await ui.exported()).steps).toEqual(draft(typed).steps);
    expect(ui.deliveries.filter(request => request.method === 'playback')).toEqual([]);
  }
  return { ui, check, choose, calls, save };
}

it('远端确认后才标记新界面，再次切换被拒时保留上次确认值、提示原因并能保存输入', async () => {
  const { ui, check, choose, calls, save } = await editing();
  const confirm = await choose(next);
  await confirm();
  check(next);
  const reject = await choose(confirmed, next);
  const reason = '该窗口已关闭，无法切换';
  await reject(reason);
  expect.soft(visibleText(ui.doc.body)).toContain('窗口已关闭');
  check(next);
  expect(calls().map(request => request.args)).toEqual([[next], [confirmed]]);
  await save();
}, 15_000);

it.each(['成功', '失败'])('断线重连后旧界面选择的%s回执不能改变当前选择或报旧错误', async outcome => {
  const { ui, check, choose, save } = await editing();
  const late = await choose(next);
  ui.publish({ connected: false, targets: [] });
  await ui.flush();
  const connection = () => ui.doc.querySelector('[data-conn-status]')!;
  expect(connection()).toBeTruthy();
  expect(visibleText(connection())).toMatch(/未连接|未连上|断开|断线|失联|掉线|离线|连接.{0,5}(?:失败|中断|不可用)/);
  ui.publish({ connected: true, targets });
  await ui.flush();
  expect(visibleText(connection())).toContain('已连接');
  check(confirmed);
  const reason = '上一条连接的切换已拒绝';
  await late(outcome === '失败' ? reason : undefined);
  check(confirmed);
  expect(ui.doc.body.textContent).not.toContain(reason);
  await save();
}, 15_000);
