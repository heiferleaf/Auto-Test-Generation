import { describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { ScriptEditor } from '../src/editor/editor';
import { runScript } from '../src/executor/executor';
import { wrap } from '../src/script/edit';
import type { Locator, Script, Step } from '../src/types/step';
import { assertRunnableScript } from '../src/ui/bridge-server';
import { makeMockKernel } from './mock-kernel';

const click = (id: string): Step => ({
  id, type: 'click', source: 'agent', locator: { testId: id }, meta: { note: '操作 ' + id },
});
const sequence = (id: string, ...children: Step[]): Step => ({
  id, type: 'wait', source: 'manual', control: { kind: 'sequence', name: id }, children,
});
const loop = (id: string, ...children: Step[]): Step => ({
  ...sequence(id, ...children), control: { kind: 'while', name: id, loopCount: 2 },
});
const receipt = () => ({ kind: 'exists', locator: { testId: 'receipt' } } as const);
const checked = (id: string, ...children: Step[]): Step => ({ ...sequence(id, ...children), expect: receipt() });
const choose = (yes: Step, no: Step): Step => ({
  ...sequence('decision', yes, no),
  control: { kind: 'if', condition: { kind: 'exists', locator: { testId: 'ready' } } },
});
const draft = (...steps: Step[]): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: '订单' }, note: '保留原说明', steps,
});

function nodes(steps: Step[]): Step[] {
  return steps.flatMap(step => [step, ...nodes(step.children ?? [])]);
}

function expectNewGroups(before: Script, after: Script, count: number) {
  const original = nodes(before.steps).map(step => step.id);
  const result = nodes(after.steps);
  const current = result.map(step => step.id);
  expect(current).toHaveLength(original.length + count);
  expect(new Set(current).size).toBe(current.length);
  expect(current).toEqual(expect.arrayContaining(original));
  for (const id of current) expect(id).toMatch(/\S/);
  // 新组及其分支不应继承旧组的目标、结束校验或执行条件。
  for (const step of result.filter(step => !original.includes(step.id))) {
    expect(step.target).toBeUndefined();
    expect(step.expect).toBeUndefined();
    expect(step.control?.condition).toBeUndefined();
    expect(step.control?.loopCount ?? 1).toBe(1);
  }
}

// 使用执行器的实际派发顺序，防止未走的分支、重复操作或提前校验被最终树形掩盖。
async function trace(script: Script, ready: boolean | boolean[]) {
  const adapter = makeMockKernel();
  const events: string[] = [];
  let decision = 0;
  adapter.query.mockImplementation(async (locator: Locator) => {
    events.push('?' + locator.testId);
    if (locator.testId === 'receipt') return { visible: true };
    expect(locator.testId).toBe('ready');
    return (typeof ready === 'boolean' ? ready : ready[decision++]) ? { visible: true } : null;
  });
  adapter.click.mockImplementation(async (locator: Locator) => { events.push('!' + locator.testId); });
  await runScript(adapter as unknown as CdpAdapter, script);
  return events;
}

function nestedBoundaries(): Script {
  const first = choose(sequence('yes-1', click('left-1')), sequence('no-1', click('right-1')));
  const second = choose(sequence('yes-2', click('left-2')), sequence('no-2', click('right-2')));
  return draft(
    loop('outer-loop', click('outer-action'), loop('inner-loop', click('inner-action')),
      first, { ...second, id: 'decision-2' },
      { ...loop('checked-loop', click('third-action')), expect: receipt() },
      { ...choose(sequence('yes-3', click('left-3')), sequence('no-3', click('right-3'))),
        id: 'decision-3', expect: receipt() }),
    checked('outer-check', click('outer-save'), checked('inner-check', click('inner-save'))),
  );
}

function boundaries(): Script {
  return draft(
    click('outside'),
    loop('repeat-a', click('other-round'), choose(
      sequence('path-7', sequence('plain', click('left'))),
      sequence('path-2', click('right')),
    )),
    loop('repeat-b', click('another')),
    checked('verify-a', sequence('detail', click('submit'))),
    checked('verify-b', click('confirm')),
    click('finish'),
  );
}

describe.each([
  { name: 'wrap', pack: wrap, branches: 2 },
  { name: 'ScriptEditor.wrap', pack: ScriptEditor.wrap, branches: 1 },
])('$name 编组保留执行范围', ({ name, pack, branches }) => {
  it.each(['sequence', 'while', 'if'] as const)('同一毫秒内两次编成 %s，所有组与子分支标识唯一，整稿可运行', async kind => {
    const input = draft(click('a'), click('b'), click('c'), click('d'));
    let output: Script;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'));
      const once = pack(input, ['a', 'b'], kind);
      const original = structuredClone(once);
      output = pack(once, ['c', 'd'], kind);
      expect(once).toEqual(original);
      expect(output.steps[0]).toEqual(original.steps[0]);
    } finally {
      vi.useRealTimers();
    }
    expect(input).toEqual(draft(click('a'), click('b'), click('c'), click('d')));
    expectNewGroups(input, output, 2 * (kind === 'if' ? 1 + branches : 1));
    expect(output.steps.map(step => step.control?.kind)).toEqual([kind, kind]);
    const playable = structuredClone(output);
    // 新建选择组后，按正常编辑流程补齐用户尚未指定的判断条件。
    if (kind === 'if') {
      for (const group of playable.steps) group.control!.condition = { kind: 'exists', locator: { testId: 'ready' } };
    }
    assertRunnableScript(playable);
    const check = kind === 'if' ? ['?ready'] : [];
    expect(await trace(playable, true)).toEqual([...check, '!a', '!b', ...check, '!c', '!d']);
  });

  it.each([true, false])('循环内选择 %s 分支中的两步，原位成组且只在命中时逐轮执行', async selectedTrue => {
    const make = (body: Step[]) => {
      const yes = sequence('route-3', ...(selectedTrue ? body : [click('other')]));
      const no = sequence('route-9', ...(selectedTrue ? [click('other')] : body));
      return draft(click('start'), loop('batch', click('read'), choose(yes, no), click('end')), click('done'));
    };
    const input = make([click('before'), click('a'), click('b'), click('after')]);
    const before = structuredClone(input);
    const output = pack(input, ['b', 'a'], 'sequence');
    expect(input).toEqual(before);
    expectNewGroups(before, output, 1);
    const branch = output.steps[1]?.children?.[1]?.children?.[selectedTrue ? 0 : 1];
    expect(branch?.id).toBe(selectedTrue ? 'route-3' : 'route-9');
    const group = branch!.children![1];
    expect(group?.control?.kind).toBe('sequence');
    expect(group.children).toEqual([click('a'), click('b')]);
    expect(output).toEqual(make([click('before'), group, click('after')]));
    const hit = ['!read', '?ready', '!before', '!a', '!b', '!after', '!end'];
    const miss = ['!read', '?ready', '!other', '!end'];
    expect(await trace(output, selectedTrue)).toEqual(['!start', ...hit, ...hit, '!done']);
    expect(await trace(output, !selectedTrue)).toEqual(['!start', ...miss, ...miss, '!done']);
    expect(await trace(output, [selectedTrue, !selectedTrue])).toEqual(['!start', ...hit, ...miss, '!done']);
  });

  it('同一循环体中编组后仍按原次数执行，未选中的前后动作位置不变', async () => {
    const make = (...body: Step[]) => draft(click('start'), loop('batch', click('read'), ...body, click('end')), click('done'));
    const input = make(click('a'), click('b'));
    const output = pack(input, ['b', 'a'], 'sequence');
    expect(input).toEqual(make(click('a'), click('b')));
    expectNewGroups(input, output, 1);
    const group = output.steps[1]?.children?.[1];
    expect(group?.control?.kind).toBe('sequence');
    expect(group?.children).toEqual([click('a'), click('b')]);
    expect(output).toEqual(make(group!));
    const round = ['!read', '!a', '!b', '!end'];
    expect(await trace(output, true)).toEqual(['!start', ...round, ...round, '!done']);
  });

  it.each(['sequence', 'while', 'if'] as const)('普通顺序组跨层合并为 %s，首项在深处时仍原位插入', kind => {
    const make = (inner: Step[], rest: Step[], tail: Step[]) => draft(
      click('first'), sequence('outer', sequence('inner', click('before'), ...inner, click('after'))),
      click('keep'), sequence('second', ...rest, click('remain')), ...tail, click('last'),
    );
    const input = make([click('a')], [click('b')], [click('c')]);
    const before = structuredClone(input);
    const output = pack(input, ['c', 'a', 'b'], kind);
    expect(input).toEqual(before);
    expectNewGroups(before, output, kind === 'if' ? 1 + branches : 1);
    const group = output.steps[1].children![0].children![1];
    expect(group.control?.kind).toBe(kind);
    const body = [click('a'), click('b'), click('c')];
    if (kind === 'if') {
      expect(group.children).toHaveLength(branches);
      expect(group.children![0].control?.kind).toBe('sequence');
      expect(group.children![0].children).toEqual(body);
      if (branches === 2) expect(group.children![1]).toMatchObject({ control: { kind: 'sequence' }, children: [] });
    } else {
      expect(group.children).toEqual(body);
    }
    expect(output).toEqual(make([group], [], []));
  });

  it.each(['if', 'while'] as const)('在同一分支内跨普通组打包成 %s，保留中间未选项', kind => {
    const make = (first: Step, rest: Step[]) => draft(choose(
      sequence('yes', click('skip')),
      sequence('no', sequence('plain', first, click('stay')), ...rest, click('end')),
    ));
    const input = make(click('a'), [click('b')]);
    const output = pack(input, ['b', 'a'], kind);
    expect(input).toEqual(make(click('a'), [click('b')]));
    expectNewGroups(input, output, kind === 'if' ? 1 + branches : 1);
    const group = output.steps[0]?.children?.[1]?.children?.[0]?.children?.[0];
    expect(group?.control?.kind).toBe(kind);
    if (kind === 'if') {
      expect(group?.children?.map(child => child.control?.kind)).toEqual(Array(branches).fill('sequence'));
      if (branches === 2) expect(group?.children?.[1].children).toEqual([]);
    }
    const body = kind === 'if' ? group?.children?.[0].children : group?.children;
    expect(body).toEqual([click('a'), click('b')]);
    expect(output).toEqual(make(group!, []));
  });

  it('同一循环内的普通顺序组可跨层合并，原组的结束校验仍逐轮在组尾执行', async () => {
    const make = (first: Step, rest: Step[]) => draft(
      loop('batch', checked('verify', sequence('form', first, click('keep')), ...rest), click('next')),
    );
    const input = make(click('a'), [click('b')]);
    const before = structuredClone(input);
    const output = pack(input, ['b', 'a'], 'sequence');
    expect(input).toEqual(before);
    expectNewGroups(before, output, 1);
    const group = output.steps[0].children![0].children![0].children![0];
    expect(group.control?.kind).toBe('sequence');
    expect(group.children).toEqual([click('a'), click('b')]);
    expect(output).toEqual(make(group, []));
    const round = ['!a', '!b', '!keep', '?receipt', '!next'];
    expect(await trace(output, false)).toEqual([...round, ...round]);
  });

  it('条件循环内编组保留显式目标，回到主窗口复查条件并在结束校验失败时停止', async () => {
    const actions = () => ['open', 'submit'].map(id => ({ ...click(id), target: 'detail' }));
    const make = (children: Step[]) => draft({
      ...loop('queue', ...children), target: 'main', expect: receipt(),
      control: { kind: 'while', loopCount: 3, condition: { kind: 'exists', locator: { testId: 'pending' } } },
    }, { ...click('next'), target: 'main' });
    const input = make(actions());
    const output = pack(input, ['submit', 'open'], 'sequence');
    expect(input).toEqual(make(actions()));
    expectNewGroups(input, output, 1);
    const group = output.steps[0].children![0];
    expect(group.control?.kind).toBe('sequence');
    expect(group.children).toEqual(actions());
    expect(output).toEqual(make([group]));

    const adapter = makeMockKernel();
    const events: string[] = [];
    let active = 'unbound';
    let pending = true;
    adapter.selectTarget.mockImplementation((id: string) => { active = id; });
    adapter.click.mockImplementation(async (locator: Locator) => {
      events.push(active + '!' + locator.testId);
      if (active === 'detail' && locator.testId === 'submit') pending = false;
    });
    adapter.query.mockImplementation(async (locator: Locator) => {
      events.push(active + '?' + locator.testId);
      return active === 'main' && pending && locator.testId === 'pending' ? { visible: true } : null;
    });
    await expect(runScript(adapter as unknown as CdpAdapter, output)).rejects.toMatchObject({ stepId: 'queue' });
    expect(events).toEqual(['main?pending', 'detail!open', 'detail!submit', 'main?pending', 'main?receipt']);
  });

  it('整组和后代同时选中时，仅收集一次完整控制组，跨越其内部的分支和循环也不重复执行', async () => {
    const input = boundaries();
    const before = boundaries();
    const selected = ['submit', 'path-7', 'left', 'right', 'verify-a', 'repeat-a', 'decision', 'repeat-b'];
    const output = pack(input, selected, 'sequence');
    expect(input).toEqual(before);
    expectNewGroups(before, output, 1);
    const group = output.steps[1];
    expect(group.control?.kind).toBe('sequence');
    expect(group.children).toEqual(before.steps.slice(1, 4));
    expect(output).toEqual(draft(click('outside'), group, ...before.steps.slice(4)));
    const round = ['!other-round', '?ready', '!left'];
    expect(await trace(output, true)).toEqual([
      '!outside', ...round, ...round, '!another', '!another', '!submit', '?receipt', '!confirm', '?receipt', '!finish',
    ]);
  });

  it.each([
    { title: '真假分支', selection: ['right', 'left'] },
    { title: '分支与外层循环体', selection: ['other-round', 'left'] },
    { title: '循环体和根层', selection: ['outside', 'other-round'] },
    { title: '两个同次数循环', selection: ['another', 'other-round'] },
    { title: '带结束校验的组内外', selection: ['submit', 'finish'] },
    { title: '两个相同结束校验的组', selection: ['confirm', 'submit'] },
    { title: '真分支本身', selection: ['path-7'] },
    { title: '假分支本身和其子项', selection: ['right', 'path-2'] },
    { title: '先选两个可合并项再加跨范围操作', selection: ['outside', 'finish', 'left'] },
    { title: '同一循环中两次选择的真分支', selection: ['left-1', 'left-2'], make: nestedBoundaries },
    { title: '嵌套循环与其外层', selection: ['outer-action', 'inner-action'], make: nestedBoundaries },
    { title: '嵌套结束校验的内外层', selection: ['inner-save', 'outer-save'], make: nestedBoundaries },
    { title: '带结束校验的循环与外层', selection: ['outer-action', 'third-action'], make: nestedBoundaries },
    { title: '带结束校验的选择组与外层', selection: ['outer-action', 'left-3'], make: nestedBoundaries },
  ])('拒绝$title，选择和原稿不变', ({ selection, make = boundaries }) => {
    for (const kind of ['sequence', 'if', 'while'] as const) {
      const input = make();
      const requested = [...selection];
      let output: Script;
      try {
        output = pack(input, requested, kind);
      } catch (error) {
        if (name !== 'wrap' || !(error instanceof Error) ||
            error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError) throw error;
        expect(error.message).toMatch(/分支|循环|校验|断言|期望|范围|边界|跨组|控制流|branch|loop|condition|assertion|scope|boundar|control flow/i);
        output = input;
      }
      expect(input).toEqual(make());
      expect(requested).toEqual(selection);
      expect(output).toEqual(make());
    }
  });
});

it.each(['', '   '])('显式组标识为 %j 时拒绝编组，保留原稿及选中顺序', groupId => {
  const input = draft(click('a'), click('b'));
  const selected = ['b', 'a'];
  const output = ScriptEditor.wrap(input, selected, 'sequence', groupId);
  expect(input).toEqual(draft(click('a'), click('b')));
  expect(selected).toEqual(['b', 'a']);
  expect(output).toEqual(input);
  assertRunnableScript(output);
});

it('显式组标识冲突时不覆盖未选中的嵌套步骤，也不产生重复标识的稿件', async () => {
  const make = () => draft(click('a'), click('b'), sequence('other', click('reserved')));
  const input = make();
  const output = ScriptEditor.wrap(input, ['a', 'b'], 'sequence', 'reserved');
  expect(input).toEqual(make());
  expect(output).toEqual(make());
  assertRunnableScript(output);
  expect(await trace(output, true)).toEqual(['!a', '!b', '!reserved']);
  const allowed = ScriptEditor.wrap(input, ['a', 'b'], 'sequence', 'available');
  expect(allowed.steps[0].id).toBe('available');
  expect(allowed.steps[0].children).toEqual([click('a'), click('b')]);
  expect(allowed.steps.slice(1)).toEqual(make().steps.slice(2));
});
