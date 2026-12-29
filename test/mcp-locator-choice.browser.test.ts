import { describe, expect, it } from 'vitest';
import type { Locator, Script } from '../src/types/step';
import type { SerializedNode } from '../src/cdp/adapter';
import { useOrderSession } from './helpers/independent-order-session';

const active = !!process.env.INDEPENDENT_ORDER_ELECTRON || process.env.GENERIC_OBSERVATION_LIVE === '1';
const layouts = [
  { type: 'click', field: 'name', label: '回收', prefix: '批量', suffix: '单', role: 'button', id: 'parcel' },
  { type: 'click', field: 'text', label: '交接', prefix: '立即', suffix: '记录', role: 'button', id: 'parcel' },
  { type: 'fill', field: 'name', label: '便笺', prefix: '内部', suffix: '副本', role: 'textbox', id: 'note' },
] as const;
type Layout = typeof layouts[number];
type Route = 'single' | 'script';
const value = '请检查封条';
const unrelated = '请勿回显这条无关交接记录';
const ambiguous = /LOCATOR_AMBIGUOUS|歧义|不唯一|无法确定唯一|多个|多处|多项|ambiguous|not unique/i;
const scope = /区域|范围|容器|上级|父级|所属|标识|选择器|testId|css|xpath|region|scope|identifier/i;
const missing = /NOT_FOUND|MISMATCH|CONFLICT|未找到|找不到|没有匹配|无匹配|不匹配|未匹配|冲突|不一致|not found|no match/i;
const guidance = /核对|查看|检查|确认|限定|缩小|缩窄|收紧|区分|增加|补充|指定|添加|提供|设置|设为|使用|选择|结合|定位|请用|改用|check|scope by|specify|use|add/i;
const exactOption = /textExact/i;
const enable = /true|启用|开启|打开|设为真|enable/i;
const negative = /无效|不支持|不要|勿|不应|不可|不得|无需|不必|不能|不再|已(?:经|启用|开启|设置|使用|是|设为)|do not|don't|already/i;

function expectAdvice(error: string, exactAlready: boolean) {
  expect(error).toMatch(ambiguous);
  expect(error).not.toContain(unrelated);
  const clauses = error.split(/[。；;\n]/);
  const useExact = clauses.some(s => exactOption.test(s) && enable.test(s) && !negative.test(s) && !/false/i.test(s));
  if (exactAlready) {
    expect.soft(clauses.some(s => scope.test(s) && guidance.test(s) && !/未知|不明|不能按|无法按|unsupported/i.test(s)), error).toBe(true);
    expect.soft(clauses.some(s => exactOption.test(s) && guidance.test(s) && !negative.test(s)), error).toBe(false);
  } else {
    expect.soft(useExact, error).toBe(true);
  }
}

describe.runIf(active)('public MCP selects one visible control from a snapshot', () => {
  const session = useOrderSession();
  const { call, client } = session;

  async function mount(layout: Layout, duplicate: boolean, reverse = false, suffix = false) {
    const { role, field, label, prefix } = layout;
    const other = duplicate ? label : suffix ? label + layout.suffix : prefix + label;
    const control = (id: string, caption: string) => {
      if (role === 'textbox') return `<fieldset><legend>${id}</legend>
        <textarea data-testid="${id}" aria-label="${caption}">原稿-${id}</textarea></fieldset>`;
      const name = field === 'text' ? '操作' : caption;
      const text = field === 'text' ? caption : '<span>执行</span>';
      return `<button data-testid="${id}" aria-label="${name}">${text}</button>`;
    };
    const controls = [control('adjacent', other), control(layout.id, label)];
    if (reverse) controls.reverse();
    // For text queries both accessible names are identical.
    await session.page.setContent(`<!doctype html><title>分拣</title>
      <main>${controls.join('')}</main>
      <aside>${unrelated}</aside><output></output>
      <script>
        window.events = [];
        for (const type of ['pointerdown','mousedown','focusin','click','beforeinput','input']) {
          document.addEventListener(type, event => {
            const field = event.target.closest('[data-testid]');
            const id = field?.dataset.testid;
            const output = document.querySelector('output');
            window.events.push([type, id, event.isTrusted, type === 'input' ? field.value : null]);
            if (type === 'click' && field?.tagName === 'BUTTON') output.append(id + '=done|');
            if (type === 'input') output.value = id + '=' + field.value + '|';
          }, true);
        }
      </script>`);
    const targets = (await call<{ title: string; id: string }[]>('app.list_targets')).filter(t => t.title === '分拣');
    expect(targets).toHaveLength(1);
    const targetId = targets[0].id;
    const nodes = (await call<SerializedNode[]>('page.snapshot', { targetId })).filter(n => n.visible && n.role === role);
    expect(nodes.map(n => n[field]).sort()).toEqual([label, other].sort());
    const requested = nodes.find(n => n.testId === layout.id)!;
    expect(requested).toMatchObject({ [field]: label, role });
    const locator: Locator = { role, [field]: requested[field] };
    return { targetId, locator, testId: requested.testId };
  }

  async function perform(route: Route, layout: Layout, targetId: string, locator: Locator, succeeds: boolean) {
    const { type } = layout;
    const params = type === 'fill' ? { value } : undefined;
    if (route === 'single') {
      const reply = await client.callTool({ name: 'page.' + type, arguments: { targetId, locator, ...params } });
      const text = (reply.content as { type: string; text: string }[]).find(part => part.type === 'text')!.text;
      if (!succeeds) {
        expect(reply.isError, text).toBe(true);
        return text;
      }
      expect(reply.isError, text).not.toBe(true);
      expect(JSON.parse(text)).toMatchObject({ ok: true });
    } else {
      const id = 'choose-' + type;
      const draft: Script = { schema: 'electron-auto-test/step/v2', app: { name: '分拣' }, steps: [
        { id, type, target: targetId, source: 'agent', locator, params },
      ] };
      const script = await call<Script>('script.import', { json: JSON.stringify(draft) });
      expect(script.steps[0].locator).toEqual(locator);
      await checkPage(layout);
      const receipt = await call<{ error?: string }>('actions.execute_steps', { script, includeProgress: true });
      expect(receipt).toMatchObject({ ok: succeeds, progress: { [id]: succeeds ? 'pass' : 'fail' } });
      if (!succeeds) {
        expect(receipt).toMatchObject({ failedStepId: id, error: expect.any(String) });
        return receipt.error!;
      }
    }
    return '';
  }

  async function checkPage(layout: Layout, chosen?: string) {
    await session.page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const events: [string, string, boolean, string | null][] = await session.page.evaluate('window.events');
    const editing = layout.type === 'fill';
    if (!chosen) expect(events).toEqual([]);
    else {
      for (const [, id, trusted] of events) expect([id, trusted]).toEqual([chosen, true]);
      if (editing) {
        // A native editor may insert the entire value or type it incrementally. No rollback or second edit.
        const edits = events.filter(([type]) => type === 'input').map(event => event[3]!);
        expect(edits.at(-1)).toBe(value);
        for (const [i, draft] of edits.entries()) {
          expect(value.startsWith(draft)).toBe(true);
          if (i) expect(draft.length).toBeGreaterThan(edits[i - 1].length);
        }
      } else {
        const writes = events.map(([type]) => type).filter(type => ['pointerdown', 'click', 'input'].includes(type));
        expect(writes).toEqual(['pointerdown', 'click']);
      }
    }
    const receipt = chosen ? chosen + '=' + (editing ? value : 'done') + '|' : '';
    expect(await session.page.locator('output').textContent()).toBe(receipt);
    if (editing) for (const id of ['adjacent', layout.id]) {
      expect(await session.page.getByTestId(id).inputValue()).toBe(chosen === id ? value : '原稿-' + id);
    }
  }

  it.each([{ css: '.batch' }, { xpath: '//*[@class="batch"]' }])('page.read_text explains an ambiguous name under %j', async selector => {
    const { targetId } = await mount(layouts[0], false);
    await session.page.locator('main').evaluate(main => {
      main.innerHTML = '<section class="batch" aria-label="清点单归档">历史清点</section>' +
        '<section class="batch" aria-label="清点单">本次清点</section>';
    });
    const locator = { ...selector, name: '清点单' };
    const reply = await client.callTool({ name: 'page.read_text', arguments: { targetId, locator } });
    const error = (reply.content as { type: string; text: string }[]).find(part => part.type === 'text')!.text;
    expect(reply.isError, error).toBe(true);
    expect(error).not.toMatch(/本次清点|历史清点/);
    expectAdvice(error, false);
    expect(await call('page.read_text', { targetId, locator: { ...locator, textExact: true } }))
      .toEqual({ text: '本次清点', truncated: false });
    await checkPage(layouts[0]);
  }, 30_000);

  describe.each(['single', 'script'] as const)('%s', route => {
    it.each(layouts)('$type by $field rejects a suffix collision even with explicit false', async layout => {
      const { targetId, locator } = await mount(layout, false, route === 'script', true);
      // Text-only selectors must not silently gain a role, or prefer an exact candidate on ambiguity.
      const semantic: Locator = layout.field === 'text' ? { text: locator.text } : locator;
      const partial = { ...semantic, textExact: false };
      for (const query of layout.field === 'text' ? [semantic, partial] : [partial]) {
        const error = await perform(route, layout, targetId, query, false);
        await checkPage(layout);
        expectAdvice(error, false);
      }
      await perform(route, layout, targetId, { ...semantic, textExact: true }, true);
      await checkPage(layout, layout.id);
    }, 30_000);

    it.each(layouts)('$type by $field stops on a substring and accepts the full snapshot value once', async layout => {
      const { targetId, locator } = await mount(layout, false, route === 'script');
      const error = await perform(route, layout, targetId, locator, false);
      await checkPage(layout);
      expectAdvice(error, false);
      await perform(route, layout, targetId, { ...locator, textExact: true }, true);
      await checkPage(layout, layout.id);
    }, 30_000);

    it.each(layouts)('$type by $field keeps unique partial matches compatible', async layout => {
      const { targetId, locator } = await mount(layout, false);
      const middle = layout.prefix.slice(1) + layout.label[0];
      const part = { ...locator, [layout.field]: middle };
      const error = await perform(route, layout, targetId, { ...part, textExact: true }, false);
      expect(error).toMatch(missing);
      expect(error).not.toMatch(ambiguous);
      await checkPage(layout);
      await perform(route, layout, targetId, route === 'single' ? part : { ...part, textExact: false }, true);
      await checkPage(layout, 'adjacent');
    }, 30_000);

    it.each(layouts)('$type rejects a testId contradicting the exact $field', async layout => {
      const { targetId, locator } = await mount(layout, false);
      const error = await perform(route, layout, targetId, { ...locator, textExact: true, testId: 'adjacent' }, false);
      await checkPage(layout);
      expect(error).toMatch(missing);
      expect(error).not.toMatch(ambiguous);
    }, 30_000);

    it('does not combine the name of one button with the visible text of another', async () => {
      const layout = layouts[0];
      const { targetId, locator } = await mount(layout, false);
      await session.page.getByTestId('adjacent').locator('span').evaluate(el => { el.textContent = '额外操作'; });
      const exact = { ...locator, textExact: true };
      const error = await perform(route, layout, targetId, { ...exact, text: '额外操作' }, false);
      await checkPage(layout);
      expect(error).toMatch(missing);
      await perform(route, layout, targetId, { ...exact, text: '执行' }, true);
      await checkPage(layout, layout.id);
    }, 30_000);

    it.each(layouts)('$type by $field needs an additional discriminator for identical labels', async layout => {
      const { targetId, locator, testId } = await mount(layout, true);
      const exact = { ...locator, textExact: true };
      const error = await perform(route, layout, targetId, exact, false);
      await checkPage(layout);
      expectAdvice(error, true);
      await perform(route, layout, targetId, { ...exact, testId }, true);
      await checkPage(layout, layout.id);
    }, 30_000);
  });
});
