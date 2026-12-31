import { fileURLToPath } from 'node:url';
import type { ConsoleMessage, Route } from 'playwright';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type { Locator, Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { stepFailureDetail } from './helpers/step-failure';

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
  const commands: string[] = [];
  const origin = 'http://delegated-orders.test';
  const pattern = origin + '/**';
  const documents = new Map<string, string>();
  let navigation = 0;
  let activeDocument = '';
  beforeEach(async () => {
    const { page } = session;
    page.setDefaultTimeout(5000);
    const log = (message: ConsoleMessage) => {
      // 控制台消息可能晚于导航到达，以事件发生时的文档地址归属，不按收到的时间分组。
      const text = message.text();
      const prefix = activeDocument + ' ';
      if (!text.startsWith(prefix)) return;
      const entry = text.slice(prefix.length);
      if (entry.startsWith('order:')) journal.push(entry.slice(6));
      if (entry.startsWith('command:')) commands.push(entry.slice(8));
    };
    const serve = (route: Route) => {
      const body = documents.get(route.request().url());
      if (body === undefined || !route.request().isNavigationRequest()) return route.abort('blockedbyclient');
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    };
    page.on('console', log);
    onTestFinished(async () => {
      page.off('console', log);
      await page.unroute(pattern, serve);
    });
    await page.route(pattern, serve);
  });

  async function mount(variant: Variant) {
    const { page } = session;
    const start = journal.length;
    // 同站点导航避免反复切换渲染进程。每次使用独立地址，迟到的请求不能取得下一份工单。
    const url = origin + '/orders/' + ++navigation + '.html';
    activeDocument = url;
    documents.set(url, workspace(variant));
    try {
      const response = await page.goto(url);
      expect(response?.status()).toBe(200);
      expect(page.url()).toBe(url);
    } finally {
      documents.delete(url);
    }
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
      const log = (event: string) => console.info(location.href + ' order:' + event);
      // 录制和回放必须各自从全新文档开始，旧页面的事件监听及组件定义不可沿用。
      const marker = Symbol.for('delegated-orders.document');
      if (marker in window || customElements.get('order-badge')) throw new Error('上一份工单的窗口状态未清理');
      Object.defineProperty(window, marker, { value: location.pathname });
      const form = document.querySelector('form');
      if (form && !Object.is(form.getAttribute, form.querySelector('input'))) throw new Error('表单未暴露同名控件');
      if (guardCard) {
        const card = document.querySelector('article[data-order="A17"] [tabindex]')!;
        Object.defineProperty(card, 'getAttribute', {
          get() { log('读取卡片访问器'); throw new Error('不可调用组件查询接口'); },
        });
      }
      if (document.querySelector('order-badge')) {
        class Badge extends HTMLElement {}
        Object.defineProperty(Badge.prototype, 'getAttribute', {
          get() { log('读取组件访问器'); throw new Error('禁止读取组件访问器'); },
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
              log('input ' + id + ' ' + event.isTrusted + ' ' + row.dataset.note);
            } else log(type + ' edit ' + id + ' ' + event.isTrusted);
            return;
          }
          // 同一行首个控件负责打开工单，是否显式声明 tabindex 不影响委托行为。
          const action = event.target.closest('article > :first-child') ? 'open' : event.target.matches('button') ? 'save' : 'other';
          log(type + ' ' + action + ' ' + id + ' ' + event.isTrusted);
          if (type !== 'click' || !row) return;
          if (action === 'open') status.value = '工单 ' + id + ' 详情：' + row.dataset.detail;
          if (action === 'save') status.value = '已保存 ' + id + ' 的意见：' + row.dataset.note;
        });
      }
    }, variant === '卡片自身访问器');
    async function check(action?: Action) {
      expect(page.url()).toBe(url);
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
        // 可以先清空或一次写入多个字，后续前缀须严格增长，不能回退或重复输入。
        for (const [index, edit] of edits.entries()) {
          expect('现场复核'.startsWith(edit.slice(field.length)), edit).toBe(true);
          if (index > 0) expect(edit.length, edit).toBeGreaterThan(edits[index - 1].length);
        }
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

  async function replay(steps: Step[], id: string, check: Awaited<ReturnType<typeof mount>>, action: Action, beforeRun?: () => Promise<void>) {
    const script = await load(steps);
    const read = () => call<{ text: string; truncated: boolean }>('page.read_text', { targetId: id });
    await check();
    const before = await read();
    expect(before.text).toContain(initial);
    expect(before.text).not.toContain(receipts[action]);
    await check();
    await beforeRun?.();
    const result = await call('actions.execute_steps', { script, includeProgress: true });
    expect.soft(result, JSON.stringify(result)).toMatchObject({ ok: true, progress: Object.fromEntries(steps.map(s => [s.id, 'pass'])) });
    // 回执和实际动作必须在读正文前已完成，读取也不能补做或重复触发。
    await check(action);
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
        // 已知歧义时移入任一候选就可能触发业务，现有的零事件核对也要捕获这一步。
        if (!hover) {
          element.addEventListener('pointerenter', () => console.info(location.href + ' order:pointerenter card A17'));
          button.addEventListener('pointerenter', () => console.info(location.href + ' order:pointerenter button A170'));
        }
        document.querySelector('article[data-order="A170"]')!.append(button);
      };
      if (hover) element.addEventListener('pointerenter', addButton, { once: true });
      else addButton();
    }, when === '悬停时');
    expect(await button.count()).toBe(when === '悬停时' ? 0 : 1);
    await check();
    const result = await call<{ error?: string }>('actions.execute_steps', { script });
    await check();
    expect(await button.isVisible()).toBe(true);
    expect(await button.isEnabled()).toBe(true);
    expect(await card.boundingBox()).toEqual(box);
    expect((await button.boundingBox())!.y).toBeGreaterThan(box!.y + box!.height);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: false, failedStepId: 'open' });
    const detail = stepFailureDetail(result.error, 'open') ?? '';
    expect(isCardRefusal(detail, 'ambiguity'), detail).toBe(true);
  }, 30_000);

  async function recordOpen(recorded: Awaited<ReturnType<typeof mount>>, open = () => user('open')) {
    const id = await target();
    await call('record.start');
    let stopped: { events: Pick<Step, 'type' | 'target' | 'locator'>[] };
    try { await open(); }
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

  async function replayRecordedOpen(steps: Step[], id: string, check: Awaited<ReturnType<typeof mount>>, changed: boolean, beforeRun?: () => Promise<void>) {
    expect(await target()).toBe(id);
    if (!changed) return replay(steps, id, check, 'open', beforeRun);
    const script = await load(steps);
    await check();
    await beforeRun?.();
    const result = await call<{ error?: string }>('actions.execute_steps', { script, includeProgress: true });
    await check();
    expect(result, JSON.stringify({ steps, result })).toMatchObject({
      ok: false, failedStepId: steps[0].id, progress: { [steps[0].id]: 'fail' },
    });
    const detail = stepFailureDetail(result.error, steps[0].id) ?? '';
    expect(isCardRefusal(detail), detail).toBe(true);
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
  type CardKey = 'id' | 'data-testid' | '无标识';
  async function commandButton(tag: string, caption: string, archive: boolean, key?: CardKey) {
    const checkPage = await mount(titleOnly);
    const start = commands.length;
    async function check(action?: Action) {
      await checkPage(action);
      // 调用与 DOM 事件分开核对，同值覆盖不会抹掉额外调用。
      expect(commands.slice(start)).toEqual(action === 'open' ? ['open A17 click'] : []);
    }
    const row = session.page.locator('article').last();
    await row.evaluate((element, { tag, caption, archive, key }) => {
      const button = document.createElement(tag);
      button.style.cssText = 'flex:none;width:270px;height:140px;box-sizing:border-box;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/16px sans-serif';
      button.textContent = caption;
      // 委托只显示取回的详情，必须由卡片自身的业务处理器完成打开。
      element.setAttribute('data-detail', '尚未打开');
      const runCommand = (event?: Event) => {
        const clicked = event?.isTrusted && event.type === 'click' && event.currentTarget === button && event.target === button;
        console.info(location.href + ' command:' + (archive ? 'archive ' : 'open ') + element.getAttribute('data-order') + (clicked ? ' click' : ' direct'));
        element.setAttribute('data-detail', archive ? '更换镜头（已归档）' : '更换镜头');
        if (archive) console.info(location.href + ' order:归档 A17');
      };
      if (key) {
        if (key !== '无标识') button.setAttribute(key, 'open-order');
        button.onclick = runCommand;
      } else {
        if (tag === 'div') button.setAttribute('role', 'button');
        button.addEventListener('click', runCommand);
      }
      element.firstElementChild!.replaceWith(button);
    }, { tag, caption, archive, key });
    const button = row.locator(':scope > :first-child');
    expect(await button.innerText()).toBe(caption);
    expect(await button.evaluate(el => ({
      tag: el.localName, role: el.getAttribute('role'),
      hints: el.getAttributeNames().filter(key => /^(aria-|title$|tabindex$)/.test(key)),
      fits: el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth,
    }))).toEqual({ tag, role: tag === 'div' && !key ? 'button' : null, hints: [], fits: true });
    if (key) {
      expect(await button.evaluate(el => typeof (el as HTMLElement).onclick)).toBe('function');
      for (const attr of ['id', 'data-testid']) {
        expect(await button.getAttribute(attr)).toBe(attr === key ? 'open-order' : null);
      }
    }
    const box = await button.boundingBox();
    expect(box).not.toBeNull();
    return { check, box, button };
  }

  type CardLayout = { kind: '原文' | 'br' | 'uppercase'; tabindex: '0' | null; child: boolean };
  const captions = {
    原文: { original: '打开工单', changed: '打开工单并归档' },
    br: { original: '打开工单\nA17', changed: '打开工单 A17' },
    uppercase: { original: '打开工单 A17', changed: '打开工单 a17' },
  };
  async function hoverCard(layout: CardLayout, changeCommand: boolean) {
    const { page } = session;
    await page.mouse.move(620, 320);
    const { check, box, button } = await commandButton('div', '打开工单', false, '无标识');
    if (!box) throw new Error('工单卡片不可见');
    const left = { x: box.x + 32, y: box.y + 16 };
    const { original, changed } = captions[layout.kind];
    await button.evaluate((element, { kind, tabindex, child, change, changed }) => {
      const card = element as HTMLElement;
      card.style.position = 'relative';
      if (tabindex) card.tabIndex = 0;
      if (kind === 'br') card.replaceChildren('打开工单', document.createElement('br'), 'A17');
      if (kind === 'uppercase') {
        card.textContent = '打开工单 a17';
        card.style.textTransform = 'uppercase';
      }
      function changeAction() {
        // 换行变成空格，或只去掉大写变换。指令发生变化，不能从相似的源文本推断等价。
        if (kind === 'uppercase') card.style.textTransform = 'none';
        else card.textContent = changed;
        card.onclick = () => {
          console.info(location.href + ' command:archive A17');
          card.parentElement!.setAttribute('data-detail', '更换镜头（已归档）');
        };
      }
      if (!child) {
        if (change) changeAction();
        return;
      }
      card.addEventListener('pointerenter', event => {
        if (!event.isTrusted) return;
        // 两种布局都新增独立子操作。只有对照组同时改变卡片自己的文字与效果。
        if (change) changeAction();
        const remove = document.createElement('button');
        remove.textContent = '删除';
        remove.style.cssText = 'position:absolute;right:8px;top:46px;width:72px;height:48px';
        remove.onclick = e => {
          e.stopPropagation();
          console.info(location.href + ' command:delete A17');
          document.querySelector('output')!.value = '已删除 A17';
          card.parentElement!.remove();
        };
        card.append(remove);
      }, { once: true });
    }, { ...layout, change: changeCommand, changed });
    const remove = button.getByRole('button', { name: '删除', exact: true });
    async function ready() {
      expect(await button.locator('button').count()).toBe(0);
      expect(await button.getAttribute('tabindex')).toBe(layout.tabindex);
      const replaced = changeCommand && !layout.child;
      expect(await button.innerText()).toBe(replaced ? changed : original);
      if (layout.kind === 'br') expect(await button.locator('br').count()).toBe(replaced ? 0 : 1);
      if (layout.kind === 'uppercase') expect(await button.textContent()).toBe('打开工单 a17');
      expect(await button.boundingBox()).toEqual(box);
    }
    async function hovered() {
      if (!layout.child) return ready();
      expect(await remove.isVisible()).toBe(true);
      expect(await remove.isEnabled()).toBe(true);
      expect(await button.boundingBox()).toEqual(box);
      expect(await button.evaluate((card, point) => {
        const child = card.querySelector('button')!;
        const rect = child.getBoundingClientRect();
        const row = card.getBoundingClientRect();
        return {
          caption: (card as HTMLElement).innerText.replace(/\s*删除\s*$/, ''),
          left: document.elementFromPoint(point.x, point.y) === card,
          right: rect.left > row.x + row.width / 2 && rect.right <= row.right &&
            document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === child,
        };
      }, left)).toEqual({ caption: changeCommand ? changed : original, left: true, right: true });
    }
    await ready();
    return { check, ready, hovered, left, box };
  }

  async function recordCard(recorded: Awaited<ReturnType<typeof hoverCard>>) {
    const { page } = session;
    const script = await recordOpen(recorded.check, async () => {
      await recorded.ready();
      await page.mouse.move(recorded.left.x, recorded.left.y);
      await recorded.hovered();
      await page.mouse.click(recorded.left.x, recorded.left.y);
    });
    await recorded.hovered();
    return script;
  }

  const tabStops = [null, '0'] as const;
  it.each(tabStops.flatMap(tabindex => [false, true].map(change => ({ tabindex, change }))))(
    '无角色卡片悬停出现独立删除按钮，tabindex=$tabindex，原稿只允许打开，卡片指令变化=$change', async ({ tabindex, change }) => {
      const layout = { kind: '原文', tabindex, child: true } as const;
      const recorded = await hoverCard(layout, false);
      const { steps, id } = await recordCard(recorded);
      const fresh = await hoverCard(layout, change);
      expect(fresh.box).toEqual(recorded.box);
      await replayRecordedOpen(steps, id, fresh.check, change, fresh.ready);
      await fresh.hovered();
    }, 30_000,
  );

  // 交叉布置键盘焦点与独立子操作，两种可见文字均检查初选和移入后的语义。
  const renderedCards: CardLayout[] = [
    { kind: 'br', tabindex: null, child: false },
    { kind: 'br', tabindex: '0', child: true },
    { kind: 'uppercase', tabindex: '0', child: false },
    { kind: 'uppercase', tabindex: null, child: true },
  ];
  async function observedCard(layout: CardLayout) {
    const id = await target();
    const nodes = await call<(Control & { tag: string })[]>('page.snapshot', { targetId: id });
    const matches = nodes.filter(node => node.visible && node.enabled && node.tag === 'div' && node.text === captions[layout.kind].original);
    expect(matches, JSON.stringify(nodes)).toHaveLength(1);
    // 标签和精确正文均来自公开观察，包含所有工单的 div 范围内只能打开 A17。
    const { tag: css, text } = matches[0];
    const steps: Step[] = [{ id: 'open', type: 'click', source: 'agent', target: id, locator: { css, text, textExact: true } }];
    return { steps, id };
  }
  it.each(renderedCards.flatMap(layout => ['agent', 'recorded'].map(source => ({ ...layout, source }))))(
    '无角色卡片可见正文 $kind，tabindex=$tabindex，悬停子按钮=$child，$source 精确打开并拒绝改动', async sample => {
      const initialCard = await hoverCard(sample, false);
      const { steps, id } = sample.source === 'recorded' ? await recordCard(initialCard) : await observedCard(sample);
      if (sample.source === 'agent') {
        await initialCard.check();
        await initialCard.ready();
      }
      for (const change of [false, true]) {
        const fresh = await hoverCard(sample, change);
        expect(fresh.box).toEqual(initialCard.box);
        await replayRecordedOpen(steps, id, fresh.check, change, fresh.ready);
        await fresh.hovered();
      }
    }, 30_000,
  );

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

  const common = '打开工单' + '设备维修复核记录'.repeat(5);
  const cardCommands = [
    { kind: '前缀', original: '打开工单', changed: '打开工单并归档' },
    { kind: '第 40 字后才有差异', original: common + '并查看详情', changed: common + '并归档' },
  ];
  const cardKeys: CardKey[] = ['无标识', 'id', 'data-testid'];
  it.each(cardKeys.flatMap(key => cardCommands.flatMap(command =>
    [false, true].map(archive => ({ key, ...command, archive })),
  )))('无角色 div.onclick 的录制原稿核对完整可见指令，$key，$kind，改为归档=$archive', async sample => {
    const { key, original, changed, archive } = sample;
    const before = await commandButton('div', original, false, key);
    const { steps, id } = await recordOpen(before.check);
    const fresh = await commandButton('div', archive ? changed : original, archive, key);
    expect(fresh.box).toEqual(before.box);
    await replayRecordedOpen(steps, id, fresh.check, archive);
  }, 30_000);

  it('无角色 div.onclick 旧录制稿仅给失效 CSS 和唯一测试标识时仍能打开一次', async () => {
    const fresh = await commandButton('div', '打开工单', false, 'data-testid');
    const id = await target();
    const locator = { css: '#retired-command', testId: 'open-order' };
    expect(await session.page.locator(locator.css).count()).toBe(0);
    await replay([{ id: 'old-open', type: 'click', source: 'recorded', target: id, locator }], id, fresh.check, 'open');
  }, 30_000);
});

function isCardRefusal(detail: string, expected: 'any' | 'ambiguity' = 'any') {
  const [headline, ...rest] = detail.trim().split(/\r?\n/);
  // 点击错误把同一原因写在首行两次，随后只附一份栈。仅将这个包装转成通用步骤前缀做严格去重。
  const prefix = 'CLICK: 无法确定点击对象，';
  const cause = headline.startsWith(prefix)
    ? stepFailureDetail('step click failed: ' + headline.slice(prefix.length), 'click')!
    : headline;
  if (cause.includes('；原因：') || rest.some(line =>
    line.includes('；原因：') || (line.trim() && !/^\s+at \S.*:\d+:\d+\)?$/.test(line)))) return false;
  const reason = cause
    .replace(/^(?:jsHandle\.evaluate|locator\.evaluateAll): Error:\s*/, '').replace(/^CLICK:\s*/, '');
  // 错误码决定类别，附带的解释可能包含否定句，不能据其改判为歧义。
  const code = reason.match(/^(LOCATOR_[A-Z_]+)(?=:|$)/)?.[1];
  if (expected === 'ambiguity') return code === 'LOCATOR_AMBIGUOUS';
  if (code) return ['LOCATOR_AMBIGUOUS', 'LOCATOR_NOT_FOUND', 'LOCATOR_MISMATCH', 'LOCATOR_CONFLICT', 'LOCATOR_CHANGED'].includes(code);
  return /^未找到(?:匹配对象|元素|符合定位信息的可见控件|在指定范围内同时符合条件的可见点击对象)$/.test(reason) ||
    /^(?:定位对象|定位所指的操作对象或含义|操作命令|可见文字)已(?:变化|改变)(?:，已取消点击)?$/.test(reason);
}

it('卡片拒绝判据识别真实定位包装，保留歧义、混合故障和断连的区别', () => {
  const stack = '\n    at eval (eval at evaluate (:311:30), <anonymous>:1:47)\n    at UtilityScript.evaluate (<anonymous>:313:16)';
  const duplicate = 'locator.evaluateAll: Error: LOCATOR_AMBIGUOUS: 定位信息匹配多个可见控件';
  const moved = 'locator.evaluateAll: Error: LOCATOR_AMBIGUOUS: 定位结果已变化，定位信息匹配多个可见控件';
  for (const detail of [duplicate, moved]) expect(isCardRefusal(detail + stack, 'ambiguity')).toBe(true);
  const missing = 'locator.evaluateAll: Error: CLICK: 未找到符合定位信息的可见控件';
  const click = 'CLICK: 无法确定点击对象，' + missing + '；原因：';
  expect(isCardRefusal(click + missing + stack)).toBe(true);
  expect(isCardRefusal(click + missing + stack, 'ambiguity')).toBe(false);
  const notFound = 'LOCATOR_NOT_FOUND: 定位无歧义，但未找到控件';
  expect(isCardRefusal(notFound)).toBe(true);
  expect(isCardRefusal(notFound, 'ambiguity')).toBe(false);
  expect(isCardRefusal('jsHandle.evaluate: Error: CLICK: 定位所指的操作对象或含义已变化' + stack)).toBe(true);
  expect(isCardRefusal('可见文字已变化，已取消点击')).toBe(true);
  for (const detail of [
    click + duplicate, click + '连接断开', duplicate + '\n；原因：连接断开', moved + stack + '\n连接断开',
    moved + stack + '\n连接中断', '同名按钮被遮挡', 'LOCATOR_TIMEOUT: LOCATOR_AMBIGUOUS',
  ]) {
    expect(isCardRefusal(detail), detail).toBe(false);
    expect(isCardRefusal(detail, 'ambiguity'), detail).toBe(false);
  }
});
