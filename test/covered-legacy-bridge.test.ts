import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { expect, it, onTestFinished } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { WsKernel } from '../src/ui/ws-kernel';

it('旧工作台仍能提供原图，普通截图和可见坐标都不能充当已确认的标注', async () => {
  const png = readFileSync('test/fixtures/independent-png/red-2x1-stored.png').toString('base64');
  const rect = { x: 0, y: 0, width: 1, height: 1, visible: true, inViewport: true };
  const legacy = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/kernel-ws' });
  onTestFinished(async () => {
    for (const socket of legacy.clients) socket.terminate();
    await new Promise<void>(resolve => legacy.close(() => resolve()));
  });
  const requests: string[] = [];
  legacy.on('connection', socket => socket.on('message', data => {
    // 旧服务忽略额外参数。传入新的标注要求也只能得到无框图片和普通几何坐标。
    const { id, method } = JSON.parse(String(data));
    requests.push(method);
    const result = method === 'screenshot' ? { __base64: png } : method === 'locateVisual' ? rect : undefined;
    socket.send(JSON.stringify(result ? { id, ok: true, result } : { id, ok: false, error: '旧服务不支持此请求' }));
  }));
  await once(legacy, 'listening');
  const address = legacy.address();
  if (!address || typeof address === 'string') throw new Error('未取得测试服务端口');
  const kernel = new WsKernel(`ws://127.0.0.1:${address.port}/kernel-ws`, { createSocket: url => new WebSocket(url) });
  onTestFinished(() => kernel.close());
  const highlight = { role: 'button', name: '确认订单' };
  await expect(kernel.screenshot()).resolves.toBe(png);
  requests.length = 0;
  const [shot, region] = await Promise.allSettled([
    kernel.screenshot({ highlight }), kernel.locateVisual(highlight),
  ]);
  expect.soft(shot.status).toBe('rejected');
  if (region.status === 'fulfilled') expect.soft(region.value).toMatchObject({ visible: false });
  for (const reply of [shot, region]) if (reply.status === 'rejected') {
    expect(reply.reason).toBeInstanceOf(Error);
    expect(String(reply.reason)).not.toMatch(/TypeError|超时|timeout|timed out/i);
  }
  expect(requests.length).toBeGreaterThan(0);
  expect.soft(requests).not.toContain('screenshot');
  await expect(kernel.screenshot()).resolves.toBe(png);
});
