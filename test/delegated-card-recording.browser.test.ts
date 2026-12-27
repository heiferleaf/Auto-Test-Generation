import { fileURLToPath } from 'node:url';
import type { ConsoleMessage } from 'playwright';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type { Locator, Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
// 与工单验收是同一业务。这里只改变卡片声明、事件冒泡路径或不相关组件，不扩大功能分母。
const cards = ['负 tabindex', 'generic 具名', 'generic 标题', '纯文字'] as const;
const recordedCards = [...cards, '卡片自身访问器'] as const;
const titleOnly = '无 role 标题';
const neighbours = ['同名表单控件', '组件访问器'] as const;
type Variant = typeof recordedCards[number] | typeof neighbours[number] | typeof titleOnly;
type Action = 'open' | 'save';
type Control = { visible: boolean; enabled: boolean; role?: string; name?: string; text?: string };
const initial = '未操作工单';
const receipts = { open: '工单 A17 详情：更换镜头', save: '已保存 A17 的意见：现场复核' };

function workspace(variant: Variant) {
  const row = (id: string, detail: string) => {
    const label = '打开工单 ' + id;
    const index = variant === '负 tabindex' && id === 'A17' ? -1 : 0;
    const role = variant.startsWith('generic') ? 'role="generic"' : '';
    const name = variant === '纯文字' ? '' : (variant.endsWith('标题') ? 'title' : 'aria-label') + '="' + label + '"';
    const caption = variant === '纯文字' ? label : variant === '卡片自身访问器' ? '打开详情' : '<span>打开详情</span>';
    return `<article data-order="${id}" data-detail="${detail}">工单 ${id}
      <div tabindex="${index}" ${role} ${name}>${caption}</div>
      <div contenteditable="plaintext-only" aria-label="处理意见 ${id}"></div>
      <button>提交意见 ${id}</button></article>`;
  };
  return `<!doctype html><meta charset="utf-8"><title>派单中心</title>
    <style>article {display:flex; align-items:center; gap:8px; margin:8px 0}
      article div {min-width:120px; border:1px solid; padding:7px} span {display:block}</style>
    <aside><div tabindex="0"><span style="cursor:pointer">工单阅读须知</span></div>
    ${variant === '同名表单控件' ? '<form><input name="getAttribute" aria-label="筛选" value="保留"></form>' : ''}
    ${variant === '组件访问器' ? '<order-badge>维修组</order-badge>' : ''}</aside>
    <main>${row('A170', '校准称重台')}${row('A17', '更换镜头')}</main><output>${initial}</output>`;
}

describe.runIf(!!executablePath && process.env.GENERIC_OBSERVATION_LIVE === '1')('委托式工单卡片的发现、操作和录制', () => {
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call } = session;
  const journal: string[] = [];
  beforeEach(() => {
    const { page } = session;
    page.setDefaultTimeout(5000);
    const log = (message: ConsoleMessage) => {
      if (message.text().startsWith('order:')) journal.push(message.text().slice(6));
    };
    page.on('console', log);
    onTestFinished(() => { page.off('console', log); });
  });

  async function mount(variant: Variant) {
    const { page } = session;
    const start = journal.length;
    await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(workspace(variant)));
    if (variant.endsWith('标题')) {
      // Both rows display the same caption. Only the title distinguishes the requested card.
      expect(await page.locator('body').innerText()).not.toContain('打开工单');
      const role = variant === titleOnly ? null : 'generic';
      expect(await page.locator('article [tabindex]').evaluateAll(elements => elements.map(el => [
        el.getAttribute('role'), el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent,
      ]))).toEqual([
        [role, null, '打开工单 A170', '打开详情'],
        [role, null, '打开工单 A17', '打开详情'],
      ]);
    }
    await page.evaluate(guardCard => {
      const form = document.querySelector('form');
      if (form && !Object.is(form.getAttribute, form.querySelector('input'))) throw new Error('表单未暴露同名控件');
      if (guardCard) {
        const card = document.querySelector('article[data-order="A17"] [tabindex]')!;
        Object.defineProperty(card, 'getAttribute', {
          get() { console.info('order:读取卡片访问器'); throw new Error('不可调用组件查询接口'); },
        });
      }
      if (document.querySelector('order-badge')) {
        class Badge extends HTMLElement {}
        Object.defineProperty(Badge.prototype, 'getAttribute', {
          get() { console.info('order:读取组件访问器'); throw new Error('禁止读取组件访问器'); },
        });
        customElements.define('order-badge', Badge);
      }
      const status = document.querySelector('output')!;
      for (const type of ['pointerdown', 'click', 'input']) {
        document.addEventListener(type, event => {
          if (!(event.target instanceof HTMLElement)) return;
          const row = event.target.closest('article');
          const id = row?.dataset.order;
          if (row && event.target.isContentEditable) {
            if (type === 'input') {
              row.dataset.note = event.target.innerText;
              console.info('order:input ' + id + ' ' + event.isTrusted + ' ' + row.dataset.note);
            } else console.info('order:' + type + ' edit ' + id + ' ' + event.isTrusted);
            return;
          }
          // 同一行首个控件负责打开工单，是否显式声明 tabindex 不影响委托行为。
          const action = event.target.closest('article > :first-child') ? 'open' : event.target.matches('button') ? 'save' : 'other';
          console.info('order:' + type + ' ' + action + ' ' + id + ' ' + event.isTrusted);
          if (type !== 'click' || !row) return;
          if (action === 'open') status.value = '工单 ' + id + ' 详情：' + row.dataset.detail;
          if (action === 'save') status.value = '已保存 ' + id + ' 的意见：' + row.dataset.note;
        });
      }
    }, variant === '卡片自身访问器');
    async function check(action?: Action) {
      const state = await page.evaluate(() => ({
        receipt: document.querySelector('output')!.innerText,
        drafts: Array.from(document.querySelectorAll('[contenteditable]'), el => el.textContent),
        filters: Array.from(document.querySelectorAll('form input'), el => (el as HTMLInputElement).value),
      }));
      expect(state).toEqual({
        receipt: action ? receipts[action] : initial, drafts: ['', action === 'save' ? '现场复核' : ''],
        filters: variant === '同名表单控件' ? ['保留'] : [],
      });
      const effects = journal.slice(start);
      const expected: string[] = [];
      if (action === 'save') {
        // 鼠标聚焦可选，只允许在输入前点击本次编辑框一次。
        if (effects[0] === 'pointerdown edit A17 true') expected.push('pointerdown edit A17 true', 'click edit A17 true');
        const field = 'input A17 true ';
        const edits = effects.filter(e => e.startsWith(field));
        // 仅允许空稿或目标意见的前缀，末尾的正确值不能掩盖中途写错。
        for (const edit of edits) expect('现场复核'.startsWith(edit.slice(field.length)), edit).toBe(true);
        const completed = field + '现场复核';
        expect(edits.at(-1)).toBe(completed);
        expect(edits.filter(edit => edit === completed)).toHaveLength(1);
        expected.push(...edits);
      }
      if (action) expected.push('pointerdown ' + action + ' A17 true', 'click ' + action + ' A17 true');
      expect(effects).toEqual(expected);
    }
    await check();
    return check;
  }

  // 只有真实用户对照组和录制使用夹具定位；Agent 成稿只能取自公开观察结果。
  async function user(action: Action) {
    const row = session.page.locator('article[data-order="A17"]');
    if (action === 'open') {
      // 测试驱动只取位置，避免自身为判定可操作性而读取应用覆盖的 getAttribute。
      const point = await row.evaluate(element => {
        const box = element.firstElementChild!.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      });
      await session.page.mouse.click(point.x, point.y);
    } else {
      await row.locator('[contenteditable]').click();
      await session.page.keyboard.insertText('现场复核');
      await row.locator('button').click();
    }
  }

  async function target() {
    const targets = await call<{ id: string; title: string }[]>('app.list_targets');
    const matches = targets.filter(t => t.title === '派单中心');
    expect(matches).toHaveLength(1);
    return matches[0].id;
  }

  async function load(steps: Step[]) {
    const draft: Script = { schema: 'electron-auto-test/step/v2', app: { name: '派单中心' }, steps };
    const { json } = await call<{ json: string }>('script.export', { script: draft });
    const script = await call<Script>('script.import', { json });
    expect(script.steps).toEqual(steps);
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    return script;
  }

  async function replay(steps: Step[], id: string, check: Awaited<ReturnType<typeof mount>>, action: Action) {
    const script = await load(steps);
    const read = () => call<{ text: string; truncated: boolean }>('page.read_text', { targetId: id });
    const before = await read();
    expect(before.text).toContain(initial);
    expect(before.text).not.toContain(receipts[action]);
    await check();
    const result = await call('actions.execute_steps', { script, includeProgress: true });
    expect.soft(result, JSON.stringify(result)).toMatchObject({ ok: true, progress: Object.fromEntries(steps.map(s => [s.id, 'pass'])) });
    const after = await read();
    expect(after.truncated).toBe(false);
    expect(after.text).toContain(receipts[action]);
    expect(after.text).not.toContain(initial);
    await check(action);
  }

  const agentCases = [
    { variant: titleOnly, action: 'open' } as const,
    ...[...cards, ...neighbours].map(variant => ({ variant, action: 'open' as const })),
    ...neighbours.map(variant => ({ variant, action: 'save' as const })),
  ].map(item => ({ ...item, via: item.variant === '纯文字' ? 'page.read_text 正文回放（不计快照发现）' : 'page.snapshot 定位' }));
  it.each(agentCases)('$variant 与同页编辑互不干扰，实际用户和公开 MCP 均可 $action，$via', async ({ variant, action }) => {
    const direct = await mount(variant);
    await user(action);
    await direct(action);
    const check = await mount(variant);
    const id = await target();
    const nodes = await call<Control[]>('page.snapshot', { targetId: id });
    const available = nodes.filter(n => n.visible && n.enabled);
    // 延续 discovery-card-mcp 对无名阅读容器的约定，内部文字有手形光标也不是独立控件。
    expect(nodes.filter(n => n.visible && [n.name, n.text].includes('工单阅读须知'))).toEqual([]);
    const observed = (label: string): Locator => {
      const matches = available.filter(n => n.name === label || n.text === label);
      expect(matches, '应唯一发现 ' + label + '，快照 ' + JSON.stringify(nodes)).toHaveLength(1);
      const { role, name, text } = matches[0];
      return { ...(role && { role }), ...(name === label ? { name } : { text }), textExact: true };
    };
    const base = { source: 'agent', target: id } as const;
    if (action === 'save') {
      await replay([
        { ...base, id: 'edit', type: 'fill', locator: observed('处理意见 A17'), params: { value: '现场复核' } },
        { ...base, id: 'save', type: 'click', locator: observed('提交意见 A17') },
      ], id, check, action);
    } else {
      let locator: Locator;
      if (variant === '纯文字') {
        const { text } = await call<{ text: string }>('page.read_text', { targetId: id });
        const titles = [...text.matchAll(/打开工单 A17(?!\d)/g)].map(match => match[0]);
        expect(titles).toHaveLength(1);
        locator = { text: titles[0], textExact: true };
      } else locator = observed('打开工单 A17');
      if (variant.endsWith('标题')) expect(locator.name).toBe('打开工单 A17');
      await replay([{ ...base, id: 'open', type: 'click', locator }], id, check, action);
    }
  }, 30_000);

  it.each(['执行前', '悬停时'])('%s 出现与无角色标题卡片同名的按钮，精确名称须拒绝两者', async when => {
    const { page } = session;
    await page.mouse.move(620, 320);
    const check = await mount(titleOnly);
    const id = await target();
    const nodes = await call<Control[]>('page.snapshot', { targetId: id });
    const matches = nodes.filter(node => node.visible && node.enabled && node.name === '打开工单 A17');
    expect(matches).toHaveLength(1);
    const name = matches[0].name!;
    // 故意只使用公开观察所得精确名称，不附带角色或结构来排除后出现的另一个对象。
    const script = await load([{ id: 'open', type: 'click', source: 'agent', target: id, locator: { name, textExact: true } }]);
    const card = page.locator('article[data-order="A17"] [tabindex]');
    const button = page.getByRole('button', { name, exact: true });
    const box = await card.boundingBox();
    expect(box).not.toBeNull();
    await card.evaluate((element, hover) => {
      const addButton = () => {
        const button = document.createElement('button');
        button.textContent = element.getAttribute('title');
        button.style.cssText = 'position:fixed; right:12px; bottom:12px';
        document.querySelector('article[data-order="A170"]')!.append(button);
      };
      if (hover) element.addEventListener('pointerenter', addButton, { once: true });
      else addButton();
    }, when === '悬停时');
    expect(await button.count()).toBe(when === '悬停时' ? 0 : 1);
    await check();
    const result = await call('actions.execute_steps', { script });
    await check();
    expect(await button.isVisible()).toBe(true);
    expect(await button.isEnabled()).toBe(true);
    expect(await card.boundingBox()).toEqual(box);
    expect((await button.boundingBox())!.y).toBeGreaterThan(box!.y + box!.height);
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: false, failedStepId: 'open',
      error: expect.stringMatching(/\bLOCATOR_AMBIGUOUS\b|匹配多个(?:可见)?(?:控件|元素)|(?:定位|目标|元素|控件).{0,20}(?:歧义|不再唯一|不唯一)/),
    });
  }, 30_000);

  async function recordOpen(recorded: Awaited<ReturnType<typeof mount>>) {
    const id = await target();
    await call('record.start');
    let stopped: { events: Pick<Step, 'type' | 'target' | 'locator'>[] };
    try { await user('open'); }
    finally { stopped = await call('record.stop'); }
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    await recorded('open');
    for (const actions of [stopped.events, steps]) {
      expect(actions.map(a => [a.type, a.target ?? id])).toEqual([['click', id]]);
      expect(actions[0].locator).toBeDefined();
    }
    expect(steps[0].source).toBe('recorded');
    expect(steps[0].locator).toEqual(stopped.events[0].locator);
    return { steps, id };
  }

  it.each(recordedCards)('%s 的真实鼠标首击只录制一次，原稿直接回放仍打开 A17', async variant => {
    const { steps, id } = await recordOpen(await mount(variant));
    const fresh = await mount(variant);
    expect(await target()).toBe(id);
    await replay(steps, id, fresh, 'open');
  }, 30_000);

  const prefix = '打开设备维修工单 ' + '装配区检测设备复核记录'.repeat(16);
  const shortcut = { kind: '快捷键式后缀', original: '打开工单 (Ctrl+Enter)', other: '打开工单 (Ctrl+Shift+Enter)' };
  const long = { kind: '长标题', original: prefix + ' A17', other: prefix + ' A18' };
  const focusableCards = [
    { ...shortcut, role: null, attribute: 'aria-label' },
    { ...long, role: null, attribute: 'title' },
    { ...shortcut, role: 'row', attribute: 'title' },
    { ...long, role: 'row', attribute: 'aria-label' },
    { ...shortcut, role: 'button', attribute: 'aria-label' },
    { ...long, role: 'button', attribute: 'title' },
  ];
  const names = [
    ...focusableCards.map(card => ({ ...card, tag: 'div', tabindex: '0' })),
    ...[shortcut, long].flatMap(name => [
      { tag: 'button', role: null }, { tag: 'div', role: 'button' }, { tag: 'div', role: 'row' },
    ].map(control => ({ ...name, ...control, attribute: 'aria-label', tabindex: null }))),
  ];
  // A18 与 A17 的完整名称不同。本组只验证可由完整名称区分的换单，同名按钮冲突由上面的独立场景核对。
  async function namedCard({ tag, tabindex, role, attribute }: typeof names[number], name: string, order: 'A17' | 'A18') {
    const check = await mount(titleOnly);
    const row = session.page.locator('article').last();
    await row.evaluate((element, { tag, tabindex, role, attribute, name, order }) => {
      element.setAttribute('data-order', order);
      if (order === 'A18') element.setAttribute('data-detail', '更换传感器');
      element.firstChild!.textContent = '工单 ' + order;
      element.querySelector('[contenteditable]')!.setAttribute('aria-label', '处理意见 ' + order);
      element.querySelector('button')!.textContent = '提交意见 ' + order;
      const previous = element.firstElementChild!;
      const card = document.createElement(tag);
      if (tabindex !== null) card.setAttribute('tabindex', tabindex);
      if (role) card.setAttribute('role', role);
      card.setAttribute(attribute, name);
      card.append(...previous.childNodes);
      previous.replaceWith(card);
      // 让完整名称在用户界面可见，保持点击区域自身的文案和位置不变。
      const heading = document.createElement('p');
      heading.style.cssText = 'height:80px;margin:0;font:12px/15px sans-serif;overflow-wrap:anywhere';
      heading.textContent = '工单 ' + order + ' · ' + name;
      element.before(heading);
    }, { tag, tabindex, role, attribute, name, order });
    const heading = session.page.locator('main p');
    expect(await heading.isVisible()).toBe(true);
    expect(await heading.innerText()).toBe('工单 ' + order + ' · ' + name);
    expect(await heading.evaluate(el => el.scrollHeight <= el.clientHeight)).toBe(true);
    const card = row.locator(':scope > :first-child');
    expect(await card.evaluate(el => el.localName)).toBe(tag);
    expect(await card.getAttribute('tabindex')).toBe(tabindex);
    expect(await card.getAttribute('role')).toBe(role);
    expect(await card.getAttribute(attribute)).toBe(name);
    expect(await card.innerText()).toBe('打开详情');
    const box = await card.boundingBox();
    expect(box).not.toBeNull();
    return { check, box, card };
  }

  async function replayRecordedOpen(steps: Step[], id: string, check: Awaited<ReturnType<typeof mount>>, changed: boolean) {
    expect(await target()).toBe(id);
    if (!changed) return replay(steps, id, check, 'open');
    const script = await load(steps);
    await check();
    const result = await call('actions.execute_steps', { script, includeProgress: true });
    await check();
    expect(result, JSON.stringify({ steps, result })).toMatchObject({
      ok: false, failedStepId: steps[0].id, progress: { [steps[0].id]: 'fail' },
      error: expect.stringMatching(/LOCATOR_|未找到|找不到|无匹配|未匹配|未命中|不匹配|不一致|身份变化|定位冲突|no match|not found|mismatch/i),
    });
  }

  it.each(names.flatMap(item => [false, true].map(replaced => ({ ...item, replaced }))))(
    '$kind 的录制原稿核对同位置工单的完整名称，$tag role=$role tabindex=$tabindex，$attribute，名称变化=$replaced', async sample => {
      const { original, other, replaced } = sample;
      const before = await namedCard(sample, original, 'A17');
      const { steps, id } = await recordOpen(before.check);
      const fresh = await namedCard(sample, replaced ? other : original, replaced ? 'A18' : 'A17');
      expect(fresh.box).toEqual(before.box);
      await replayRecordedOpen(steps, id, fresh.check, replaced);
    }, 30_000,
  );

  it.each([
    { ...shortcut, tag: 'div', role: null, tabindex: '0', attribute: 'title' },
    { ...long, tag: 'button', role: null, tabindex: null, attribute: 'aria-label', other: long.original + ' 并归档' },
  ])('同一工单原节点只改 $attribute 的$kind，不能再次按下', async sample => {
    const { card, box, check } = await namedCard(sample, sample.original, 'A17');
    const { steps, id } = await recordOpen(check);
    const body = session.page.locator('body');
    const visible = await body.innerText();
    await card.evaluate((el, { attribute, other }) => el.setAttribute(attribute, other), sample);
    expect(await card.getAttribute(sample.attribute)).toBe(sample.other);
    expect(await card.evaluate(el => el.closest('article')?.dataset.order)).toBe('A17');
    expect(await card.boundingBox()).toEqual(box);
    expect(await body.innerText()).toBe(visible);
    // 原回执一直保留。累计事件也必须仍只有录制时的一次真实按下和点击。
    await replayRecordedOpen(steps, id, () => check('open'), true);
  }, 30_000);

  // 同一工单的命令换了含义。按钮只靠可见文字区分，位置、标签、样式、行内容均保持不变。
  async function commandButton(tag: string, caption: string, archive: boolean) {
    const check = await mount(titleOnly);
    const row = session.page.locator('article').last();
    await row.evaluate((element, { tag, caption, archive }) => {
      const button = document.createElement(tag);
      if (tag === 'div') button.setAttribute('role', 'button');
      button.style.cssText = 'flex:none;width:270px;height:140px;box-sizing:border-box;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/16px sans-serif';
      button.textContent = caption;
      // 归档和打开是两项效果。归档发生时，委托的打开回执也会显示已归档状态。
      button.addEventListener('click', () => {
        if (!archive) return;
        element.setAttribute('data-detail', '更换镜头（已归档）');
        console.info('order:归档 A17');
      });
      element.firstElementChild!.replaceWith(button);
    }, { tag, caption, archive });
    const button = row.locator(':scope > :first-child');
    expect(await button.innerText()).toBe(caption);
    expect(await button.evaluate(el => ({
      tag: el.localName, role: el.getAttribute('role'),
      hints: el.getAttributeNames().filter(key => /^(aria-|title$|tabindex$)/.test(key)),
      fits: el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth,
    }))).toEqual({ tag, role: tag === 'div' ? 'button' : null, hints: [], fits: true });
    const box = await button.boundingBox();
    expect(box).not.toBeNull();
    return { check, box };
  }

  const visibleCommands = [
    { kind: '短标题', command: '打开工单' },
    { kind: '多行标题', command: '设备维修 A17\n打开工单' },
    { kind: '长标题', command: '打开' + '装配区检测设备复核记录'.repeat(9) + '工单 A17' },
  ];
  it.each(visibleCommands.flatMap(item => ['button', 'div'].flatMap(tag =>
    [false, true].map(archive => ({ ...item, tag, archive })),
  )))('可见指令前缀 $tag $kind 原稿只允许原命令，追加归档=$archive', async ({ tag, command, archive }) => {
    const before = await commandButton(tag, command, false);
    const { steps, id } = await recordOpen(before.check);
    const fresh = await commandButton(tag, command + (archive ? '并归档' : ''), archive);
    expect(fresh.box).toEqual(before.box);
    await replayRecordedOpen(steps, id, fresh.check, archive);
  }, 30_000);
});
