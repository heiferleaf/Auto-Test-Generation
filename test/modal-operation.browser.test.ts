import { describe, expect, it } from 'vitest';
import { SCRIPT_SCHEMA, type Script, type Step } from '../src/types/step';
import { locator, useOrderSession } from './helpers/independent-order-session';

const blocked = /模态|弹窗|弹框|对话框|弹出窗口|modal|dialog/i;
const ambiguous = /歧义|多个|多处|不唯一|重名|ambiguous|multiple/i;
const dispatched = /已(?:经)?(?:发出|发送|派发|按下|提交)|结果(?:未确认|不确定|未知)|(?:was|already) dispatched|(?:outcome|result).{0,16}(?:unknown|uncertain|unconfirmed)/i;
const triggeredWrite = /(?:点击|写入|输入|选择|提交)(?:操作|动作)?已(?:经)?触发|已(?:经)?触发了?(?:点击|写入|输入|选择|提交)/;
type Receipt = { ok: boolean; error?: string };
const close: Step = { id: 'close', type: 'click', source: 'agent', locator: { css: '#close' } };
const confirm: Step = { id: 'confirm', type: 'click', source: 'agent', locator };
function actions(owner: string): Step[] {
  return [
    { id: owner + '-note', type: 'fill', source: 'agent', locator: { css: '#' + owner + '-note' }, params: { value: 'gift' } },
    { id: owner + '-ship', type: 'select', source: 'agent', locator: { css: '#' + owner + '-ship' }, params: { value: 'air' } },
    { id: owner + '-send', type: 'click', source: 'agent', locator: { css: '#' + owner + '-send' } },
  ];
}
const background = actions('cart');
const hover: Step = { id: 'hover', type: 'hover', source: 'agent', locator: { css: '#cart-send' } };
const untouched = { open: true, modal: true, openChanges: 1, fields: ['old', 'road', 'old', 'road'], events: [], orders: [] };

function form(owner: string) {
  return `<input id="${owner}-note" aria-label="备注" value="old">
    <select id="${owner}-ship" aria-label="配送"><option>road</option><option>air</option></select>
    <button id="${owner}-send">确认订单</button>`;
}

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('原生模态框打开期间的公共 MCP 动作', () => {
  const session = useOrderSession();
  const { call } = session;

  async function watchPanel(selector = 'dialog') {
    // One callback can contain the intended open, a transient close and a second open.
    await session.page.locator(selector).evaluate(panel => {
      panel.setAttribute('data-open-changes', '0');
      let changes = 0;
      new MutationObserver(records => {
        changes += records.length;
        panel.setAttribute('data-open-changes', String(changes));
      }).observe(panel, { attributeFilter: ['open'] });
    });
  }

  async function mount(mode: 'show' | 'showModal' | 'onHover' | 'deferred' = 'showModal', duplicate = false) {
    const { page } = session;
    await page.mouse.move(1, 1);
    await page.setContent(`<main>${form('cart')}</main>
      <dialog>${form('quick')}${duplicate ? '<button id="other-send">确认订单</button>' : ''}<button id="close">返回</button></dialog>
      <output hidden></output><aside hidden></aside>`);
    await watchPanel();
    await page.evaluate(open => {
      const panel = document.querySelector('dialog')!;
      document.getElementById('close')!.onclick = () => panel.close();
      for (const type of ['input', 'change', 'pointerdown', 'click']) {
        document.addEventListener(type, event => {
          const target = event.target as Element;
          const value = target instanceof HTMLSelectElement && (type === 'input' || type === 'change') ? '=' + target.value : '';
          document.querySelector('output')!.append(target.id + ':' + type + value + '\n');
        }, true);
      }
      const save = document.getElementById('cart-send')!;
      // Mouse and pointer events can describe the same visit. Record the first one even without a click.
      const visit = new AbortController();
      for (const type of ['mouseover', 'mouseenter', 'pointerenter', 'pointerover']) save.addEventListener(type, () => {
        visit.abort();
        document.querySelector('output')!.append('cart:hover\n');
        if (open === 'onHover') panel.showModal();
      }, { signal: visit.signal });
      for (const button of document.querySelectorAll<HTMLButtonElement>('button:not(#close)')) {
        const parent = button.parentElement!;
        button.onclick = () => {
          const order = [button.id, parent.querySelector('input')!.value, parent.querySelector('select')!.value];
          document.querySelector('aside')!.append(order.join('/') + '\n');
        };
      }
      if (open === 'show' || open === 'showModal') panel[open]();
    }, mode);
    const open = mode === 'show' || mode === 'showModal';
    expect(await state()).toEqual({ ...untouched, open, modal: mode === 'showModal', openChanges: open ? 1 : 0 });
  }

  function state() {
    return session.page.evaluate(() => ({
      open: document.querySelector('dialog')!.open,
      openChanges: Number(document.querySelector('dialog')!.dataset.openChanges),
      modal: !!document.querySelector('dialog:modal'),
      fields: Array.from(document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select'), el => el.value),
      events: document.querySelector('output')!.textContent!.split('\n').filter(Boolean),
      orders: document.querySelector('aside')!.textContent!.split('\n').filter(Boolean),
    }));
  }

  async function execute(steps: Step[]) {
    const draft: Script = { schema: SCRIPT_SCHEMA, app: { name: 'orders' }, steps };
    const script = await call<Script>('script.import', { json: JSON.stringify(draft) });
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    return call<Receipt>('actions.execute_steps', { script, includeProgress: true });
  }

  async function checkRejection(result: Receipt, reason: RegExp, step?: Step) {
    expect.soft(await session.page.evaluate(() => document.querySelector('dialog')!.dataset.openChanges)).toBe('1');
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(reason) });
    expect(result.error).not.toMatch(dispatched);
    expect(result.error).not.toMatch(triggeredWrite);
    if (step) expect(result).toMatchObject({ failedStepId: step.id, progress: { [step.id]: 'fail' } });
  }

  it.each([...background, hover])('拒绝背景步骤 $type，保持现场并停止后续动作', async step => {
    await mount();
    const result = await execute([step, close]);
    expect.soft(await state(), step.type).toEqual(untouched);
    await checkRejection(result, blocked, step);
    expect(result).not.toHaveProperty('progress.close');
  }, 30_000);

  it.each(['fill', 'click'])('单步 page.%s 也拒绝背景目标', async type => {
    await mount();
    const args = type === 'fill' ? { locator: { css: '#cart-note' }, value: 'gift' } : { locator: { css: '#cart-send' } };
    const result = await call<Receipt>('page.' + type, args).catch((error: Error) => ({ ok: false, error: error.message }));
    expect.soft(await state()).toEqual(untouched);
    await checkRejection(result, blocked);
  }, 30_000);

  it.each(['fill', 'click'])('单步 page.%s 按角色与名称定位弹窗内的同名对象', async type => {
    await mount();
    const fill = type === 'fill';
    const args = fill ? { locator: { role: 'textbox', name: '备注' }, value: 'wrap' } : { locator };
    expect(await call('page.' + type, args)).toMatchObject({ ok: true });
    const receipt = await state();
    expect(receipt.events.some(event => event.startsWith('cart'))).toBe(false);
    expect(receipt).toMatchObject({
      open: true, modal: true, openChanges: 1, fields: ['old', 'road', fill ? 'wrap' : 'old', 'road'], orders: fill ? [] : ['quick-send/old/road'],
    });
  }, 30_000);

  it('仅提交弹窗内的同名按钮，返回后才允许修改购物车', async () => {
    await mount();
    const shippingAndClicks = (events: string[]) => events.filter(event =>
      /-ship:(input|change)/.test(event) || /^(quick-send|cart-send|close):click$/.test(event));
    const quickEvents = ['quick-ship:input=air', 'quick-ship:change=air', 'quick-send:click'];
    const [note, ship] = actions('quick');
    const result = await execute([note, { ...ship, locator: { role: 'combobox', name: '配送' } }, confirm]);
    expect.soft(result, JSON.stringify(result)).toMatchObject({ ok: true });
    const quick = await state();
    expect(quick).toMatchObject({ open: true, modal: true, openChanges: 1, fields: ['old', 'road', 'gift', 'air'], orders: ['quick-send/gift/air'] });
    expect(quick.events.some(event => event.startsWith('cart'))).toBe(false);
    expect(shippingAndClicks(quick.events)).toEqual(quickEvents);
    expect(await execute([close, ...background])).toMatchObject({ ok: true });
    const cart = await state();
    expect(shippingAndClicks(cart.events)).toEqual([
      ...quickEvents, 'close:click', 'cart-ship:input=air', 'cart-ship:change=air', 'cart-send:click',
    ]);
    expect(cart).toMatchObject({
      open: false, modal: false, openChanges: 2, fields: ['gift', 'air', 'gift', 'air'], orders: ['quick-send/gift/air', 'cart-send/gift/air'],
    });
  }, 30_000);

  it('弹窗内仍有两个同名按钮时，在按下或关闭前报告歧义', async () => {
    await mount('showModal', true);
    const buttons = session.page.locator('dialog:modal').getByRole('button', { name: locator.name, exact: true });
    expect(await buttons.evaluateAll(nodes => nodes.map(node => node.id))).toEqual(['quick-send', 'other-send']);
    const result = await execute([confirm, close]);
    expect.soft(await state()).toEqual(untouched);
    await checkRejection(result, ambiguous, confirm);
    expect(result).not.toHaveProperty('progress.close');
  }, 30_000);

  it('普通 show 面板与背景都可用，同名时须指定对象', async () => {
    await mount('show');
    await checkRejection(await execute([confirm]), ambiguous, confirm);
    expect(await state()).toEqual({ ...untouched, modal: false });
    expect(await execute([hover])).toMatchObject({ ok: true });
    expect((await state()).events).toEqual(['cart:hover']);
    expect(await execute([...background, actions('quick')[2]])).toMatchObject({ ok: true });
    const receipt = await state();
    expect(receipt).toMatchObject({
      open: true, modal: false, openChanges: 1, fields: ['gift', 'air', 'old', 'road'], orders: ['cart-send/gift/air', 'quick-send/old/road'],
    });
  }, 30_000);

  it('悬停刚打开弹窗时，不按下背景或改点同名按钮', async () => {
    await mount('onHover');
    const result = await execute([confirm]);
    expect.soft(await state()).toEqual({ ...untouched, events: ['cart:hover'] });
    await checkRejection(result, /模态|弹窗|对话框|已变|变化|改变|替换|modal|dialog|changed|replaced/i, confirm);
  }, 30_000);

  it.each([
    { ...confirm, locator: { ...locator, css: '#cart-send' } },
    { ...background[0], locator: { role: 'textbox', name: '备注', css: '#cart-note' } },
  ])('aria-hidden 祖先不允许把明确指向背景的 $type 改投弹窗同名项', async step => {
    await mount();
    await session.page.locator('main').evaluate(el => el.setAttribute('aria-hidden', 'true'));
    const result = await execute([step, close]);
    expect.soft(await state()).toEqual(untouched);
    await checkRejection(result, blocked, step);
    expect(result).not.toHaveProperty('progress.close');
  }, 30_000);

  it('仅凭 90 字精确标题指向弹窗中的同名按钮', async () => {
    await mount('showModal', true);
    const text = '确认订单与收货人地址'.repeat(9);
    expect(text).toHaveLength(90);
    await session.page.evaluate(text => {
      const quick = document.getElementById('quick-send')!;
      const other = document.getElementById('other-send')!;
      document.getElementById('cart-send')!.textContent = quick.textContent = text;
      other.textContent = text.slice(0, 80) + '确认订单与收件人姓名';
      quick.before(other);
    }, text);
    const result = await execute([{ ...confirm, locator: { text, textExact: true } }]);
    expect.soft(await state()).toMatchObject({
      ...untouched, events: ['quick-send:pointerdown', 'quick-send:click'], orders: ['quick-send/old/road'],
    });
    expect(result, result.error).toMatchObject({ ok: true });
  }, 30_000);

  it('原生复选框悬停时打开弹窗，未按下就不能报告已派发', async () => {
    await mount('deferred');
    await session.page.evaluate(() => {
      const box = document.querySelector('main')!.appendChild(document.createElement('input'));
      box.type = 'checkbox';
      box.id = 'cart-agree';
      box.onmouseover = () => {
        document.querySelector('output')!.append('agree:hover\n');
        document.querySelector('dialog')!.showModal();
      };
    });
    const step = { ...confirm, locator: { css: '#cart-agree' } };
    const result = await execute([step, close]);
    expect.soft(await state()).toEqual({
      ...untouched, fields: ['old', 'road', 'on', 'old', 'road'], events: ['agree:hover'],
    });
    expect(await session.page.locator('#cart-agree').isChecked()).toBe(false);
    await checkRejection(result, blocked, step);
    expect(result).not.toHaveProperty('progress.close');
  }, 30_000);

  it('弹窗内的 label 不能经 for 激活背景复选框', async () => {
    await mount();
    await session.page.evaluate(() => {
      document.querySelector('main')!.insertAdjacentHTML('beforeend', '<input type="checkbox" id="cart-agree">');
      document.querySelector('dialog')!.insertAdjacentHTML('beforeend', '<label id="quick-agree" for="cart-agree">同意条款</label>');
    });
    const box = session.page.locator('#cart-agree');
    expect(await box.isChecked()).toBe(false);
    const step = { ...confirm, locator: { css: '#quick-agree' } };
    const result = await execute([step, close]);
    expect.soft(await box.isChecked()).toBe(false);
    expect.soft(await state()).toEqual({ ...untouched, fields: ['old', 'road', 'on', 'old', 'road'] });
    await checkRejection(result, blocked, step);
    expect(result).not.toHaveProperty('progress.close');
  }, 30_000);

  it.each([
    { kind: 'XPath', selector: 'select', step: background[1], locator: { xpath: '//select', role: 'combobox' } },
    { kind: '重复 testId=note', selector: 'input', step: background[0], locator: { testId: 'note', role: 'textbox' } },
  ])('$kind 同时命中两层控件时，不能把精确名称指向的背景动作改投前景', async ({ selector, step, locator }) => {
    await mount();
    await session.page.evaluate(selector => {
      for (const el of document.querySelectorAll(selector)) {
        el.setAttribute('aria-label', el.closest('main') ? 'Cart' : 'Quick');
        if (selector === 'input') el.setAttribute('data-testid', 'note');
      }
    }, selector);
    const result = await execute([{ ...step, locator: { ...locator, name: 'Cart', textExact: true } }, close]);
    expect.soft(await state()).toEqual(untouched);
    await checkRejection(result, blocked, step);
    expect(result).not.toHaveProperty('progress.close');
  }, 30_000);

  it.each([
    { step: background[0], css: '.memo', selector: 'input' },
    { step: background[2], css: '.send', selector: 'button:not(#close)' },
  ])('显式 testId 与多候选 CSS 同用时，$css 不得改投唯一前景项', async ({ step, css, selector }) => {
    await mount();
    await session.page.evaluate(({ css, selector }) => {
      for (const el of document.querySelectorAll(selector)) el.className = css.slice(1);
      document.querySelector('main ' + selector)!.setAttribute('data-testid', 'subject');
    }, { css, selector });
    const result = await execute([{ ...step, locator: { css, testId: 'subject' } }, close]);
    expect.soft(await state()).toEqual(untouched);
    await checkRejection(result, blocked, step);
    expect(result).not.toHaveProperty('progress.close');
  }, 30_000);

  it.each(['focus', 'beforeinput'])('背景输入框 %s 时弹出模态框，不向任一输入框写入', async trigger => {
    await mount('deferred');
    await session.page.evaluate(trigger => {
      document.getElementById('cart-note')!.addEventListener(trigger, () => {
        document.querySelector('output')!.append('cart:' + trigger + '\n');
        document.querySelector('dialog')!.showModal();
      });
      document.addEventListener('beforeinput', e => {
        if (document.querySelector('dialog:modal')) document.querySelector('output')!.append((e.target as Element).id + ':beforeinput\n');
      }, true);
    }, trigger);
    const result = await execute([background[0], close]);
    expect.soft(await state()).toEqual({ ...untouched, events: ['cart:' + trigger] });
    await checkRejection(result, blocked, background[0]);
    expect(result).not.toHaveProperty('progress.close');
  }, 30_000);

  it('同名悬停只触发弹窗内的按钮', async () => {
    await mount();
    await session.page.evaluate(() => {
      const front = document.getElementById('quick-send')!;
      const visit = new AbortController();
      for (const type of ['mouseover', 'mouseenter', 'pointerenter', 'pointerover']) front.addEventListener(type, () => {
        visit.abort();
        document.querySelector('output')!.append('quick:hover\n');
      }, { signal: visit.signal });
    });
    const result = await execute([{ ...hover, locator }]);
    expect.soft(await state()).toEqual({ ...untouched, events: ['quick:hover'] });
    expect(result, result.error).toMatchObject({ ok: true });
  }, 30_000);

  it('mouseover 打开模态框后不再向背景补发 mouseenter', async () => {
    const { page } = session;
    async function prepare() {
      await mount('deferred');
      return page.evaluate(() => {
        const button = document.getElementById('cart-send')!;
        const output = document.querySelector('output')!;
        const record = (event: Event) => {
          const source = event.isTrusted ? 'trusted' : 'synthetic';
          output.append(`${(event.target as Element).id}:${event.type}:${source}\n`);
        };
        document.addEventListener('mousedown', record, true);
        for (const target of document.querySelectorAll('button')) {
          for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) {
            target.addEventListener(type, record);
          }
        }
        button.onmouseover = () => document.querySelector('dialog')!.showModal();
        const rect = button.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      });
    }

    // A single native move can finish dispatching mouseenter even after mouseover opens the dialog.
    const { x, y } = await prepare();
    await page.mouse.move(x, y);
    const native = await state();
    expect(native).toEqual({ ...untouched, events: expect.arrayContaining(['cart:hover', 'cart-send:mouseover:trusted']) });
    expect(native.events).toEqual([...new Set(native.events)]);
    for (const event of native.events) {
      expect(event).toMatch(/^(cart:hover|cart-send:(pointerover|pointerenter|mouseover|mouseenter|pointermove|mousemove):trusted)$/);
    }

    await prepare();
    const result = await execute([hover, close]);
    expect.soft(await state()).toEqual(native);
    await checkRejection(result, blocked, hover);
    expect(result).not.toHaveProperty('progress.close');
  }, 30_000);

  it('ShadowRoot 顶层弹窗失焦后仍阻断下层模态框的选择', async () => {
    await mount();
    await session.page.evaluate(() => {
      const host = document.body.appendChild(document.createElement('section'));
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = '<dialog><select aria-label="配送"><option>road</option><option>air</option></select></dialog>';
    });
    await watchPanel('section dialog');
    const panel = session.page.locator('section dialog');
    await panel.evaluate(el => {
      (el as HTMLDialogElement).showModal();
      const select = el.querySelector('select')!;
      select.blur();
      select.onchange = () => document.querySelector('output')!.append('top:change\n');
    });
    const top = session.page.locator('section').locator('dialog:modal select');
    expect(await top.inputValue()).toBe('road');
    const step = actions('quick')[1];
    const result = await execute([step]);
    expect.soft(await state()).toEqual(untouched);
    expect(await top.inputValue()).toBe('road');
    expect(await panel.getAttribute('data-open-changes')).toBe('1');
    await checkRejection(result, blocked, step);
  }, 30_000);

  it.each([
    { scope: '同源子页', refocus: false },
    { scope: '同源子页', refocus: true },
    { scope: '宿主', refocus: true },
  ])('宿主弹窗阻断 $scope 输入，关闭后恢复原表单（子页夺焦=$refocus）', async ({ scope, refocus }) => {
    const { page } = session;
    const note = `<output></output>
      <script>document.querySelector('input').oninput = e => document.querySelector('output').append(e.target.value)</script>`;
    await page.route('http://orders.test/**', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: route.request().url().endsWith('/cart') ? form('cart') + note
        : form('host') + note + '<iframe name="cart" src="/cart"></iframe><dialog><button id="close" onclick="this.parentElement.close()">返回</button></dialog>',
    }));
    await page.goto('http://orders.test/home');
    const child = page.frame({ name: 'cart' })!;
    const targets = await call<{ id: string; type: string }[]>('app.list_targets');
    const frames = targets.filter(t => t.type === 'webview');
    expect(frames).toHaveLength(1);
    const pages = targets.filter(t => t.type === 'page');
    expect(pages).toHaveLength(1);
    const host = scope === '宿主';
    const step = host ? { ...actions('host')[0], target: pages[0].id } : { ...background[0], target: frames[0].id };
    const read = () => page.evaluate(() => {
      const frame = document.querySelector('iframe')!.contentDocument!;
      return [document, frame].map(doc => [doc.querySelector('input')!.value, doc.querySelector('output')!.textContent]);
    });
    await watchPanel();
    await page.evaluate(refocus => {
      document.querySelector('dialog')!.showModal();
      if (refocus) document.querySelector('iframe')!.contentWindow!.focus();
    }, refocus);
    if (refocus) expect(await child.evaluate(() => document.hasFocus())).toBe(true);
    expect(await page.locator('dialog:modal').count()).toBe(1);
    expect(await read()).toEqual([['old', ''], ['old', '']]);
    const result = await execute([step]);
    expect.soft(await read()).toEqual([['old', ''], ['old', '']]);
    await checkRejection(result, blocked, step);
    expect(await page.locator('dialog:modal').count()).toBe(1);
    expect(await execute([close, step])).toMatchObject({ ok: true });
    expect(await read()).toEqual(host ? [['gift', 'gift'], ['old', '']] : [['old', ''], ['gift', 'gift']]);
    expect(await page.locator('dialog').getAttribute('data-open-changes')).toBe('2');
  }, 30_000);
});
