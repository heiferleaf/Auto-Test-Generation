// 测试先行（M1.5）：验证 visible/titleIs/urlMatches/expr 的真实判定（消除假绿）。
// 用可控 stub adapter 隔离 CDP，覆盖真判断分支。

import { describe, it, expect, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import type { SerializedNode } from '../src/cdp/adapter';
import { runAssertion } from '../src/executor/assert';

function stubAdapter(over: Partial<CdpAdapter> = {}): CdpAdapter {
  return {
    async connect() {}, async disconnect() {}, listTargets: () => [],
    selectTarget() {}, async click() {}, async fill() {}, async select() {},
    async hover() {}, async wait() {}, async eval() { return null; },
    async snapshot() { return []; }, async query() { return null; },
    async pageText() { return null; },
    ...over,
  } as CdpAdapter;
}

describe('真实断言判定（消除假绿）', () => {
  it('titleIs 命中返回 true', async () => {
    const a = stubAdapter({ eval: async (c) => (c === 'document.title' ? 'Demo Login' : null) });
    const r = await runAssertion(a, { kind: 'titleIs', value: 'Demo Login' });
    expect(r.passed).toBe(true);
  });

  it('titleIs 不匹配返回 false', async () => {
    const a = stubAdapter({ eval: async () => 'Other' });
    const r = await runAssertion(a, { kind: 'titleIs', value: 'Demo Login' });
    expect(r.passed).toBe(false);
  });

  it('urlMatches 正则命中返回 true', async () => {
    const a = stubAdapter({ eval: async (c) => (c === 'location.href' ? 'https://x.com/home' : null) });
    const r = await runAssertion(a, { kind: 'urlMatches', value: '/home$/' });
    expect(r.passed).toBe(true);
  });

  it('urlMatches 包含比对命中返回 true', async () => {
    const a = stubAdapter({ eval: async (c) => (c === 'location.href' ? 'https://x.com/login' : null) });
    const r = await runAssertion(a, { kind: 'urlMatches', value: 'login' });
    expect(r.passed).toBe(true);
  });

  it.each(['/home$/', 'login'])('urlMatches rejects a nonmatching URL for %s', async value => {
    const adapter = stubAdapter({ eval: async () => 'https://example.test/other' });
    expect((await runAssertion(adapter, { kind: 'urlMatches', value })).passed).toBe(false);
  });

  it.each([
    { value: '1 + 1 === 2', passed: true },
    { value: '1 > 2', passed: false },
  ])('expr $value 返回 $passed', async ({ value, passed }) => {
    const readExpression = vi.fn(async (_code: string) => passed);
    const evaluate = vi.fn(async () => null);
    const r = await runAssertion(stubAdapter({ readExpression, eval: evaluate }), { kind: 'expr', value });
    expect(r.passed).toBe(passed);
    expect(readExpression.mock.calls).toEqual([[value]]);
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('visible 命中且快照标记为可见返回 true', async () => {
    const nodes: SerializedNode[] = [
      { role: 'button', name: 'Login', visible: true },
    ];
    const a = stubAdapter({ snapshot: async () => nodes });
    const r = await runAssertion(a, { kind: 'visible', locator: { role: 'button', name: 'Login' } });
    expect(r.passed).toBe(true);
  });

  it('visible 命中但快照标记为隐藏返回 false', async () => {
    const nodes: SerializedNode[] = [
      { role: 'button', name: 'Login', visible: false },
    ];
    const a = stubAdapter({ snapshot: async () => nodes });
    const r = await runAssertion(a, { kind: 'visible', locator: { role: 'button', name: 'Login' } });
    expect(r.passed).toBe(false);
  });

  it('visible 无匹配节点返回 false', async () => {
    const a = stubAdapter({ snapshot: async () => [] });
    const r = await runAssertion(a, { kind: 'visible', locator: { role: 'button', name: 'Missing' } });
    expect(r.passed).toBe(false);
  });
});
