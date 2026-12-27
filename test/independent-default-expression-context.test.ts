import { expect, it, onTestFinished, vi } from 'vitest';
import { ContextFixture } from './helpers/independent-default-operation-context';

it('主页面的只读表达式随真实操作和 DOM 变化，不借用同名客页的状态', async () => {
  const desk = new ContextFixture();
  onTestFinished(async () => {
    try { await desk.stop(); }
    finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });
  await desk.start();
  desk.adapter.selectTarget(desk.mainId);
  const start = desk.trace.length;
  const expression = 'window.actionCount === 1 && document.getElementById("status").textContent === "completed:" + document.title + ":1"';
  const read = () => desk.adapter.readExpression(expression);
  const answers = () => [desk.a, desk.b].map(surface => surface.window.eval(expression));
  // 首读时只有客页满足条件，误读客页或合并两页答案都应立刻暴露。
  desk.b.window.document.getElementById('manage').click();
  expect(answers()).toEqual([false, true]);
  await expect(read()).resolves.toBe(false);
  desk.b.window.document.getElementById('manage').click();
  await desk.adapter.click({ css: '#manage' });
  expect(answers()).toEqual([true, false]);
  await expect(read()).resolves.toBe(true);
  desk.a.window.document.getElementById('status').textContent = 'archived';
  await expect(read()).resolves.toBe(false);
  expect(desk.counts()).toEqual({ A: 1, B: 2 });
  expect(desk.trace.filter(event => event.operation === 'read-expression').map(event => event.object))
    .toEqual(['A', 'A', 'A']);

  const guestReceipt = 'document.getElementById("status").textContent === "guest approved"';
  desk.b.window.document.getElementById('status').textContent = 'guest approved';
  const statuses = () => [desk.a, desk.b].map(surface => surface.window.document.getElementById('status').textContent);
  expect([desk.a, desk.b].map(surface => surface.window.eval(guestReceipt))).toEqual([false, true]);
  await expect(desk.adapter.readExpression(guestReceipt)).resolves.toBe(false);
  expect(statuses()).toEqual(['archived', 'guest approved']);
  expect(desk.counts()).toEqual({ A: 1, B: 2 });
  expect(desk.trace.filter(event => event.operation === 'read-expression').map(event => event.object))
    .toEqual(['A', 'A', 'A', 'A']);
  expect(desk.trace.slice(start).filter(event => event.object === 'B' &&
    ['Runtime.evaluate', 'Runtime.callFunctionOn'].includes(event.operation))).toEqual([]);
});
