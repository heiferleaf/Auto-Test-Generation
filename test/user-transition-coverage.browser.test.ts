import { randomUUID } from 'node:crypto';
import { lstat, open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConsoleMessage } from 'playwright';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type { RunResultWithTrace } from '../src/types/run';
import type { Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

// 单人、两个展位、最多一份申请、同步处理。每行是用户能完成的一个状态转移。
// 同一状态的后续选择和结果与之前走过的路径无关。计数只供外部核验，不参与决策。
const initial = '暂无预约';
const graph = [
  [initial, 'A17', '预约', '展位 A17 待确认'],
  [initial, 'A170', '预约', '展位 A170 待确认'],
  ['展位 A17 待确认', 'A17', '取消', initial],
  ['展位 A170 待确认', 'A170', '取消', initial],
  ['展位 A17 待确认', 'A17', '确认', '展位 A17 已预约'],
  ['展位 A170 待确认', 'A170', '确认', '展位 A170 已预约'],
  ['展位 A17 已预约', 'A17', '撤销', initial],
  ['展位 A170 已预约', 'A170', '撤销', initial],
] as const;
type Edge = typeof graph[number];
type State = Edge[0];
const outgoing = (state: State) => graph.filter(([from]) => from === state);
const routes = (['A17', 'A170'] as const).flatMap(booth => {
  const edge = (name: Edge[2]) => graph.find(([, id, action]) => id === booth && action === name)!;
  return [
    { booth, task: '取消申请', path: [edge('预约'), edge('取消')] },
    { booth, task: '预约后撤销', path: [edge('预约'), edge('确认'), edge('撤销')] },
  ];
});

it('预约模型的四条初态路径连通且覆盖全部 5 个状态、8 个确定性转移', () => {
  const edges = routes.flatMap(route => route.path);
  expect(new Set(edges)).toEqual(new Set(graph));
  expect(new Set(edges.map(([from]) => from)).size).toBe(5);
  expect(new Set(edges.map(([from, id, action]) => [from, id, action].join('/'))).size).toBe(8);
  for (const { path } of routes) {
    let state: State = initial;
    for (const [from, , , to] of path) {
      expect(from).toBe(state);
      state = to;
    }
    expect(state).toBe(initial);
  }
});

// 页面独立管理申请和预约，不读取上面的状态表、路径或预期回执。
const app = `<!doctype html><meta charset="utf-8"><title>展位预约</title>
  <style>article {margin:10px} button {margin-left:10px; padding:6px 14px} output {display:block}</style>
  <article aria-label="A170">A170</article><article aria-label="A17">A17</article>
  <output></output>
  <script>
    const statusLine = document.querySelector('output')
    let application, reservation
    const emit = value => console.info('展位事件 ' + value)
    function render() {
      statusLine.value = reservation ? '展位 ' + reservation + ' 已预约'
        : application ? '展位 ' + application + ' 待确认' : '暂无预约'
      for (const row of document.querySelectorAll('article')) {
        const id = row.getAttribute('aria-label')
        row.replaceChildren(id)
        function add(action, apply) {
          const button = document.createElement('button')
          button.textContent = action
          button.dataset.testid = id
          button.onpointerdown = event => emit('按下 ' + id + ' ' + action + ' ' + event.isTrusted)
          button.onclick = event => {
            emit('点击 ' + id + ' ' + action + ' ' + event.isTrusted)
            if (location.search === '?ignore') return
            apply()
            render()
            emit(statusLine.innerText)
          }
          row.append(button)
        }
        if (reservation === id) add('撤销', () => {
          emit('删除 ' + reservation)
          reservation = undefined
        })
        else if (application === id) {
          add('确认', () => {
            reservation = application
            application = undefined
            emit('新增 ' + reservation)
          })
          add('取消', () => { application = undefined })
        } else if (!application && !reservation) add('预约', () => { application = id })
      }
    }
    render()
    if (location.search === '?missing') document.querySelector('article:last-of-type button').remove()
    if (location.search === '?duplicate') document.querySelector('button').dataset.testid = 'A17'
  </script>`;

function effects([, id, action, after]: Edge) {
  return [
    '按下 ' + id + ' ' + action + ' true', '点击 ' + id + ' ' + action + ' true',
    ...(action === '确认' ? ['新增 ' + id] : action === '撤销' ? ['删除 ' + id] : []),
    after,
  ];
}

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
type Node = { visible: boolean; enabled: boolean; role: string; name: string; testId: string };

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1' && !!executablePath)('离屏 Electron 展位预约转移', () => {
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call } = session;
  const journal: string[] = [];
  beforeEach(async () => {
    const { page } = session;
    page.setDefaultTimeout(5000);
    const log = (message: ConsoleMessage) => {
      if (message.text().startsWith('展位事件 ')) journal.push(message.text().slice(5));
    };
    page.on('console', log);
    onTestFinished(() => { page.off('console', log); });
    const served = await page.route('**/*', route => new URL(route.request().url()).origin === 'https://booths.test'
      ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: app }) : route.abort());
    onTestFinished(() => served.dispose());
  });

  async function check(start: number, path: Edge[]) {
    const output = session.page.locator('output');
    expect(await output.isVisible()).toBe(true);
    expect(await output.innerText()).toBe(path.at(-1)?.[3] ?? initial);
    expect(journal.slice(start), '页面外核对每次按下、点击、写入及中间回执').toEqual(path.flatMap(effects));
  }

  async function reset(query = '') {
    const start = journal.length;
    await session.page.goto('https://booths.test/desk' + query);
    await check(start, []);
    return start;
  }

  async function target() {
    const pages = await call<{ id: string; type: string; title: string }[]>('app.list_targets');
    expect(pages).toMatchObject([{ title: '展位预约', type: 'page', id: expect.stringMatching(/\S/) }]);
    return pages[0].id;
  }

  async function read(targetId: string, state: State) {
    const { text, truncated } = await call<{ text: string; truncated: boolean }>('page.read_text', { targetId });
    expect(truncated).toBe(false);
    const states = new Set(graph.map(([from]) => from));
    expect([...states].filter(value => text.includes(value))).toEqual([state]);
  }

  async function observe(targetId: string, [from, booth, action, to]: Edge): Promise<Step> {
    await read(targetId, from);
    const nodes = await call<Node[]>('page.snapshot', { targetId });
    const buttons = nodes.filter(n => n.visible && n.enabled && n.role === 'button');
    expect(buttons.map(n => n.testId + '/' + n.name).sort(), from)
      .toEqual(outgoing(from).map(([, id, name]) => id + '/' + name).sort());
    const { testId, role, name } = buttons.find(n => n.testId === booth && n.name === action)!;
    return {
      id: action, type: 'click', source: 'agent', locator: { testId, role, name, textExact: true },
      expect: { kind: 'textContains', value: to },
    };
  }

  async function save(steps: Step[]) {
    const draft: Script = { schema: 'electron-auto-test/step/v2', app: { name: '展位预约' }, steps };
    const { json } = await call<{ json: string }>('script.export', { script: draft });
    const path = join(tmpdir(), 'booth-' + randomUUID() + '.script.json');
    const file = await open(path, 'wx');
    // Windows 上同一文件的句柄和路径可能报告不同 dev，两次都按路径核对。
    const owner = await lstat(path, { bigint: true }).catch(async error => { await file.close(); throw error; });
    try {
      try { await file.writeFile(json, 'utf8'); }
      finally { await file.close(); }
      const script = await call<Script>('script.import', { path });
      expect(script).toEqual(draft);
      expect(await call('script.open', { script })).toMatchObject({ opened: true });
      return script;
    } finally {
      const current = await lstat(path, { bigint: true });
      if (!current.isFile() || owner.dev !== current.dev || owner.ino !== current.ino) throw new Error('临时稿已被替换 ' + path);
      await unlink(path);
    }
  }

  it.each(routes)('$booth $task，直接操作逐步核对可用动作、结果和次数', async ({ path }) => {
    const start = await reset();
    for (const [i, [from, booth, action]] of path.entries()) {
      const buttons = session.page.getByRole('button');
      const available = await buttons.evaluateAll(nodes => nodes.map(button =>
        button.closest('article')!.getAttribute('aria-label') + '/' + button.textContent));
      expect(available.sort()).toEqual(outgoing(from).map(([, id, name]) => id + '/' + name).sort());
      await session.page.getByRole('article', { name: booth, exact: true })
        .getByRole('button', { name: action, exact: true }).click();
      await check(start, path.slice(0, i + 1));
    }
  }, 20_000);

  it.each(routes)('$booth $task，公开 MCP 逐态定位并从新初态回放保存稿', async ({ path }) => {
    const exploration = await reset();
    const targetId = await target();
    const actions: Step[] = [];
    for (const [i, edge] of path.entries()) {
      const step = await observe(targetId, edge);
      actions.push(step);
      await check(exploration, path.slice(0, i));
      expect(await call('page.click', { targetId, locator: step.locator })).toMatchObject({ ok: true });
      await check(exploration, path.slice(0, i + 1));
    }
    await read(targetId, initial);
    await check(exploration, path);
    const start = await reset();
    const [apply, second, third] = actions;
    const steps: Step[] = [
      { id: '初态', type: 'assert', source: 'agent', expect: { kind: 'textContains', value: initial } },
      apply,
      third ? {
        id: '办理', type: 'repeat', source: 'agent', control: { kind: 'while', loopCount: 2 },
        children: [{
          id: '待确认', type: 'assert', source: 'agent', control: { kind: 'if', condition: apply.expect },
          children: [second, third],
        }],
      } : second,
    ];
    const script = await save(steps);
    const replayId = await target();
    await read(replayId, initial);
    await check(start, []);
    const pass = (stepId: string) => ({ stepId, status: 'pass' });
    const events = [
      pass('初态'), pass('预约'), ...(path.length === 2 ? [pass('取消')] : [
        { ...pass('待确认'), decision: true }, pass('确认'), { ...pass('待确认'), decision: false }, pass('撤销'),
      ]),
    ];
    const progress = Object.fromEntries(events.map(({ stepId, status }) => [stepId, status]));
    // 这个模型同步完成所有操作。首轮已核实恢复初态后，直接在原页面再走一轮。
    let previousRun: string | undefined;
    for (const history of [path, [...path, ...path]]) {
      const result = await call<RunResultWithTrace>('actions.execute_steps', { script, includeTrace: true, includeProgress: true });
      await read(replayId, initial);
      await check(start, history);
      expect(result).toMatchObject({ ok: true, runId: expect.stringMatching(/\S/), trace: { omitted: 0 } });
      expect(result.runId).not.toBe(previousRun);
      previousRun = result.runId;
      expect(result.progress).toEqual(progress);
      expect(result.trace.events).toEqual(events);
    }
  }, 45_000);

  // Playwright 可附带调用栈，错误分类仍须唯一，不能用“缺失或重名”同时通过两个反例。
  it.each([
    { fault: 'missing', matches: 0, reason: /CLICK: 未找到符合定位信息的可见控件(?=$|[\r\n；])/ },
    { fault: 'duplicate', matches: 2, reason: /LOCATOR_AMBIGUOUS: 定位信息匹配多个可见控件(?=$|[\r\n；])/ },
    { fault: 'ignore', matches: 1, reason: /^断言失败 @ step 预约: textContains（整页文本未匹配，当前为「A170\s*预约\s*A17\s*预约\s*暂无预约」）$/ },
  ])('$fault 目标消失、歧义或点击无效果时原稿须说明原因', async ({ fault, matches, reason }) => {
    const start = await reset();
    const step = await observe(await target(), graph[0]);
    const script = await save([step]);
    await check(start, []);
    const replay = await reset('?' + fault);
    const buttons = session.page.getByRole('button', { name: '预约', exact: true });
    const neighbour = session.page.getByRole('article', { name: 'A170', exact: true });
    expect(await neighbour.getByRole('button', { name: '预约', exact: true }).isEnabled()).toBe(true);
    expect(await buttons.and(session.page.getByTestId('A17')).count()).toBe(matches);
    const result = await call<RunResultWithTrace>('actions.execute_steps', { script, includeTrace: true });
    expect(await session.page.locator('output').innerText()).toBe(initial);
    await read(await target(), initial);
    expect(journal.slice(replay)).toEqual(fault === 'ignore' ? ['按下 A17 预约 true', '点击 A17 预约 true'] : []);
    expect(result).toMatchObject({ ok: false, failedStepId: '预约', error: expect.stringMatching(reason) });
    if (fault === 'missing') expect(result.error).not.toMatch(/LOCATOR_AMBIGUOUS|匹配多个|不唯一|歧义|重名|断言失败/);
    if (fault === 'duplicate') expect(result.error).not.toMatch(/未找到|找不到|未匹配|无匹配|不存在|断言失败/);
    expect(result.progress).toEqual({ 预约: 'fail' });
    expect(result.trace.events).toEqual([{ stepId: '预约', status: 'fail' }]);
  }, 30_000);
});
