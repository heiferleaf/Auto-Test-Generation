import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type { ConsoleMessage } from 'playwright';
import type { Locator, Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const layouts = ['list', 'cards'] as const;
type Layout = typeof layouts[number];
type Control = { role: string; name: string; testId?: string; visible: boolean; enabled: boolean };
type Action = Pick<Step, 'type' | 'target' | 'locator'>;
const file = '检验记录-12.docx';
const names = ['打开 ' + file, '分享 ' + file, '链接分享', '仅查看'];
const preview = '预览 检验记录-12.docx · 12 号样本呈紫色';
const panel = '文件分享 检验记录-12.docx · 12 号样本呈紫色 · ';
const statuses = ['尚未打开资料', preview, panel + '未选择方式', panel + '链接分享 · 未选择权限', panel + '链接分享 · 仅查看'];

// 两种布局都保留会话和相邻文件的分享入口。卡片组件复用相同的测试标识。
// 权限只改变本地面板草稿，不创建链接，不发送请求。
function workspace(layout: Layout) {
  return `<!doctype html><meta charset="utf-8"><title>本次检验资料</title>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
    <style>
      body {font:14px sans-serif} button,[role=button] {display:inline-block; padding:6px; margin:3px; cursor:pointer}
      article {display:inline-grid; margin:4px; border:1px solid silver}
      output {display:block; margin:8px 0}
    </style>
    <header>检验组对话</header><main></main><aside></aside>
    <section role="dialog" aria-label="分享权限" hidden></section>
    <output>尚未打开资料</output>
    <script>
      const cards = ${layout === 'cards'}
      const files = [
        ['archive', '检验记录-12.docx.bak', '12 号样本旧记录'],
        ['sample12', '检验记录-12.docx', '12 号样本呈紫色'],
        ['sample120', '检验记录-120.docx', '120 号样本无色']
      ]
      const status = document.querySelector('output')
      const detail = document.querySelector('aside')
      const panel = document.querySelector('section')
      function control(parent, kind, item, name, caption, run) {
        const button = document.createElement(cards ? 'div' : 'button')
        if (cards) {
          button.setAttribute('role', 'button')
          button.tabIndex = 0
          button.dataset.testid = kind
        }
        button.setAttribute('aria-label', name)
        const label = document.createElement('span')
        label.textContent = caption
        button.append(label)
        function log(phase, event) {
          console.info('journal:' + JSON.stringify([phase, kind, item[0], name, event.isTrusted, status.value]))
        }
        button.onpointerdown = event => log('down', event)
        button.onclick = event => { run(); log('action', event) }
        parent.append(button)
      }
      function share(parent, item, prefix = '分享 ') {
        const [id, title, body] = item
        control(parent, 'share', item, prefix + title, '分享', () => {
          panel.hidden = false
          panel.replaceChildren()
          const summary = (id === 'thread' ? '会话分享 ' : '文件分享 ') + title + ' · ' + body + ' · '
          const heading = document.createElement('strong')
          heading.textContent = title
          const options = document.createElement('div')
          panel.append(heading, status)
          status.value = summary + '未选择方式'
          for (const method of ['邀请协作者', '链接分享']) {
            control(panel, 'method', item, method, method, () => {
              options.replaceChildren()
              status.value = summary + method + ' · 未选择权限'
              for (const mode of ['可编辑', '仅查看']) {
                control(options, 'mode', item, mode, mode, () => {
                  status.value = summary + method + ' · ' + mode
                })
              }
            })
          }
          panel.append(options)
        })
      }
      share(document.querySelector('header'), ['thread', '整个会话', '检验组全部消息'])
      for (const item of files) {
        const row = document.createElement(cards ? 'article' : 'div')
        document.querySelector('main').append(row)
        control(row, 'open', item, '打开 ' + item[1], item[1], () => {
          panel.hidden = true
          detail.replaceChildren()
          detail.append(status)
          status.value = '预览 ' + item[1] + ' · ' + item[2]
          share(detail, item)
        })
        share(row, item, '快速分享 ')
      }
    </script>`;
}

describe.runIf(!!executablePath)('离屏 Electron 同一文件的直接操作、原稿回放与 MCP 独立编稿', () => {
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call } = session;
  // 日志在页面外保留。重载不能擦掉误操作，按下、业务响应和可见内容分别核对。
  const journal: unknown[] = [];
  const effects = ['open', 'share', 'method', 'mode'].flatMap((kind, i) => [
    ['down', kind, 'sample12', names[i], true, statuses[i]],
    ['action', kind, 'sample12', names[i], true, statuses[i + 1]],
  ]);

  beforeEach(async () => {
    const { page } = session;
    page.setDefaultTimeout(5000);
    const log = (message: ConsoleMessage) => {
      if (message.text().startsWith('journal:')) journal.push(JSON.parse(message.text().slice(8)));
    };
    page.on('console', log);
    onTestFinished(() => { page.off('console', log); });
    const served = await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const layout = layouts.find(value => '/' + value === url.pathname);
      return url.origin === 'https://papers.test' && layout
        ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: workspace(layout) })
        : route.abort();
    });
    onTestFinished(() => served.dispose());
  });

  async function initial(layout: Layout) {
    const { page } = session;
    const start = journal.length;
    await page.goto('https://papers.test/' + layout);
    expect(await page.locator('output').innerText()).toBe(statuses[0]);
    expect(await page.getByRole('dialog').count()).toBe(0);
    expect(await page.getByRole('button', { name: names[1], exact: true }).count()).toBe(0);
    expect(journal.slice(start)).toEqual([]);
    return start;
  }

  async function check(start: number, stage: number) {
    const { page } = session;
    expect.soft(await page.locator('output').innerText(), '正文与授权回执').toBe(statuses[stage]);
    const dialog = page.getByRole('dialog');
    expect.soft(await dialog.count()).toBe(stage >= 2 ? 1 : 0);
    expect.soft(await dialog.locator('strong').allInnerTexts(), '实际面板对象').toEqual(stage >= 2 ? [file] : []);
    expect.soft(await dialog.locator('output').allInnerTexts()).toEqual(stage >= 2 ? [statuses[stage]] : []);
    expect.soft(journal.slice(start), '实际操作顺序、对象、次数及权限').toEqual(effects.slice(0, 2 * stage));
  }

  async function userClicks(start: number) {
    for (const [index, name] of names.entries()) {
      await session.page.getByRole('button', { name, exact: true }).click();
      await check(start, index + 1);
    }
  }

  async function target() {
    const targets = await call<{ type: string; title: string; id: string }[]>('app.list_targets');
    expect(targets).toMatchObject([{ type: 'page', title: '本次检验资料', id: expect.stringMatching(/\S/) }]);
    return targets[0].id;
  }

  async function runOnce(layout: Layout, steps: Step[]) {
    const start = await initial(layout);
    const draft: Script = { schema: 'electron-auto-test/step/v2', app: { name: '本次检验资料' }, steps };
    const { json } = await call<{ json: string }>('script.export', { script: draft });
    const script = await call<Script>('script.import', { json });
    expect(script.steps).toEqual(steps);
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    expect(journal.slice(start)).toEqual([]);
    let result;
    try { result = await call('actions.execute_steps', { script, includeProgress: true }); }
    finally { await check(start, names.length); }
    expect(result, JSON.stringify(steps.map(s => s.locator))).toMatchObject({
      ok: true, progress: Object.fromEntries(steps.map(step => [step.id, 'pass'])),
    });
  }

  it.each(layouts)('%s 未开录时，用户能打开目标正文、选中链接分享和仅查看', async layout => {
    await userClicks(await initial(layout));
  });

  it('从同一文件行内快速分享也能得到相同正文和权限，实际入口仍可区分', async () => {
    const start = await initial('cards');
    const quick = '快速分享 ' + file;
    for (const name of [names[0], quick, names[2], names[3]]) {
      await session.page.getByRole('button', { name, exact: true }).click();
    }
    expect(await session.page.getByRole('dialog').locator('output').innerText()).toBe(statuses[4]);
    const trace = journal.slice(start);
    expect(trace).not.toEqual(effects);
    expect(trace).toEqual(effects.map(entry => entry.map(value => value === names[1] ? quick : value)));
  });

  it.each(layouts)('%s 录制真实鼠标操作，原稿无修改导入后完整执行一次', async layout => {
    const start = await initial(layout);
    const main = await target();
    await call('record.start');
    let stopped: { events: Action[] };
    try { await userClicks(start); }
    finally { stopped = await call('record.stop'); }
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    await check(start, names.length);
    for (const actions of [stopped.events, steps]) {
      expect(actions.map(a => [a.type, a.target ?? main])).toEqual(names.map(() => ['click', main]));
    }
    // 从初态依照用户路径逐层展开，在各步点击前核对原始事件和稿件，排除后续新增的同名入口。
    const inspection = await initial(layout);
    const { page } = session;
    for (const [i, expectedName] of names.entries()) {
      for (const { locator } of [stopped.events[i], steps[i]]) {
        expect(locator).toBeDefined();
        const { role, name, testId, css, xpath, text, textExact } = locator!;
        if (role) expect(role).toBe('button');
        let controls = page.getByRole('button', { name, exact: textExact });
        if (testId) controls = controls.and(page.getByTestId(testId));
        if (css) controls = controls.and(page.locator(css));
        if (xpath) controls = controls.and(page.locator('xpath=' + xpath));
        if (text) controls = controls.filter({ hasText: text });
        const labels = await controls.evaluateAll((nodes, exactText) => nodes
          .filter(node => !exactText || node.textContent === exactText)
          .map(node => node.getAttribute('aria-label')), textExact && text);
        expect.soft(labels, JSON.stringify(locator)).toEqual([expectedName]);
      }
      if (i < names.length - 1) {
        await page.getByRole('button', { name: expectedName, exact: true }).click();
        await check(inspection, i + 1);
      }
    }
    expect(steps.map(step => step.source)).toEqual(names.map(() => 'recorded'));
    expect(new Set(steps.map(step => step.id)).size).toBe(names.length);
    await runOnce(layout, steps);
  }, 45_000);

  async function observe(targetId: string, stage: number) {
    const reading = await call<{ text: string; truncated: boolean }>('page.read_text', { targetId });
    expect(reading.truncated).toBe(false);
    expect(reading.text).toContain(statuses[stage]);
    if (stage) expect(reading.text).not.toContain(statuses[stage - 1]);
  }

  async function discover(targetId: string, name: string): Promise<Locator> {
    const nodes = await call<Control[]>('page.snapshot', { targetId });
    const matches = nodes.filter(n => n.visible && n.enabled && n.role === 'button' && n.name === name);
    expect(matches, '从当前快照唯一发现 ' + name).toHaveLength(1);
    const [hit] = matches;
    return { role: hit.role, name: hit.name, textExact: true, ...(hit.testId && { testId: hit.testId }) };
  }

  // 已给定业务对象及动作名称，验证公开 MCP 的观察、编排及执行。无提示发现能力需单独评估。
  it.each(layouts)('%s 按已知任务经公开 MCP 逐层定位，独立编稿并从初态验证正文与权限', async layout => {
    const start = await initial(layout);
    const targetId = await target();
    const steps: Step[] = [];
    // 探查只展开预览、面板和链接选项。选择权限留给整稿执行，定位不读取录制稿或观察器。
    for (const [index, name] of names.entries()) {
      await observe(targetId, index);
      const locator = await discover(targetId, name);
      steps.push({
        id: ['preview', 'share', 'method', 'permission'][index], type: 'click', source: 'agent', target: targetId, locator,
        expect: { kind: 'textContains', value: statuses[index + 1] },
      });
      if (index < names.length - 1) {
        expect(await call('page.click', { targetId, locator })).toMatchObject({ ok: true });
        await check(start, index + 1);
      }
    }
    expect(journal.slice(start)).toEqual(effects.slice(0, -2));
    await runOnce(layout, steps);
    await observe(targetId, names.length);
  }, 45_000);

  it('多个卡片和会话共享同一分享标识，仅凭这个标识不能按下任何一项', async () => {
    const start = await initial('cards');
    const targetId = await target();
    const locator = await discover(targetId, names[0]);
    expect(await call('page.click', { targetId, locator })).toMatchObject({ ok: true });
    const share = await discover(targetId, names[1]);
    expect(share.testId).toBe('share');
    const shares = (await call<Control[]>('page.snapshot', { targetId }))
      .filter(n => n.visible && n.enabled && n.role === 'button' && n.testId === share.testId);
    expect(shares.map(n => n.name)).toEqual(expect.arrayContaining([names[1], '分享 整个会话', '快速分享 ' + file]));
    await expect(call('page.click', { targetId, locator: { testId: share.testId } }))
      .rejects.toThrow(/歧义|不唯一|多个|ambiguous|not unique|multiple/i);
    await check(start, 1);
    await observe(targetId, 1);
  }, 20_000);
});
