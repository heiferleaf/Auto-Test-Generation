import { beforeEach, describe, expect, it } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';
import { replyText } from './helpers/read-text-failure';

type Target = { type: string; id: string; title: string };
type Choice = { label: string; value: string; group: string | null; selected: boolean; disabled: boolean };
type Locator = Record<string, string | boolean | undefined>;
type Run = { ok: boolean; error?: string; failedStepId?: string; progress: Record<string, string> };
const method = { role: 'combobox', name: '配送', textExact: true };
const css = { css: '#method' };
const row = (label: string, value: string, group: string | null = null, selected = false, disabled = false): Choice =>
  ({ label, value, group, selected, disabled });
const listing = (options: Choice[], nextOffset: number | null = null, disabled = false) =>
  ({ disabled, options, nextOffset });
const choices = (title: string, selected = 'road') => [
  row(title + '陆运', 'road', null, selected === 'road'),
  row('加急', 'air', '快递', selected === 'air'),
  row('暂停', 'paused', '快递', false, true),
  row('冷藏', 'cold', '专车', false, true),
  row('自提', '', null, selected === ''),
];

// READ_OPTIONS_LIVE=1 with INDEPENDENT_CHROME_EXE or INDEPENDENT_ORDER_ELECTRON.
describe.runIf(process.env.READ_OPTIONS_LIVE === '1')('公开 MCP 发现、选择并核实配送方式', () => {
  const session = useOrderSession();
  const { call } = session;
  const events: string[] = [];
  let host: string;
  let child: string;

  async function serve() {
    // Keep events outside both documents so a reload cannot erase a duplicate submission.
    session.page.on('console', message => {
      if (message.text().startsWith('ship:')) events.push(message.text());
    });
    await session.page.route('https://orders.test/**', route => {
      const main = route.request().url().endsWith('/home');
      const title = main ? '主单' : '子单';
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
        <title>${title}</title>
        <select id="method" aria-label="配送" data-testid="method">
          <option value="road">${title}陆运</option>
          <option hidden value="offline">下线</option>
          <optgroup label="快递">
            <option label="加急" value="air">内部编号</option>
            <option disabled value="paused">暂停</option>
          </optgroup>
          <optgroup hidden label="历史"><option value="old">旧版</option></optgroup>
          <optgroup disabled label="专车"><option value="cold">冷藏</option></optgroup>
          <option value="">自提</option>
          <option style="display:none" value="retired">已撤回</option>
        </select>
        <button id="submit" data-testid="${title}">提交</button><div id="receipt">${title}待提交</div>
        ${main ? '<iframe name="detail" src="/detail" width="540" height="170"></iframe>' : ''}
        <script>
          const select = document.querySelector('select')
          for (const type of ['pointerdown', 'click', 'focusin', 'focusout', 'input', 'change']) {
            document.addEventListener(type, e => {
              if (e.target.closest('select, #fake') || type === 'input' || type === 'change') {
                console.log(['ship', document.title, e.target.id, type, e.target.selectedIndex, e.target.value].join(':'))
              }
            }, true)
          }
          document.querySelector('button').onclick = () => {
            console.log(['ship', document.title, 'submit', select.selectedIndex, select.value].join(':'))
            document.querySelector('#receipt').textContent =
              document.title + '已受理 ' + select.selectedOptions[0].label + ' ' + crypto.randomUUID()
          }
        </script>` });
    });
  }

  let serving: Promise<void> | undefined;
  beforeEach(async () => {
    serving ??= serve();
    await serving;
    await session.page.goto('https://orders.test/home');
    const targets = await call<Target[]>('app.list_targets');
    host = targets.find(t => t.type === 'page' && t.title === '主单')!.id;
    child = targets.find(t => t.type === 'webview' && t.title === '子单')!.id;
    expect(child).not.toBe(host);
    events.length = 0;
  });

  const frame = (id: string) => id === host ? session.page.mainFrame() : session.page.frame({ name: 'detail' })!;
  const read = (targetId: string, locator: Locator = method, offset?: number) =>
    call<ReturnType<typeof listing>>('page.read_options', { targetId, locator, offset });
  const receipt = (targetId: string) => call('page.read_text', { targetId, locator: { css: '#receipt' } });
  const state = () => session.page.evaluate(() => [document, document.querySelector('iframe')!.contentDocument!].map(doc => ({
    receipt: doc.querySelector('#receipt')!.textContent,
    controls: Array.from(doc.querySelectorAll('select'), el => [el.id, el.selectedIndex, el.value]),
  })));

  async function refuse(args: Record<string, unknown>) {
    const result = await session.client.callTool({ name: 'page.read_options', arguments: args });
    const text = replyText(result);
    expect.soft(result.isError, JSON.stringify({ args, text })).toBe(true);
    expect(text).not.toMatch(/unknown (?:MCP )?tool|tool .*not found|未知\s*(?:MCP\s*)?(?:工具|tool)|未注册/i);
    expect.soft(JSON.stringify(result)).not.toMatch(/"options\\?"\s*:\s*\[/);
    return text;
  }

  async function execute(target: string, locator: Locator, params: { value?: string; optionText?: string }, submit = '#submit') {
    const json = JSON.stringify({ schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps: [
      { id: 'pick', type: 'select', source: 'agent', target, locator, params },
      { id: 'submit', type: 'click', source: 'agent', target, locator: { css: submit } },
    ] });
    const script = await call('script.import', { json });
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    expect(events).toEqual([]);
    return call<Run>('actions.execute_steps', { script, includeProgress: true });
  }

  function stopped(result: Run) {
    expect(result).toMatchObject({ ok: false, failedStepId: 'pick', progress: { pick: 'fail' } });
    expect(result.progress).not.toHaveProperty('submit');
  }

  async function rejectWrite(target: string, locator: Locator, params: { value?: string; optionText?: string }) {
    const before = await state();
    const result = await execute(target, locator, params);
    expect(events).toEqual([]);
    expect(await state()).toEqual(before);
    stopped(result);
    return result.error;
  }

  it.each([
    { title: '主单', mode: '精确显示标签' },
    { title: '子单', mode: '空值优先于标签' },
    { title: '主单', mode: '同值隐藏项排在可见项前' },
  ])('$title 从快照发现单选框，按$mode 选择一次后独立核对提交回执', async ({ title, mode }) => {
    const [targetId, other, untouched] = title === '主单' ? [host, child, '子单'] : [child, host, '主单'];
    const duplicate = mode === '同值隐藏项排在可见项前';
    if (duplicate) await session.page.locator('option[value="offline"]').evaluate(el => el.setAttribute('value', 'air'));
    const before = await state();
    expect(await call('page.snapshot', { targetId })).toContainEqual(expect.objectContaining({
      role: 'combobox', name: '配送', visible: true,
    }));
    expect(await receipt(targetId)).toEqual({ text: title + '待提交', truncated: false });
    expect(await call('page.read_text', { targetId, locator: css })).toEqual({ text: '', truncated: false });
    const first = await read(targetId);
    expect(first).toEqual(listing(choices(title)));
    expect(await read(targetId, { testId: 'method' })).toEqual(first);
    expect(await state()).toEqual(before);
    expect(events).toEqual([]);
    const empty = targetId === child;
    const index = empty ? 6 : 2;
    const value = empty ? '' : 'air';
    const label = empty ? '自提' : '加急';
    const params = duplicate ? { value: first.options[1].value }
      : { optionText: first.options[1].label, ...(empty && { value: first.options[4].value }) };
    expect(await execute(targetId, method, params)).toMatchObject({ ok: true, progress: { pick: 'pass', submit: 'pass' } });
    expect(await read(targetId)).toEqual(listing(choices(title, value)));
    expect(await read(other)).toEqual(listing(choices(untouched)));
    const actual = await frame(targetId).locator('#receipt').innerText();
    expect(actual).toMatch(new RegExp('^' + title + '已受理 ' + label + ' [0-9a-f-]{36}$'));
    expect(await receipt(targetId)).toEqual({ text: actual, truncated: false });
    expect(await state()).toEqual(before.map(item => item.receipt === title + '待提交'
      ? { receipt: actual, controls: [['method', index, value]] } : item));
    expect(events).toEqual([
      `ship:${title}:method:input:${index}:${value}`, `ship:${title}:method:change:${index}:${value}`,
      `ship:${title}:submit:${index}:${value}`,
    ]);
  }, 30_000);

  it.each([false, true])('change 同步改回另一项（同值 %s）应报告选择失败且不重试、不提交', async sameValue => {
    await frame(child).evaluate(same => {
      const select = document.querySelector('select')!;
      if (same) select.options[0].value = 'air';
      select.onchange = () => { select.selectedIndex = 0; };
    }, sameValue);
    const before = await state();
    const result = await execute(child, css, { optionText: '加急' });
    expect(events).toEqual(['ship:子单:method:input:2:air', 'ship:子单:method:change:2:air']);
    expect(await state()).toEqual(before);
    stopped(result);
    expect(await read(child)).toEqual(listing(choices('子单').map((item, i) =>
      i === 0 && sameValue ? { ...item, value: 'air' } : item)));
  }, 30_000);

  it.each(['offline', 'old', 'retired', 'cold', 'paused'])('不可选择隐藏或禁用项 %s', async value => {
    await rejectWrite(host, css, { value });
    expect(await read(host)).toEqual(listing(choices('主单')));
  }, 30_000);

  it.each(['missing', 'paused'])('指定值 %s 不存在或已禁用，不能退回有效标签', async value => {
    await rejectWrite(host, css, { value, optionText: '加急' });
    expect(await read(host)).toEqual(listing(choices('主单')));
  }, 30_000);

  it('显示标签为加急时，内部正文不能代替该标签', async () => {
    expect(await read(host, css)).toEqual(listing(choices('主单')));
    await rejectWrite(host, css, { optionText: '内部编号' });
  }, 30_000);

  it.each(['fieldset', 'aria-disabled'])('%s 禁用的控件仍可检查，每项继承禁用，拒绝写入', async kind => {
    await session.page.locator('#method').evaluate((el, mode) => {
      if (mode === 'aria-disabled') return el.setAttribute('aria-disabled', 'true');
      const fieldset = document.createElement('fieldset');
      fieldset.disabled = true;
      el.before(fieldset);
      fieldset.append(el);
    }, kind);
    expect(await read(host, css)).toEqual(listing(choices('主单').map(item => ({ ...item, disabled: true })), null, true));
    await rejectWrite(host, css, { value: 'air' });
  }, 30_000);

  it('上级区域声明禁用时，下拉框只读且选项全部禁用', async () => {
    await session.page.locator('#method').evaluate(el => {
      const group = document.createElement('div');
      group.setAttribute('role', 'group');
      group.setAttribute('aria-disabled', 'true');
      el.before(group);
      group.append(el);
    });
    expect.soft(await read(host, css)).toEqual(listing(choices('主单').map(item => ({ ...item, disabled: true })), null, true));
    await rejectWrite(host, css, { value: 'air' });
  }, 30_000);

  it('父级隐藏但控件自身恢复可见，按角色和名称读写必须拒绝歧义', async () => {
    await session.page.locator('#method').evaluate(el => el.insertAdjacentHTML('afterend',
      '<div style="visibility:hidden"><select style="visibility:visible" id="other" aria-label="配送">' +
      '<option value="old">旧单</option><option value="air">加急</option></select></div>'));
    expect(await session.page.locator('#other').isVisible()).toBe(true);
    await refuse({ targetId: host, locator: method });
    await rejectWrite(host, method, { value: 'air' });
    expect(await read(host, { css: '#other' })).toEqual(listing([row('旧单', 'old', null, true), row('加急', 'air')]));
  }, 30_000);

  it.each([false, true])('无标签下拉框不能以隐藏选项文字定位（aria-labelledby 引用该项 %s）', async referenced => {
    await session.page.locator('#method').evaluate((el, reference) => {
      el.removeAttribute('aria-label');
      el.removeAttribute('data-testid');
      el.innerHTML = '<option hidden id="old">旧配送</option><option selected value="road">陆运</option><option value="air">加急</option>';
      if (reference) el.setAttribute('aria-labelledby', 'old');
    }, referenced);
    const nodes = await call<Locator[]>('page.snapshot', { targetId: host });
    expect(nodes.filter(node => node.role === 'combobox' && node.visible === true)).toHaveLength(1);
    expect.soft(nodes).not.toContainEqual(
      expect.objectContaining({ role: 'combobox', name: expect.stringContaining('旧配送') }));
    for (const locator of [
      { role: 'combobox', name: '旧配送 陆运 加急', textExact: true },
      { role: 'combobox', name: '旧配送' },
      { role: 'combobox', text: '旧配送' },
    ]) {
      await refuse({ targetId: host, locator });
      await rejectWrite(host, locator, { value: 'air' });
    }
  }, 30_000);

  it('隐藏容器中的原生选项既不列出也不能写入', async () => {
    await session.page.locator('#method').evaluate(el => {
      const wrapper = document.createElement('div');
      wrapper.hidden = true;
      wrapper.append(new Option('隐藏配送', 'b'));
      el.append(wrapper);
    });
    expect(await session.page.locator('#method').evaluate(el =>
      Array.from((el as HTMLSelectElement).options, item => item.value))).toContain('b');
    expect.soft(await read(host, css)).toEqual(listing(choices('主单')));
    await rejectWrite(host, css, { value: 'b' });
  }, 30_000);

  it('相同名称、值与重复标签保留原顺序，拒绝含糊、冲突或部分匹配的选择', async () => {
    await frame(child).locator('#method').evaluate(el => {
      el.insertAdjacentHTML('beforeend', '<option value="air">次日达</option><option value="fast">加急</option>');
      el.insertAdjacentHTML('beforebegin', '<select id="other" aria-label="配送"><option>未选</option><option value="fast">加急</option></select>');
    });
    const scoped = { ...method, ...css, xpath: '//select[@id="method"]' };
    expect(await read(child, scoped)).toEqual(listing([...choices('子单'), row('次日达', 'air'), row('加急', 'fast')]));
    for (const locator of [method, { css: 'select' }, { xpath: '//select' }, { ...css, xpath: '//select[@id="other"]' },
      { ...css, name: '退货' }]) {
      await refuse({ targetId: child, locator });
      await rejectWrite(child, locator, { value: 'fast' });
    }
    for (const params of [{ value: 'air' }, { optionText: '加急' }, { optionText: '次日' }, { value: 'fas' }]) {
      await rejectWrite(child, scoped, params);
    }
  }, 60_000);

  it.each([
    { css: 'select[aria-label="配送"]' },
    { xpath: '//select[@aria-label="配送"]' },
  ])('同名隐藏框在前时仅可读写可见配送框 %o', async locator => {
    await session.page.locator('#method').evaluate(el => el.insertAdjacentHTML('beforebegin',
      '<select hidden id="old" aria-label="配送"><option value="old">旧单</option><option value="air">旧加急</option></select>'));
    const first = await read(host, locator);
    expect(first).toEqual(listing(choices('主单')));
    expect(await execute(host, locator, { value: first.options[1].value })).toMatchObject({
      ok: true, progress: { pick: 'pass', submit: 'pass' },
    });
    expect(await read(host, locator)).toEqual(listing(choices('主单', 'air')));
    expect((await state())[0]).toEqual({
      receipt: expect.stringMatching(/^主单已受理 加急 /), controls: [['old', 0, 'old'], ['method', 2, 'air']],
    });
    expect(events).toEqual(['ship:主单:method:input:2:air', 'ship:主单:method:change:2:air', 'ship:主单:submit:2:air']);
  }, 30_000);

  it('按可见序号翻页，跨页同值仍须拒绝，读完不重头返回', async () => {
    const options = Array.from({ length: 104 }, (_, i) => row('线路' + i, String(i === 103 ? 1 : i), null, i === 0));
    await session.page.evaluate(rows => {
      const el = document.querySelector('select')!;
      el.innerHTML = rows.map(item => '<option hidden>旧线路</option><option value="' + item.value + '">' + item.label + '</option>').join('');
      el.selectedIndex = 1;
    }, options);
    const first = await read(host);
    expect(first).toEqual(listing(options.slice(0, 50), 50));
    const second = await read(host, css, first.nextOffset!);
    expect(second).toEqual(listing(options.slice(50, 100), 100));
    expect(await read(host, css, second.nextOffset!)).toEqual(listing(options.slice(100)));
    for (const offset of [104, Number.MAX_SAFE_INTEGER]) expect(await read(host, css, offset)).toEqual(listing([]));
    await rejectWrite(host, css, { value: '1' });
    // The first choice of page two has 50 visible and 51 hidden options before it.
    expect(await execute(host, css, { value: second.options[0].value })).toMatchObject({
      ok: true, progress: { pick: 'pass', submit: 'pass' },
    });
    expect(events).toEqual(['ship:主单:method:input:101:50', 'ship:主单:method:change:101:50', 'ship:主单:submit:101:50']);
    expect(await state()).toEqual([
      { receipt: expect.stringMatching(/^主单已受理 线路50 [0-9a-f-]{36}$/), controls: [['method', 101, '50']] },
      { receipt: '子单待提交', controls: [['method', 0, 'road']] },
    ]);
    expect(await read(host, css, 50)).toEqual(listing(second.options.map((item, i) => ({ ...item, selected: i === 0 })), 100));
  }, 30_000);

  it('合计 4000 码点保留整项，再多一个码点须另起一页，单项超长明确失败', async () => {
    const label = '📦'.repeat(3993);
    await session.page.locator('#method').evaluate((el, text) => {
      el.innerHTML = '<optgroup label="仓"><option value="A">首</option><option value="B12">' + text +
        '</option></optgroup><option value="">末</option>';
    }, label);
    expect(await read(host)).toEqual(listing([row('首', 'A', '仓', true), row(label, 'B12', '仓')], 2));
    expect(await read(host, css, 2)).toEqual(listing([row('末', '')]));
    await session.page.locator('#method option').nth(1).evaluate(el => el.append('超长测试'));
    await refuse({ targetId: host, locator: css, offset: 1 });
    expect(events).toEqual([]);
  });

  it('单项超出 4000 码点时不能用短值绕过读取限制并提交', async () => {
    // 标签 3996 码点，值 air 和组名快递再占 5 个码点。
    await session.page.locator('#method option[value="air"]').evaluate(el => el.setAttribute('label', '📦'.repeat(3996)));
    await refuse({ targetId: host, locator: css, offset: 1 });
    await rejectWrite(host, css, { value: 'air' });
  }, 30_000);

  it('非法输入明确拒绝，不得改读默认界面', async () => {
    const main = expect.objectContaining({ role: 'button', testId: '主单' });
    expect(await call('page.snapshot')).toContainEqual(main);
    expect(await read(child, css)).toEqual(listing(choices('子单')));
    expect(await call('page.snapshot')).toContainEqual(main);
    for (const targetId of [undefined, '', 'missing']) await refuse({ targetId, locator: css });
    for (const offset of [-1, 0.5, '0', null, Number.MAX_SAFE_INTEGER + 1]) await refuse({ targetId: child, locator: css, offset });
    for (const locator of [undefined, {}, { css: ' ' }, { ...css, unknown: true }]) {
      await refuse({ targetId: child, locator });
    }
    await refuse({ targetId: child, locator: css, unknown: true });
    expect(await call('page.snapshot')).toContainEqual(main);
    expect(events).toEqual([]);
  }, 30_000);

  it('多选和伪下拉已有匹配项也不能读取或写入', async () => {
    await frame(child).locator('body').evaluate(body => body.insertAdjacentHTML('beforeend', `
      <select multiple id="many"><option selected value="road">陆运</option><option value="air">加急</option></select>
      <div id="fake" role="combobox" aria-expanded="true">
        <div role="option" aria-selected="true" data-value="road">陆运</div>
        <div role="option" aria-selected="false" data-value="air">加急</div>
      </div>`));
    const selection = () => frame(child).evaluate(() => ({
      values: Array.from(document.querySelectorAll<HTMLOptionElement>('#many option:checked'), el => el.value),
      custom: document.querySelector('#fake')!.outerHTML,
    }));
    const before = await selection();
    for (const locator of [{ css: '#many' }, { css: '#fake' }]) {
      await refuse({ targetId: child, locator });
      await rejectWrite(child, locator, { value: 'air' });
      expect(await selection()).toEqual(before);
    }
  }, 30_000);

  it('模态中只允许同名的弹窗配送控件，关闭后背景恢复', async () => {
    const { page } = session;
    const modal = /模态|弹窗|弹框|对话框|弹出窗口|modal|dialog/i;
    await page.evaluate(() => {
      const dialog = document.body.appendChild(document.createElement('dialog'));
      dialog.innerHTML = `<button id="confirm" autofocus>提交</button>
        <select id="quick" aria-label="配送"><option value="road">临时陆运</option><option value="air">临时加急</option></select>
        <output>未提交</output>`;
      dialog.querySelector('button')!.onclick = () => {
        const select = dialog.querySelector('select')!;
        console.log('ship:弹窗:submit:' + select.selectedIndex + ':' + select.value);
        dialog.querySelector('output')!.textContent = select.selectedOptions[0].label;
      };
      dialog.showModal();
    });
    expect(await refuse({ targetId: host, locator: css })).toMatch(modal);
    expect(await rejectWrite(host, css, { value: 'air' })).toMatch(modal);
    expect(await read(host, method)).toEqual(listing([row('临时陆运', 'road', null, true), row('临时加急', 'air')]));
    expect(await execute(host, method, { value: 'air' }, '#confirm')).toMatchObject({
      ok: true, progress: { pick: 'pass', submit: 'pass' },
    });
    expect(await read(host, method)).toEqual(listing([row('临时陆运', 'road'), row('临时加急', 'air', null, true)]));
    expect(await page.locator('dialog:modal output').innerText()).toBe('临时加急');
    expect(await state()).toEqual([
      { receipt: '主单待提交', controls: [['method', 0, 'road'], ['quick', 1, 'air']] },
      { receipt: '子单待提交', controls: [['method', 0, 'road']] },
    ]);
    expect(events.splice(0)).toEqual(['ship:主单:quick:input:1:air', 'ship:主单:quick:change:1:air', 'ship:弹窗:submit:1:air']);
    await page.evaluate(() => document.querySelector('dialog')!.close());
    expect(await read(host, method)).toEqual(listing(choices('主单')));
    expect(await execute(host, css, { value: 'air' })).toMatchObject({ ok: true });
    expect(await read(host, method)).toEqual(listing(choices('主单', 'air')));
    expect(events).toEqual(['ship:主单:method:input:2:air', 'ship:主单:method:change:2:air', 'ship:主单:submit:2:air']);
  }, 30_000);

  it('透明宿主、同址子页重建均不能改读或改写其他对象', async () => {
    const { page } = session;
    expect(await read(child)).toEqual(listing(choices('子单')));
    await page.locator('iframe').evaluate(el => { el.style.opacity = '0'; });
    await refuse({ targetId: child, locator: css });
    await rejectWrite(child, css, { value: 'air' });
    await page.locator('iframe').evaluate(el => { el.style.opacity = '1'; el.replaceWith(el.cloneNode(true)); });
    await page.frameLocator('iframe').locator('option').first().evaluate(el => { el.textContent = '新子单陆运'; });
    await refuse({ targetId: child, locator: css });
    const replacement = (await call<Target[]>('app.list_targets')).find(t => t.type === 'webview')!.id;
    expect(replacement).not.toBe(child);
    expect(await read(replacement, css)).toEqual(listing(choices('新子单')));
    await refuse({ targetId: child, locator: css });
    await rejectWrite(child, css, { value: 'air' });
    expect(await read(replacement, css)).toEqual(listing(choices('新子单')));
    expect(events).toEqual([]);
  }, 30_000);
});
