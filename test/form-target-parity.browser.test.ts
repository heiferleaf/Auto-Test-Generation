import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';
import { expectTargetRefusal, type ActionResult } from './helpers/target-refusal';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const memo = '  交给门卫  ';
const initial = { values: ['本人签收', ''], events: [] };
const filled = { values: ['本人签收', memo], events: ['B22:input:TEXTAREA:' + memo] };
type Control = { role: string; name: string; testId?: string; visible: boolean; enabled: boolean };

describe.skipIf(!executablePath && !process.env.INDEPENDENT_CHROME_EXE)('相邻订单的签收操作 · 公开 MCP 和原始录制稿', () => {
  const session = useOrderSession(executablePath ? { executablePath, fixture } : undefined);
  const { call } = session;

  async function reset() {
    // 受控窗口为 640 × 360。重建表单前让指针离开两行，避免布局变化产生移入。
    await session.page.mouse.move(600, 320);
    await session.page.setContent(`<title>订单签收</title>${['A17', 'B22'].map((id, i) => `
      <form role="group" aria-label="订单 ${id}" data-testid="order-${id}">
        <strong>${id}</strong><label>签收备注<textarea name="memo">${initial.values[i]}</textarea></label>
        <input type="button" value="确认签收">
      </form>`).join('')}<ol></ol>`);
    await session.page.evaluate(() => {
      for (const form of document.forms) {
        const id = form.querySelector('strong')!.textContent;
        const log = (action: string) => {
          const item = document.createElement('li');
          item.textContent = id + ':' + action;
          document.querySelector('ol')!.append(item);
        };
        const field = form.querySelector('textarea')!;
        const button = form.querySelector('input')!;
        form.addEventListener('input', event => {
          const source = event.composedPath()[0];
          log(source === field ? 'input:TEXTAREA:' + field.value : 'input:其他对象');
        }, true);
        for (const type of ['pointerdown', 'mousedown', 'click']) form.addEventListener(type, event => {
          const source = event.composedPath()[0];
          const recipient = source === field ? 'TEXTAREA' : source === button ? 'INPUT' : '其他对象';
          log([type, recipient, event.isTrusted].join(':'));
        }, true);
        if (id === 'A17') {
          field.onmouseenter = () => log('移入备注');
          field.onfocus = () => log('聚焦备注');
          button.onmouseenter = () => log('移入签收');
        }
      }
    });
    expect(await state()).toEqual(initial);
  }
  beforeEach(reset);

  function state() {
    return session.page.evaluate(() => ({
      values: Array.from(document.forms, form => new FormData(form).get('memo')),
      events: Array.from(document.querySelectorAll('li'), item => item.textContent),
    }));
  }

  async function discover(role: string, name: string) {
    const pages = (await call<{ id: string; type: string }[]>('app.list_targets')).filter(p => p.type === 'page');
    expect(pages).toHaveLength(1);
    const targetId = pages[0].id;
    const all = await call<Control[]>('page.snapshot', { targetId });
    const orders = all.filter(c => c.role === 'group' && c.name === '订单 B22' && c.visible);
    expect(orders).toHaveLength(1);
    const { testId } = orders[0];
    expect(testId).toBeTruthy();
    const scoped = await call<Control[]>('page.snapshot', { targetId, locator: { testId } });
    const matches = (c: Control) => c.role === role && c.name === name && c.visible && c.enabled;
    expect(all.filter(matches)).toHaveLength(2);
    const candidates = scoped.filter(matches);
    expect(candidates).toHaveLength(1);
    return { css: `[data-testid="${testId}"] *`, role: candidates[0].role, name: candidates[0].name, textExact: true };
  }

  function run(steps: unknown[], fromStepId?: string) {
    return call<ActionResult>('actions.execute_steps', {
      script: { schema: 'electron-auto-test/step/v2', app: { name: '订单签收' }, steps }, fromStepId,
    });
  }

  async function rejectMissing(steps: { id: string }[], role: 'textbox' | 'button', fromStepId?: string) {
    const before = await state();
    await session.page.mouse.move(600, 320);
    const group = (id: string) => session.page.getByRole('group', { name: '订单 ' + id });
    await group('B22').getByRole(role).evaluate(node => node.remove());
    const expected = role === 'textbox' ? { ...before, values: [initial.values[0], null] } : before;
    async function checkUnchanged() {
      expect(await group('A17').getByRole(role).isVisible()).toBe(true);
      expect(await group('B22').getByRole(role).count()).toBe(0);
      expect(await state()).toEqual(expected);
    }
    await checkUnchanged();
    const refused = await run(steps, fromStepId);
    await checkUnchanged();
    expectTargetRefusal(refused, fromStepId ?? steps[0].id);

    await reset();
    const recovered = await run(steps, fromStepId);
    expect(await state(), recovered.error).toEqual(fromStepId ? filled : before);
    expect(recovered.ok).toBe(true);
  }

  it('只用快照中的订单区域和标签向第二单写入一次，编辑框消失后不改填第一单', async () => {
    const locator = await discover('textbox', '签收备注');
    expect(await state()).toEqual(initial);
    const steps = [{ id: 'memo', type: 'fill', source: 'agent', locator, params: { value: memo } }];
    const result = await run(steps);
    expect(await state(), result.error).toEqual(filled);
    expect(result.ok).toBe(true);
    await rejectMissing(steps, 'textbox');
  }, 30_000);

  it('停录收齐末次输入，恢复初态后原样重放到同一单，编辑框消失后拒绝点击和写入', async () => {
    await call('record.start');
    try {
      await session.page.getByRole('group', { name: '订单 B22' }).getByLabel('签收备注').click();
      await session.page.keyboard.insertText(memo);
    } finally { await call('record.stop'); }
    const recorded = { ...filled, events: [
      'B22:pointerdown:TEXTAREA:true', 'B22:mousedown:TEXTAREA:true', 'B22:click:TEXTAREA:true', ...filled.events,
    ] };
    expect(await state()).toEqual(recorded);
    const { steps } = await call<{ steps: { id: string; type: string }[] }>('record.get_steps');
    await reset();
    const result = await run(steps);
    expect(await state(), result.error).toEqual(recorded);
    expect(result.ok).toBe(true);
    expect(steps.map(s => s.type)).toEqual(['click', 'fill']);
    expect(steps[1]).toMatchObject({ params: { value: memo } });
    await rejectMissing(steps, 'textbox');
    // 整稿会在首次点击时停止。再从原稿的填写步单独验证拒绝和恢复。
    await rejectMissing(steps, 'textbox', steps[1].id);
  }, 30_000);

  it('同名原生按钮只签收第二单，原按钮消失时同一稿不能改按第一单', async () => {
    const locator = await discover('button', '确认签收');
    const steps = [{ id: 'confirm', type: 'click', source: 'agent', locator }];
    expect(await state()).toEqual(initial);
    const first = await run(steps);
    const signed = { ...initial, events: ['B22:pointerdown:INPUT:true', 'B22:mousedown:INPUT:true', 'B22:click:INPUT:true'] };
    expect(await state(), first.error).toEqual(signed);
    expect(first.ok).toBe(true);
    await rejectMissing(steps, 'button');
  }, 30_000);
});
