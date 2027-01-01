import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';
import { expectTargetRefusal, type ActionResult } from './helpers/target-refusal';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const caption = '仅更改 input 按钮标题';
const buttonCaption = '仅更改 button 按钮标题';
const matchingLabel = '保留与原文案相同的 aria-label 并更改按钮标题';
const externalLabel = '保留外部 label 并更改按钮标题';
const childLabel = '保留子元素 aria-label 并更改按钮可见标题';
const buttonType = '普通按钮改为提交按钮';
const removal = '移除没有 ID 的第二个组件';
const replacement = '原位置换成另一订单的组件';
const changes = [caption, buttonCaption, matchingLabel, externalLabel, childLabel, buttonType, removal, replacement] as const;
type Change = typeof changes[number];
const buttonName = (change: Change) => change === matchingLabel ? '确认签收' : '订单操作';
type Step = { id: string; type: string };
const signed = ['B22:确认签收:pointerdown:true', 'B22:确认签收:mousedown:true', 'B22:确认签收:click:true'];

describe.skipIf(!executablePath && !process.env.INDEPENDENT_CHROME_EXE)('订单操作身份 · 真实点击与公开 MCP 回放', () => {
  const session = useOrderSession(executablePath ? { executablePath, fixture } : undefined);
  const { call } = session;
  const events = () => session.page.locator('li').allTextContents();

  function playback(steps: Step[]) {
    const script = { schema: 'electron-auto-test/step/v2', app: { name: '订单签收' }, steps };
    return () => call<ActionResult>('actions.execute_steps', { script });
  }

  async function mount(change: Change) {
    const { page } = session;
    await page.mouse.move(600, 320);
    const cards = change === removal || change === replacement;
    const button = change === externalLabel
      ? '<label for="op">订单操作</label><button id="op" type="button">确认签收</button>'
      : change === childLabel ? '<button id="op" type="button"><span aria-label="订单操作">确认签收</span></button>'
        : `<button id="op" aria-label="${buttonName(change)}" type="button">确认签收</button>`;
    const orders = cards
      ? ['A17', 'B22'].map(id => `<order-card${change === replacement ? ` id="order-${id}"` : ''}>${id}</order-card>`).join('')
      : change === caption ? 'B22<input type="button" aria-label="订单操作" value="确认签收">'
        : `B22<form>${button}</form>`;
    await page.setContent(`<title>订单签收</title><style>order-card{display:block;height:48px}</style>
      <main>${orders}</main><ol></ol>`);
    await page.evaluate(() => {
      for (const card of document.querySelectorAll('order-card')) {
        card.attachShadow({ mode: 'open' }).innerHTML =
          '<span style="display:inline-block;width:60px"><slot></slot></span><button>确认签收</button>';
      }
      // 在组件外捕获真实事件，替换宿主后仍可核对新按钮是否被按下。
      const main = document.querySelector('main')!;
      for (const type of ['pointerdown', 'mousedown', 'click', 'submit']) main.addEventListener(type, event => {
        if (type === 'submit') event.preventDefault();
        const target = event.composedPath()[0];
        if (!(target instanceof Element)) return;
        const button = target.closest('button') ?? target;
        const root = button.getRootNode();
        const order = root instanceof ShadowRoot ? root.host.textContent : main.firstChild!.textContent;
        const title = button instanceof HTMLInputElement && button.type === 'button' ? button.value
          : button instanceof HTMLButtonElement ? button.textContent : '其他对象';
        const entry = document.createElement('li');
        entry.textContent = [order, title, type, event.isTrusted].join(':');
        document.querySelector('ol')!.append(entry);
      }, true);
    });
    expect(await events()).toEqual([]);
    return cards ? page.locator('order-card').filter({ hasText: 'B22' }).getByRole('button', { name: '确认签收' })
      : page.getByRole('button', { name: buttonName(change), exact: true });
  }

  async function changeOrders(change: Change) {
    const { page } = session;
    await page.mouse.move(600, 320);
    if (change === caption) {
      await page.evaluate(() => { document.querySelector('input')!.value = '取消订单'; });
      expect(await page.getByRole('button', { name: '订单操作', exact: true }).inputValue()).toBe('取消订单');
    } else if (change !== removal && change !== replacement) {
      const button = page.getByRole('button', { name: buttonName(change), exact: true });
      if (change === buttonType) await button.evaluate(node => node.setAttribute('type', 'submit'));
      else {
        const title = change === childLabel ? button.locator('span[aria-label="订单操作"]') : button;
        await title.evaluate(node => { node.textContent = '取消订单'; });
      }
      expect(await button.count()).toBe(1);
      expect(await button.innerText()).toBe(change === buttonType ? '确认签收' : '取消订单');
      expect(await button.getAttribute('type')).toBe(change === buttonType ? 'submit' : 'button');
    } else {
      const cards = page.locator('order-card');
      const original = await cards.nth(1).getByRole('button').boundingBox();
      expect(original).not.toBeNull();
      await cards.nth(1).evaluate((card, remove) => {
        if (remove) return card.remove();
        const other = document.createElement('order-card');
        other.id = 'order-C33';
        other.textContent = 'C33';
        other.attachShadow({ mode: 'open' }).innerHTML = card.shadowRoot!.innerHTML;
        card.replaceWith(other);
      }, change === removal);
      const remaining = change === removal ? ['A17'] : ['A17', 'C33'];
      expect(await cards.allTextContents()).toEqual(remaining);
      expect(await page.getByRole('button', { name: '确认签收', exact: true }).count()).toBe(remaining.length);
      if (change === replacement) expect(await page.locator('#order-C33 button').boundingBox()).toEqual(original);
    }
    await page.getByRole('button').evaluateAll(buttons => {
      for (const button of buttons) button.addEventListener('mouseenter', () => {
        const entry = document.createElement('li');
        entry.textContent = 'mouseenter';
        document.querySelector('ol')!.append(entry);
      });
    });
  }

  async function replay(change: Change, steps: Step[]) {
    const run = playback(steps);
    async function signOriginalOrder() {
      await mount(change);
      const result = await run();
      expect(await events(), result.error).toEqual(signed);
      expect(result.ok).toBe(true);
    }
    await signOriginalOrder();
    await changeOrders(change);
    expect(await events()).toEqual(signed);
    const refused = await run();
    expect(await events()).toEqual(signed);
    expectTargetRefusal(refused, steps[0].id);
    await signOriginalOrder();
  }

  it.each(changes)('录制稿原样重放，%s 后停止', async change => {
    const target = await mount(change);
    await call('record.start');
    try { await target.click(); }
    finally { await call('record.stop'); }
    expect(await events()).toEqual(signed);
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    expect(steps.map(step => step.type)).toEqual(['click']);
    await replay(change, steps);
    expect((await call<{ steps: Step[] }>('record.get_steps')).steps).toEqual(steps);
  }, 30_000);

  it('旧录制稿只凭原 CSS 和名称点击第二单，第二个组件移除后不改点第一单', async () => {
    const locator = {
      css: 'html > body > main > order-card:nth-of-type(2) > button', name: '确认签收', textExact: true,
    };
    const steps = [{ id: 'legacy-confirm', type: 'click', source: 'recorded', locator }];
    await replay(removal, steps);
  }, 30_000);

  it('Agent 用稳定的宿主 ID 和内部按钮名称操作 B22，换单后不按原位置或邻单', async () => {
    const locator = { css: '#order-B22 button', role: 'button', name: '确认签收', textExact: true };
    const steps = [{ id: 'confirm', type: 'click', source: 'agent', locator }];
    await replay(replacement, steps);
  }, 30_000);

  it('录制两个开放组件中同名同 ID 的下拉框，只更改第二单，宿主消失后拒绝并可恢复', async () => {
    const { page } = session;
    const cards = page.locator('order-card');
    const values = () => cards.evaluateAll(nodes => nodes.map(card =>
      [card.id, card.shadowRoot!.querySelector('select')!.value]));
    const receipts = ['order-B22:input:proxy', 'order-B22:change:proxy'];
    async function reset() {
      await page.setContent(`<title>订单签收</title><order-card id="order-A17">A17</order-card>
        <order-card id="order-B22">B22</order-card><ol></ol>`);
      await page.evaluate(() => {
        for (const card of document.querySelectorAll('order-card')) {
          const root = card.attachShadow({ mode: 'open' });
          root.innerHTML = '<slot></slot><select id="method" aria-label="签收方式">' +
            '<option value="self">本人签收</option><option value="proxy">家人代收</option></select>';
          const select = root.querySelector('select')!;
          for (const type of ['input', 'change']) select.addEventListener(type, () => {
            const entry = document.createElement('li');
            entry.textContent = [card.id, type, select.value].join(':');
            document.querySelector('ol')!.append(entry);
          });
        }
      });
      expect(await values()).toEqual([['order-A17', 'self'], ['order-B22', 'self']]);
      expect(await events()).toEqual([]);
    }
    async function checkSelection() {
      expect(await values()).toEqual([['order-A17', 'self'], ['order-B22', 'proxy']]);
      expect(await events()).toEqual(receipts);
    }

    await reset();
    await call('record.start');
    try {
      await cards.filter({ hasText: 'B22' }).getByRole('combobox', { name: '签收方式' }).press('ArrowDown');
    } finally { await call('record.stop'); }
    await checkSelection();
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    expect(steps.map(step => step.type)).toEqual(['select']);
    const run = playback(steps);
    async function replaySelection() {
      await reset();
      const result = await run();
      expect(result.ok, result.error).toBe(true);
      await checkSelection();
    }
    await replaySelection();
    await cards.filter({ hasText: 'B22' }).evaluate(node => node.remove());
    const refused = await run();
    expect(await values()).toEqual([['order-A17', 'self']]);
    expect(await events()).toEqual(receipts);
    expectTargetRefusal(refused, steps[0].id);
    await replaySelection();
    expect((await call<{ steps: Step[] }>('record.get_steps')).steps).toEqual(steps);
  }, 30_000);
});
