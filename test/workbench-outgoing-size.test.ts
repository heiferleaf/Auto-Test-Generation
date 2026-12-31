import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { Script } from '../src/types/step';
import { WsKernel } from '../src/ui/ws-kernel';
import { recoveryServer } from './helpers/online-recovery-server';

const limit = vi.hoisted(() => 4096);
vi.mock('../src/session/transfer-limit', async original => ({
  ...await original<typeof import('../src/session/transfer-limit')>(), WORKBENCH_MESSAGE_BYTES: limit,
}));

const small = readFileSync(new URL('./fixtures/independent-png/blue-2x1-stored.png', import.meta.url));
const large = PNG.sync.write(new PNG({ width: 32, height: 32, fill: true }), { deflateLevel: 0 });
const draft = (name: string, image: Buffer = small, button = '打开订单'): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name },
  steps: [{ id: 'open', type: 'click', source: 'agent', locator: { role: 'button', name: button } }],
  shots: { open: 'data:image/png;base64,' + image.toString('base64') },
});
const sizeError = /过大|太大|超出|超过|超限|上限/;
const notRun = /(?:未|没有|并未|不会)(?:开始|发起|进行|实际)?(?:运行|执行|回放)|(?:运行|执行|回放)(?:尚未|未|没有)开始/;

it.each(['首次连接', '手动重连'])('%s后带图整稿超限，零派发且提示未运行，能保存原稿并在同一连接运行小稿', async mode => {
  const port = 9137;
  const ui = await recoveryServer({
    sessionId: 'order-desk', revision: 1, connected: true, connectedPort: port, mode: 'idle',
    targets: [{ id: 'orders', type: 'page', title: '订单窗口' }], script: draft('初始稿'),
  });
  const status = () => ui.doc.querySelector('[data-conn-status]')?.textContent;
  const card = () => ui.doc.querySelector<HTMLElement>('[data-cfg-node="open"]');
  const ready = () => vi.waitFor(() => {
    expect(status()).toBe('已连接');
    expect(card()).toBeTruthy();
    expect(ui.deliveries.some(r => r.method === 'listTargets')).toBe(true);
    expect(ui.button('run-all')?.disabled).toBe(false);
  });
  await ready();
  if (mode === '手动重连') {
    ui.clients[0].terminate();
    await vi.waitFor(() => {
      expect(ui.active()).toBe(0);
      expect(status()).not.toBe('已连接');
    });
    ui.click('reconnect');
    await ready();
  }
  const connection = mode === '手动重连' ? 2 : 1;
  const client = ui.clients[connection - 1];
  const sameConnection = () => {
    expect(ui.clients).toHaveLength(connection);
    expect(client.readyState).toBe(WebSocket.OPEN);
    expect(ui.active()).toBe(1);
    expect(status()).toBe('已连接');
  };
  const original = draft('带大图的订单', large, '查看甲单');
  expect(Buffer.byteLength(JSON.stringify(original))).toBeGreaterThan(limit);
  expect(Buffer.byteLength(JSON.stringify({ ...original, shots: undefined }))).toBeLessThan(limit);
  ui.importDraft(original);
  await vi.waitFor(() => expect(card()?.textContent).toContain('查看甲单'));
  await ui.flush();
  sameConnection();
  // 同时看发送与收件，不能用断线丢包、删图后重试或改发单步替代本地拒绝。
  const sent = vi.spyOn(client, 'send');
  const reads = ['session.state', 'listTargets', 'refreshTargets', 'screenshot', 'locateVisual'];
  const start = ui.deliveries.length;
  const writes = () => ui.deliveries.slice(start).filter(r => !reads.includes(r.method));
  const notices = () => Array.from(ui.doc.querySelectorAll<HTMLElement>(
    '[data-run-notice], [role="alert"], [role="status"], [aria-live], [data-banner]',
  )).filter(node => !node.closest('[hidden], [aria-hidden="true"]') && getComputedStyle(node).display !== 'none')
    .map(node => node.textContent?.trim() ?? '').filter(text => sizeError.test(text));

  async function blocked(script: Script) {
    const offset = sent.mock.calls.length;
    const before = writes().length;
    ui.click('run-all');
    await vi.waitFor(() => expect(notices().length > 0 || writes().length > before).toBe(true));
    await ui.flush();
    const methods = sent.mock.calls.slice(offset).map(([raw]) => JSON.parse(String(raw)).method);
    expect(methods.filter(method => !reads.includes(method))).toEqual([]);
    expect(writes()).toHaveLength(before);
    expect(notices().join(' ')).toMatch(notRun);
    expect(notices().join(' ')).not.toMatch(/结果未确认|结果未知|TRANSPORT_CLOSED|iVBORw0KGgo/);
    expect(card()?.dataset.cfgStatus).toBe('pending');
    sameConnection();
    const download = vi.mocked(ui.doc.defaultView!.HTMLAnchorElement.prototype.click);
    const count = download.mock.calls.length;
    expect(await ui.exported()).toEqual(script);
    expect(download).toHaveBeenCalledTimes(count + 1);
  }
  await blocked(original);
  expect(writes()).toEqual([]);

  const next = draft('较小的订单', small, '查看乙单');
  ui.importDraft(next);
  await vi.waitFor(() => expect(card()?.textContent).toContain('查看乙单'));
  ui.click('run-all');
  await vi.waitFor(() => {
    expect(writes()).toHaveLength(1);
    expect(ui.button('run-all')?.disabled).toBe(false);
  });
  await ui.flush();
  sameConnection();
  expect(writes().map(r => [r.connection, r.method, r.args?.[0]])).toEqual([[connection, 'playback', next]]);
  const frames = sent.mock.calls.map(([raw]) => JSON.parse(String(raw))).filter(r => r.method === 'playback');
  expect(frames).toHaveLength(1);
  expect(frames[0].expectedPort).toBe(port);
  expect(frames[0].args[0]).toEqual(next);

  // 第二个反例只有算入预期端口才会越界。换成等宽的按钮名来确认导入已完成。
  const fill = limit + 1 - Buffer.byteLength(JSON.stringify(frames[0]));
  const near = draft(next.app.name + 'x'.repeat(fill), small, '查看丙单');
  frames[0].args[0] = near;
  expect(Buffer.byteLength(JSON.stringify(frames[0]))).toBe(limit + 1);
  expect(Buffer.byteLength(JSON.stringify({ ...frames[0], expectedPort: undefined }))).toBeLessThan(limit);
  ui.importDraft(near);
  await vi.waitFor(() => expect(card()?.textContent).toContain('查看丙单'));
  await blocked(near);
  expect(writes()).toHaveLength(1);
}, 15_000);

// 只替换浏览器的套接字。自动应答每条实际发出的请求，错误发送会直接表现为成功。
class EchoSocket {
  readonly frames: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  constructor() { queueMicrotask(() => this.onopen?.()); }
  send(raw: string) {
    this.frames.push(raw);
    const { id } = JSON.parse(raw);
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id, ok: true, result: { ok: true } }) }));
  }
  close() { this.onclose?.({ code: 1000 }); }
}

it.each(['a', '订', '📦'])('完整回放请求按 UTF-8 计算 %s，等于上限可发，多一字节拒绝且不留等待', async unit => {
  let closeKernel: (() => void) | undefined;
  onTestFinished(() => {
    try { closeKernel?.(); } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let socket!: EchoSocket;
  vi.stubGlobal('WebSocket', class extends EchoSocket { constructor() { super(); socket = this; } });
  const kernel = new WsKernel('ws://controlled/kernel-ws');
  closeKernel = () => kernel.close();
  const plan = { open: { target: 'orders', highlight: { role: 'button', name: '打开订单' } } };
  const run = (script: Script) => kernel.playback(script, 'open', plan);
  // 以实际首帧计入请求号、起点、截图计划与 JSON 转义，独立用 Node 计算字节。
  const prefix = 'order"\\';
  await expect(run(draft(prefix))).resolves.toEqual({ ok: true });
  expect(socket.frames).toHaveLength(1);
  const room = limit - Buffer.byteLength(socket.frames[0]);
  const width = Buffer.byteLength(unit);
  const name = prefix + unit.repeat(Math.floor(room / width)) + 'x'.repeat(room % width);
  const exact = draft(name);
  await expect(run(exact)).resolves.toEqual({ ok: true });
  expect(socket.frames).toHaveLength(2);
  const raw = socket.frames[1];
  expect(Buffer.byteLength(raw)).toBe(limit);
  const frame = JSON.parse(raw);
  expect(frame.method).toBe('playback');
  expect(frame.args).toEqual([exact, 'open', plan]);
  const over = draft(name + 'x');
  expect(Buffer.byteLength(JSON.stringify(over))).toBeLessThan(limit);
  frame.args[0] = over;
  expect(Buffer.byteLength(JSON.stringify(frame))).toBe(limit + 1);
  if (width > 1) expect(JSON.stringify(frame).length).toBeLessThan(limit);
  await expect(run(over)).rejects.toThrow(sizeError);
  expect(socket.frames).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
  const later = draft('订单 732');
  await expect(run(later)).resolves.toEqual({ ok: true });
  expect(socket.frames).toHaveLength(3);
  expect(JSON.parse(socket.frames[2]).args).toEqual([later, 'open', plan]);
});
