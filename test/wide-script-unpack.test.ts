import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { ScriptEditor } from '../src/editor/editor';
import { unwrap } from '../src/script/edit';
import type { Script, Step } from '../src/types/step';

const width = 131_072;
const middle = width / 2;

function click(id: string): Step {
  return { id, type: 'click', source: 'manual', locator: { role: 'button', name: `button-${id}` } };
}

function sequence(id: string, children: Step[]): Step {
  return { id, type: 'wait', source: 'manual', control: { kind: 'sequence', name: id }, children };
}

function smallBody(): Step[] {
  return [
    { id: 'subject', type: 'fill', source: 'agent', locator: { testId: 'title' }, params: { value: '一次提交' } },
    click('confirm'),
    { id: 'settle', type: 'wait', source: 'manual', params: { durationMs: 250 } },
  ];
}

function childAt(index: number): Step {
  if (index === middle) return sequence('inner', smallBody());
  return click(`item-${index}`);
}

function branchScript(whenFalse: Step[], whenTrue = [click('already-ready')]): Script {
  const choice: Step = {
    id: 'choice', type: 'wait', source: 'manual',
    control: { kind: 'if', condition: { kind: 'exists', locator: { testId: 'ready' } } },
    children: [
      sequence('true', whenTrue),
      sequence('false', [click('before'), ...whenFalse, click('after')]),
    ],
  };
  const loop: Step = {
    id: 'loop', type: 'wait', source: 'manual', control: { kind: 'while', loopCount: 3 },
    children: [click('start'), choice, click('finish')],
  };
  return {
    schema: 'electron-auto-test/step/v2', app: { name: 'T' }, note: '保留说明',
    steps: [click('first'), loop, click('last')],
  };
}

function smallDraft(position: string, packed: boolean): Script {
  const body = packed ? [sequence('small', smallBody())] : smallBody();
  if (position === '真分支') return branchScript([click('keep-false')], [click('left'), ...body, click('right')]);
  const draft = branchScript([click('keep-false')]);
  if (position === '根层开头') draft.steps.unshift(...body);
  else draft.steps.push(...body);
  return draft;
}

const entries = [
  { name: 'unwrap', unpack: unwrap },
  { name: 'ScriptEditor.unpack', unpack: ScriptEditor.unpack },
];

// Vitest 的工作线程能容纳的函数参数数量可能多于普通 Node 入口。
if (process.argv[2] === '--unpack-wide') {
  const entry = entries.find(item => item.name === process.argv[3]);
  assert.ok(entry);
  const target = process.argv[4];
  assert.ok(target === 'wide' || target === 'inner');
  const children = Array.from({ length: width }, (_, index) => childAt(index));
  const input = branchScript([sequence('wide', children)]);
  const before = JSON.stringify(input);
  const result = entry.unpack(input, target);
  assert.ok(JSON.stringify(input) === before, '拆组改写了原稿');

  const branch = result.steps[1].children![1].children![1].children!;
  const body = target === 'wide' ? branch.slice(1, -1) : branch[1].children!;
  const inner = smallBody();
  assert.equal(body.length, target === 'wide' ? width : width - 1 + inner.length);
  // 仅报告首个错误位置，避免失败时打印整份长稿。按索引重新生成预期，防止原地修改遮住差异。
  const mismatch = body.findIndex((step, index) => {
    if (target === 'wide' || index < middle) return !isDeepStrictEqual(step, childAt(index));
    const expected = inner[index - middle] ?? childAt(index - inner.length + 1);
    return !isDeepStrictEqual(step, expected);
  });
  assert.equal(mismatch, -1, '拆组后首个标识、位置或内容不符的下标');
  const expected = branchScript(target === 'wide' ? body : [sequence('wide', body)]);
  assert.ok(isDeepStrictEqual(result, expected), '拆组改变了外围结构或兄弟步骤');
  process.stdout.write(JSON.stringify({ name: entry.name, target, count: body.length }));
} else {
  const { describe, expect, it, onTestFinished } = await import('vitest');

  describe.each(entries)('$name', ({ name, unpack }) => {
    it.each([
      { target: 'wide', title: '大组只提升到循环的假分支并保留内组', count: width },
      { target: 'inner', title: '宽父组中的小组只原位提升一层', count: width - 1 + smallBody().length },
    ])('$title，全部步骤与原稿保持完整', async ({ target, count }) => {
      const probe = promisify(execFile)(process.execPath, [
        '--import', 'tsx', fileURLToPath(import.meta.url), '--unpack-wide', name, target,
      ], { windowsHide: true, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' });
      onTestFinished(async () => {
        if (probe.child.exitCode === null && probe.child.signalCode === null) {
          probe.child.kill('SIGKILL');
          await probe.catch(() => {});
        }
      });
      const { stdout } = await probe;
      expect(probe.child.exitCode).toBe(0);
      expect(JSON.parse(stdout)).toEqual({ name, target, count });
    }, 45_000);

    it.each(['根层开头', '根层末尾', '真分支'])('%s 的异构步骤按序提升一层，其他步骤与原稿保持完整', position => {
      const input = smallDraft(position, true);
      expect(unpack(input, 'small')).toEqual(smallDraft(position, false));
      expect(input).toEqual(smallDraft(position, true));
    });

    it.each([
      { label: '真', id: 'group-17' },
      { label: '假', id: 'group-04' },
    ])('直接拆选择组的$label分支时，保留两个分支的位置、内容与原稿', ({ id }) => {
      const draft = (): Script => ({
        schema: 'electron-auto-test/step/v2', app: { name: 'T' },
        steps: [{
          id: 'gate', type: 'wait', source: 'manual',
          control: { kind: 'if', condition: { kind: 'exists', locator: { testId: 'ready' } } },
          children: [
            sequence('group-17', [click('open'), sequence('edit', smallBody()), click('close')]),
            sequence('group-04', [click('retry'), sequence('fallback', [click('refresh')])]),
          ],
        }],
      });
      const input = draft();
      const result = unpack(input, id);
      expect(input).toEqual(draft());
      expect(result).toEqual(draft());
    });

    it.each(['empty', 'atomic'])('选择 %s 时保留空组、原子步骤及原稿', id => {
      const draft = () => branchScript([sequence('empty', []), click('atomic')]);
      const input = draft();
      expect(unpack(input, id)).toEqual(draft());
      expect(input).toEqual(draft());
    });

    it('未知标识使 unwrap 报错，ScriptEditor.unpack 返回原稿，两者都不修改内容', () => {
      const draft = () => branchScript([sequence('known', [click('one')])]);
      const input = draft();
      if (name === 'unwrap') expect(() => unpack(input, 'ghost')).toThrow(/step not found.*ghost/);
      else expect(unpack(input, 'ghost')).toBe(input);
      expect(input).toEqual(draft());
    });
  });
}
