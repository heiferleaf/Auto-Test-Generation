import { describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runScript } from '../src/executor/executor';
import { importScript } from '../src/script/io';
import type { Assertion, Script, Step } from '../src/types/step';
import { assertRunnableScript } from '../src/ui/bridge-server';

const whole = { kind: 'textContains', value: '已完成' } as const;
const scoped = { ...whole, locator: { css: '#current' } };
const outer = { css: '#history' };
const check = { id: 'verify-receipt', source: 'agent' } as const;
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const script = (...steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps });
const skipped = (leaf: Step): Step => ({
  id: 'optional', type: 'snapshot', source: 'agent',
  control: { kind: 'if', condition: { kind: 'exists', locator: { css: '#missing' } } },
  children: [leaf],
});

// 通过导入的草稿可带有 Step.params 未声明的误填字段。
function withParamLocator(step: Step): Step {
  const params: Step['params'] & { locator: typeof outer } = { ...step.params, locator: outer };
  return { ...step, params };
}

function orders(current = '处理中') {
  const events: string[] = [];
  const snapshot = vi.fn(async () => []);
  const evaluate = vi.fn(async () => null);
  const region = (css: string | undefined) =>
    css === '#current' ? current : css === '#history' ? '历史记录已完成' : null;
  const adapter: CdpAdapter = {
    async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget() {},
    async click(locator) { events.push('click ' + locator.css); },
    async fill() {}, async select() {}, async hover() {}, async wait() {}, eval: evaluate, snapshot,
    async query({ css }) {
      events.push('query ' + css);
      const text = region(css);
      return text === null ? null : { text, visible: true };
    },
    async pageText(css) {
      events.push('read ' + (css ?? 'page'));
      return css === undefined ? '历史记录已完成\n当前订单' + current : region(css);
    },
  };
  return { adapter, events, snapshot, evaluate };
}

function expectCurrentOnly(events: string[], ...then: string[]) {
  // 适配器可在查询时返回正文，也可以单独读取同一区域。
  const query = 'query #current';
  const read = 'read #current';
  expect([[query], [read], [query, read], [read, query]].map(calls => [...calls, ...then])).toContainEqual(events);
}

const conditions: { name: string; field: string; leaf: (assertion: Assertion) => Step }[] = [
  { name: 'assert.expect', field: 'expect.locator', leaf: assertion => ({ ...check, type: 'assert', expect: assertion }) },
  { name: 'assert.params', field: 'params.assertion.locator',
    leaf: assertion => ({ ...check, type: 'assert', params: { assertion } }) },
  { name: 'waitUntil.params', field: 'params.assertion.locator',
    leaf: assertion => ({ ...check, type: 'waitUntil', params: { assertion, timeoutMs: 0 } }) },
];

async function refuse(leaf: Step, field: string, unselected: boolean) {
  const draft = script(click('submit'), unselected ? skipped(leaf) : leaf, click('finish'));
  const imported = importScript(JSON.stringify(draft));
  expect(imported).toEqual(draft);
  const { adapter, events, snapshot, evaluate } = orders();
  const failure = await runScript(adapter, imported).then(() => undefined, (error: Error) => error);
  expect.soft(events).toEqual([]);
  expect.soft(snapshot).not.toHaveBeenCalled();
  expect.soft(evaluate).not.toHaveBeenCalled();
  expect.soft(failure).toMatchObject({ stepId: check.id, message: expect.stringContaining(field) });
  const validate = () => assertRunnableScript(imported);
  expect(validate).toThrow(field);
  expect(validate).toThrow(unselected ? /verify-receipt|steps\[1\]\.children\[0\]/ : /verify-receipt|steps\[1\]/);
}

describe.each(conditions)('$name 正文读取范围', ({ leaf, field }) => {
  for (const unselected of [false, true]) {
    const path = unselected ? '未选分支' : '主路径';
    it(path + '误填 step.locator 时保留草稿并在首次点击前拒绝', async () => {
      await refuse({ ...leaf(whole), locator: outer }, field, unselected);
    });
    it(path + '误填 params.locator 时保留草稿并在首次点击前拒绝', async () => {
      await refuse(withParamLocator(leaf(whole)), field, unselected);
    });
  }

  it('未指定区域时仍可读整页', async () => {
    const { adapter, events } = orders();
    const valid = script(leaf(whole), click('finish'));
    assertRunnableScript(valid);
    await runScript(adapter, valid);
    expect(events).toEqual(['read page', 'click #finish']);
  });

  it('内层定位生效，历史记录不能让当前订单通过，当前订单完成后可重跑', async () => {
    const valid = script(withParamLocator({ ...leaf(scoped), locator: outer }), click('finish'));
    assertRunnableScript(valid);
    const pending = orders();
    await expect(runScript(pending.adapter, valid)).rejects.toMatchObject({ stepId: check.id });
    expectCurrentOnly(pending.events);
    const done = orders('已完成');
    await runScript(done.adapter, valid);
    expectCurrentOnly(done.events, 'click #finish');
  });
});

it('修正未选分支后可执行前后动作，不读取该分支的正文', async () => {
  const { adapter, events } = orders();
  const valid = script(click('submit'), skipped({ ...check, type: 'assert', expect: scoped }), click('finish'));
  assertRunnableScript(valid);
  await runScript(adapter, valid);
  expect(events).toEqual(['click #submit', 'query #missing', 'click #finish']);
});

it('assert 的备用条件有限定范围也不能代替生效的 expect 定位', async () => {
  await refuse({ ...check, type: 'assert', locator: outer, expect: whole,
    params: { assertion: scoped } }, 'expect.locator', false);
});

it('assert 的备用整页条件不干扰生效的区域 expect', async () => {
  const { adapter, events } = orders('已完成');
  const valid = script({ ...check, type: 'assert', locator: outer, expect: scoped, params: { assertion: whole } });
  assertRunnableScript(valid);
  await runScript(adapter, valid);
  expectCurrentOnly(events);
});

it('waitUntil 的后置 expect 有定位也不能代替等待条件的定位', async () => {
  await refuse({ ...check, type: 'waitUntil', locator: outer, expect: scoped,
    params: { assertion: whole, timeoutMs: 0 } }, 'params.assertion.locator', false);
});

it('click 的定位只指定操作对象，后置条件仍可读取整页', async () => {
  const { adapter, events } = orders();
  const valid = script({ ...click('submit'), expect: whole }, click('finish'));
  assertRunnableScript(valid);
  await runScript(adapter, valid);
  expect(events).toEqual(['click #submit', 'read page', 'click #finish']);
});
