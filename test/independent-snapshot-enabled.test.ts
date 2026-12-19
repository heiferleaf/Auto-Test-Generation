import { describe, expect, it } from 'vitest';
import type { SerializedNode } from '../src/cdp/adapter';
import { readElementSource, SNAPSHOT_COLLECT } from '../src/cdp/dom-query';
import { independentDom } from './helpers/independent-dom';

const form = `
  <button data-testid="native" disabled>发布</button>
  <button data-testid="aria" aria-disabled="true">预览</button>
  <div role="button" data-testid="custom" aria-disabled="true">归档</div>
  <fieldset disabled>
    <legend><span><button data-testid="unlock">解锁</button></span></legend>
    <div><button data-testid="save" aria-disabled="false">保存</button></div>
  </fieldset>
  <button data-testid="cancel" aria-disabled="false">取消</button>`;

describe('交互快照和单对象读取反映同一可用状态', () => {
  it.each([
    ['native', false], ['aria', false], ['custom', false],
    ['unlock', true], ['save', false], ['cancel', true],
  ] as const)('%s 可见，enabled 为 %s', (testId, enabled) => {
    const { window } = independentDom(form);
    try {
      const clicks = { count: 0 };
      window.document.addEventListener('click', () => clicks.count++);
      const nodes: SerializedNode[] = window.eval(SNAPSHOT_COLLECT);
      const query: SerializedNode = window.eval(readElementSource({ testId }));
      const expected = { testId, enabled, visible: true, role: 'button' };
      expect.soft(nodes.filter(node => node.testId === testId)).toEqual([expect.objectContaining(expected)]);
      expect.soft(query).toMatchObject(expected);
      expect(clicks.count).toBe(0);
    } finally {
      window.close();
    }
  });
});
