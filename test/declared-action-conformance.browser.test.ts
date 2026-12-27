import { fileURLToPath } from 'node:url';
import type { ConsoleMessage } from 'playwright';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type { Locator, Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const layouts = ['普通页', '同源子页', '开放 Shadow DOM'] as const;
type Layout = typeof layouts[number];
type Control = { tag: string; role?: string; name?: string; text?: string; visible: boolean; enabled: boolean };

// 由工单使用者能取得的结果列出任务，独立于页面结构和快照返回的节点。
const tasks = [
  { action: '打开', id: 'A17', receipt: '工单 A17 详情：更换镜头' },
  { action: '打开', id: 'A170', receipt: '工单 A170 详情：校准称重台' },
  { action: '提交', id: 'A17', note: '现场复核', receipt: '已保存 A17 的意见：现场复核' },
  { action: '提交', id: 'A170', note: '安排校验', receipt: '已保存 A170 的意见：安排校验' },
] as const;
type Task = typeof tasks[number];
const cases = layouts.flatMap(layout => tasks.map(task => ({ layout, ...task })));
const collisions = layouts.flatMap(layout => [
  { layout, task: tasks[0], selector: 'article [tabindex]', failed: 'open' },
  { layout, task: tasks[2], selector: '[contenteditable]', failed: 'edit' },
  { layout, task: tasks[2], selector: 'button', failed: 'save' },
]);

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1' && !!executablePath)('工单详情和意见的公开 MCP 验收', () => {
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call } = session;
  // 保存在渲染器外，避免刷新或覆盖回执掩盖重复派发。
  const events: string[] = [];
  beforeEach(async () => {
    const { page } = session;
    page.setDefaultTimeout(5000);
    const log = (message: ConsoleMessage) => {
      if (message.text().startsWith('工单事件 ')) events.push(message.text().slice(5));
    };
    page.on('console', log);
    onTestFinished(() => { page.off('console', log); });
    // 主子文档都使用同一个有明确来源的本地夹具，不访问外网。
    const served = await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://repairs.test') return route.abort();
      const body = url.pathname === '/host' ? '<iframe width="580" height="290" src="/orders"></iframe>' : '<main></main>';
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>维修工单</title>' + body });
    });
    onTestFinished(() => served.dispose());
  });

  async function initial(layout: Layout) {
    const { page } = session;
    const start = events.length;
    await page.goto('https://repairs.test/' + (layout === '同源子页' ? 'host' : 'orders'));
    const host = (layout === '同源子页' ? page.frameLocator('iframe') : page).locator('main');
    await host.evaluate((element, shadow) => {
      const root = shadow ? element.attachShadow({ mode: 'open' }) : element;
      root.innerHTML = `<style>
        article {display:flex; gap:8px; margin:10px 0}
        div {padding:8px; border:1px solid gray; min-width:130px}
      </style>
      <p tabindex="0">工单只读说明</p>
      <article data-id="A170" data-detail="校准称重台">
        <div tabindex="3" aria-label="打开工单 A170">打开工单 A170</div>
        <div contenteditable="plaintext-only" aria-label="处理意见 A170"></div>
        <button>提交意见 A170</button>
      </article>
      <article data-id="A17" data-detail="更换镜头">
        <div tabindex="0" aria-label="打开工单 A17">打开工单 A17</div>
        <div contenteditable="plaintext-only" aria-label="处理意见 A17"></div>
        <button>提交意见 A17</button>
      </article>
      <output>尚无工单操作</output>`;
      const status = root.querySelector('output')!;
      for (const type of ['pointerdown', 'click', 'input']) {
        root.addEventListener(type, event => {
          if (!(event.target instanceof HTMLElement)) return;
          const row = event.target.closest('article');
          if (!row) return;
          const { id, detail } = row.dataset;
          if (event.target.isContentEditable) {
            if (type === 'input') {
              row.dataset.note = event.target.innerText;
              console.info('工单事件 input ' + id + ' ' + row.dataset.note + ' ' + event.isTrusted);
            } else console.info('工单事件 ' + type + ' edit ' + id + ' ' + event.isTrusted);
            return;
          }
          const save = event.target.matches('button');
          if (!save && !event.target.matches('div[tabindex]')) return;
          console.info('工单事件 ' + type + (save ? ' save ' : ' open ') + id + ' ' + event.isTrusted);
          if (type === 'click') status.value = save
            ? '已保存 ' + id + ' 的意见：' + row.dataset.note
            : '工单 ' + id + ' 详情：' + detail;
        });
      }
    }, layout === '开放 Shadow DOM');
    const fields = host.locator('[contenteditable]');
    const output = host.locator('output');
    expect(await output.innerText()).toBe('尚无工单操作');
    expect(await fields.allTextContents()).toEqual(['', '']);
    expect(events.slice(start)).toEqual([]);
    return { host, fields, output, start };
  }

  async function check(view: Awaited<ReturnType<typeof initial>>, task?: Task, stage: 'done' | 'edited' = 'done') {
    expect(await view.output.innerText()).toBe(stage === 'edited' ? '尚无工单操作' : task?.receipt ?? '尚无工单操作');
    const trail = events.slice(view.start);
    const expected: string[] = [];
    const values = ['', ''];
    if (task) {
      const action = task.action === '打开' ? 'open' : 'save';
      if (task.action === '提交') {
        values[task.id === 'A170' ? 0 : 1] = task.note;
        // 可点击目标框聚焦，也可直接填写。点错框再改回、只按下未完成点击都要被发现。
        const press = 'pointerdown edit ' + task.id + ' true';
        if (trail[0] === press) expected.push(press, 'click edit ' + task.id + ' true');
        const edits = trail.filter(entry => entry.startsWith('input '));
        const field = 'input ' + task.id + ' ';
        for (const edit of edits) {
          expect(edit.startsWith(field) && edit.endsWith(' true'), edit).toBe(true);
          // 允许清空或输入目标意见的前缀，不能先写入其它意见再修正。
          expect(task.note.startsWith(edit.slice(field.length, -' true'.length)), edit).toBe(true);
        }
        // 夹具从空稿输入给定文本，允许分次到达，但完整意见只能写入一次。
        const completed = field + task.note + ' true';
        expect(edits.at(-1)).toBe(completed);
        expect(edits.filter(edit => edit === completed)).toHaveLength(1);
        expected.push(...edits);
      }
      if (stage === 'done') {
        expected.push('pointerdown ' + action + ' ' + task.id + ' true', 'click ' + action + ' ' + task.id + ' true');
      }
    }
    expect(await view.fields.allTextContents()).toEqual(values);
    expect(trail, '真实对象、顺序与副作用次数').toEqual(expected);
  }

  async function author(task: Task) {
    // 同源子页可能有独立的业务界面标识。宿主与子页标题相同，按正文和已有提交入口确认归属。
    const targets = await call<{ id: string }[]>('app.list_targets');
    const candidates = [];
    for (const { id: targetId } of targets) {
      const { text } = await call<{ text: string }>('page.read_text', { targetId });
      const nodes = await call<Control[]>('page.snapshot', { targetId });
      const names = nodes.filter(n => n.visible && n.enabled && n.role === 'button').map(n => n.name);
      if (text.includes('工单只读说明') && names.includes('提交意见 A17') && names.includes('提交意见 A170')) {
        candidates.push({ target: targetId, nodes });
      }
    }
    expect(candidates, '须唯一确认维修工单所在页面 ' + JSON.stringify(targets)).toHaveLength(1);
    const { target, nodes } = candidates[0];
    // 可聚焦的只读段落可以不出现在交互快照里，出现时也没有任何业务操作。
    for (const note of nodes.filter(n => n.name === '工单只读说明' || n.text === '工单只读说明')) {
      expect(note.role ?? '').not.toMatch(/^(?:button|link|checkbox|radio|switch|textbox|searchbox|combobox|listbox|option|menuitem(?:checkbox|radio)?|slider|spinbutton|tab|treeitem)$/i);
    }
    function observe(label: string, tag: string): Locator {
      const hits = nodes.filter(n => n.visible && n.enabled && n.tag === tag && (n.name === label || n.text === label));
      expect(hits, '快照须唯一发现 ' + label + '，实际 ' + JSON.stringify(nodes)).toHaveLength(1);
      const { role, name, text } = hits[0];
      return { ...(role && { role }), ...(name === label ? { name } : { text }), textExact: true };
    }
    const steps: Step[] = task.action === '打开' ? [
      { id: 'open', type: 'click', target, source: 'agent', locator: observe('打开工单 ' + task.id, 'div') },
    ] : [
      { id: 'edit', type: 'fill', target, source: 'agent', locator: observe('处理意见 ' + task.id, 'div'), params: { value: task.note } },
      { id: 'save', type: 'click', target, source: 'agent', locator: observe('提交意见 ' + task.id, 'button') },
    ];
    const draft: Script = { schema: 'electron-auto-test/step/v2', app: { name: '维修工单' }, steps };
    const { json } = await call<{ json: string }>('script.export', { script: draft });
    const script = await call<Script>('script.import', { json });
    expect(script.steps).toEqual(steps);
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    return { targetId: target, script };
  }

  it.each(cases)('$layout 用户与整稿均能$action $id', async task => {
    const direct = await initial(task.layout);
    if (task.action === '打开') {
      await direct.host.getByText('打开工单 ' + task.id, { exact: true }).click();
    } else {
      await direct.host.getByLabel('处理意见 ' + task.id, { exact: true }).click();
      await session.page.keyboard.insertText(task.note);
      await direct.host.getByRole('button', { name: '提交意见 ' + task.id, exact: true }).click();
    }
    await check(direct, task);

    const view = await initial(task.layout);
    const { targetId, script } = await author(task);
    const read = () => call<{ text: string; truncated: boolean }>('page.read_text', { targetId });
    const before = await read();
    expect(before.text).toContain('尚无工单操作');
    expect(before.text).not.toContain(task.receipt);
    await check(view);
    const result = await call('actions.execute_steps', { script, includeProgress: true });
    expect.soft(result).toMatchObject({ ok: true, progress: Object.fromEntries(script.steps.map(s => [s.id, 'pass'])) });
    await check(view, task);
    const after = await read();
    expect(after.truncated).toBe(false);
    expect(after.text).toContain(task.receipt);
    expect(after.text).not.toContain('尚无工单操作');
    await check(view, task);
  }, 30_000);

  it.each(collisions)('$layout 同名冲突时停在 $failed，拒绝误投', async ({ layout, task, selector, failed }) => {
    const view = await initial(layout);
    const { script } = await author(task);
    await check(view);
    await view.host.locator(selector).evaluateAll(([other, selected], step) => {
      if (step === 'save') {
        // 前一步编辑已生效，此后才出现歧义。不得点击任何一个提交按钮。
        selected.closest('article')!.addEventListener('input', () => { other.textContent = selected.textContent; }, { once: true });
        return;
      }
      other.setAttribute('aria-label', selected.getAttribute('aria-label')!);
      other.textContent = selected.textContent;
    }, failed);
    const result = await call('actions.execute_steps', { script });
    if (failed === 'save') {
      expect(await view.host.getByRole('button', { name: '提交意见 A17', exact: true }).count()).toBe(2);
      await check(view, task, 'edited');
    } else await check(view);
    expect(result).toMatchObject({
      ok: false, failedStepId: failed,
      error: expect.stringMatching(failed === 'edit'
        ? /无法确定唯一编辑目标|\bLOCATOR_AMBIGUOUS\b|不(?:再)?唯一|定位歧义|匹配多个(?:可见)?(?:编辑目标|编辑框|控件|元素)|ambiguous (?:locator|target)|not unique/i
        : /\bLOCATOR_AMBIGUOUS\b|不(?:再)?唯一|定位歧义|匹配多个(?:可见)?(?:控件|元素)|ambiguous (?:locator|target)|not unique/i),
    });
  }, 30_000);
});
