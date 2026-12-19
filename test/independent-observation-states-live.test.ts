import { describe, expect, it } from 'vitest';
import { SCRIPT_SCHEMA, type Script } from '../src/types/step';
import { archived, current, locator, orderStyle, outlinedOrders, useOrderSession } from './helpers/independent-order-session';
import type { SerializedNode } from '../src/cdp/adapter';
import { readElementSource } from '../src/cdp/dom-query';

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('公共 MCP 经工作台观察受控 Chrome', () => {
  const session = useOrderSession();
  const { call } = session;

  it('仅给可见的同名按钮画框，脚本走对应分支且只读观察不点击', async () => {
    const { page } = session;
    await page.setContent(`${orderStyle}${archived}${current}
    <output></output><script>document.onclick = () => document.querySelector('output').append('click')</script>`);
    expect.soft(await call('assert.run', { kind: 'visible', locator })).toEqual({ passed: true });
    expect.soft(await call('assert.run', { kind: 'textContains', locator, value: '待支付' })).toEqual({ passed: true });
    expect.soft(await call('assert.run', { kind: 'textContains', locator, value: '已作废' })).toEqual({ passed: false });
    const { pngBase64 } = await call<{ pngBase64: string }>('page.screenshot', { highlight: locator });
    expect.soft(outlinedOrders(pngBase64)).toEqual(['live']);
    const script: Script = {
      schema: SCRIPT_SCHEMA, app: { name: 'orders' }, steps: [{
        id: 'choose', type: 'assert', source: 'agent', control: { kind: 'if', condition: { kind: 'visible', locator } },
        children: [
          { id: 'current', type: 'waitUntil', source: 'agent', params: {
            timeoutMs: 1000, assertion: { kind: 'textContains', locator, value: '待支付' },
          } },
          { id: 'archived', type: 'assert', source: 'agent', expect: { kind: 'exists', locator: { css: '#old' } } },
        ],
      }],
    };
    const result = await call('actions.execute_steps', { script, includeProgress: true });
    expect.soft(result).toMatchObject({ ok: true, progress: { current: 'pass' } });
    expect.soft(result).not.toHaveProperty('progress.archived');
    expect(await page.locator('output').textContent()).toBe('');
    expect(await page.locator('[data-atg-highlight], [data-atg-hl-hit]').count()).toBe(0);
  }, 20_000);

  it.each(['collapsed', 'slotted'])('同名旧按钮在 %s 隐藏区域时，观察和截图只认当前按钮', async mode => {
    const { page } = session;
    const hidden = mode === 'collapsed' ? archived.replace('opacity:0', 'visibility:collapse') :
      archived.replace('style="opacity:0"', 'id="old-section"');
    await page.setContent(`${orderStyle}${hidden}${current}`);
    if (mode === 'slotted') {
      await page.evaluate(() => {
        const root = document.getElementById('old-section')!.attachShadow({ mode: 'open' });
        root.innerHTML = '<div style="opacity:0"><slot></slot></div>';
      });
    }
    const nodes = (await call<SerializedNode[]>('page.snapshot'))
      .filter(node => node.role === locator.role && node.name === locator.name);
    expect.soft(nodes.map(node => [node.text, node.visible])).toEqual([['已作废', false], ['待支付', true]]);
    expect.soft(await page.evaluate(readElementSource(locator))).toMatchObject({ visible: true, text: '待支付', rect: { x: 300 } });
    expect.soft(await call('assert.run', { kind: 'visible', locator })).toEqual({ passed: true });
    expect.soft(await call('assert.run', { kind: 'textContains', locator, value: '待支付' })).toEqual({ passed: true });
    expect.soft(await call('assert.run', { kind: 'textContains', locator, value: '已作废' })).toEqual({ passed: false });
    const { pngBase64 } = await call<{ pngBase64: string }>('page.screenshot', { highlight: locator });
    expect.soft(outlinedOrders(pngBase64)).toEqual(['live']);
  }, 10_000);

  it('真实浏览器报告字段组、首个图例和 ARIA 控件的禁用状态', async () => {
    const { page } = session;
    await page.setContent(`<fieldset disabled>
      <legend><button data-testid="unlock">解锁</button></legend>
      <button data-testid="save">保存</button>
    </fieldset><div role="button" aria-disabled="true" data-testid="preview">预览</div>`);
    const nodes = await call<SerializedNode[]>('page.snapshot');
    for (const [testId, enabled] of Object.entries({ unlock: true, save: false, preview: false })) {
      const expected = { testId, visible: true, enabled };
      expect.soft(nodes.find(node => node.testId === testId)).toMatchObject(expected);
      expect.soft(await page.evaluate(readElementSource({ testId }))).toMatchObject(expected);
    }
  });

  it('零宽 EditContext 只有一个实际宿主时才可借用编辑器区域', async () => {
    const { page } = session;
    await page.setContent(`<div role="code" style="width:320px;height:40px">
      <div role="textbox" aria-label="订单备注" style="width:0;height:20px"></div>
    </div><script>document.querySelector('[role=textbox]').editContext = new EditContext()</script>`);
    const assertion = { kind: 'visible', locator: { role: 'textbox', name: '订单备注', textExact: true } };
    expect(await call('assert.run', assertion)).toEqual({ passed: true });
    await page.evaluate(() => {
      document.body.insertAdjacentHTML('beforeend', '<div hidden role="textbox" aria-label="订单备注"></div>');
    });
    expect(await call('assert.run', assertion)).toEqual({ passed: false });
  });
});
