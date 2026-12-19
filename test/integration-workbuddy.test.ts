// 用 node scripts/launch-target.mjs --name workbuddy --port 9233 启动，CDP_PORT 填实际返回端口。
// 设置 WORKBUDDY_LIVE=1 后运行 npm test -- test/integration-workbuddy.test.ts，默认只测离线契约。

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SerializedNode, TargetInfo } from '../src/cdp/adapter';
import type { RunResult } from '../src/types/run';
import { importScript } from '../src/script/io';
import type { Script, Step } from '../src/types/step';
import { expectWindowScreenshot } from './helpers/live-window-screenshot';
import { independentDom } from './helpers/independent-dom';
import { emptyDefaultDraft, homeChecks, observeWorkBuddyFlow, workBuddyPhases } from './helpers/workbuddy-flow-observer';

const live = process.env.WORKBUDDY_LIVE === '1';
const embedded = process.env.WORKBUDDY_EMBEDDED_EDITOR === '1';
const root = fileURLToPath(new URL('../', import.meta.url));
const composer = 'docs/audit/evidence/workbuddy-5.11.3/inspect-composer-menu.json';
const maintainedScript = 'examples/workbuddy.script.json';
const scheduledGroup = 'search-scheduled-tasks';
const businessGroups = [
  scheduledGroup, 'inspect-public-pdfkit', 'inspect-automotive-editorial-team', 'configure-ask-mode-in-empty-draft',
  'attach-installed-pdf-skill', 'preview-weekly-report-template',
];
const menuItems = ['添加文件', '模式', '专家', '技能', '连接器'];
const composerMenu = "//*[@role='menu'][.//*[@role='menuitem' and normalize-space(.)='添加文件']]";

function hasVisible(nodes: SerializedNode[], role: string, name: string) {
  return nodes.some(n => n.visible && n.role === role && n.name === name);
}

function visibleComposerItems(nodes: SerializedNode[]) {
  return menuItems.filter(name => hasVisible(nodes, 'menuitem', name));
}

function onlyBusinessGroup(script: Script, id: string): Script {
  const groups = script.steps.filter(step => step.id === id);
  if (groups.length !== 1 || groups[0].control?.kind !== 'sequence' || !groups[0].children?.length) {
    throw new Error(`需要唯一且非空的业务步骤组 ${id}`);
  }
  return { ...script, steps: groups };
}

function expectSixBusinessGroups(script: Script) {
  expect(script.steps.map(s => s.id)).toEqual(businessGroups);
  onlyBusinessGroup(script, 'attach-installed-pdf-skill');
  onlyBusinessGroup(script, 'preview-weekly-report-template');
}

it('维护稿保留前五个回归业务，并在第六组预览每周工作周报模板后取消', () => {
  expectSixBusinessGroups(importScript(readFileSync(join(root, maintainedScript), 'utf8')));
});

it('从维护稿只选定时任务业务组，缺少该组时停止', () => {
  const script = importScript(readFileSync(join(root, maintainedScript), 'utf8'));
  expect(script).toMatchObject({ schema: 'electron-auto-test/step/v2', app: { name: 'WorkBuddy' } });
  const withoutScheduled = { ...script, steps: script.steps.filter(step => step.id !== scheduledGroup) };
  expect(() => onlyBusinessGroup(withoutScheduled, scheduledGroup)).toThrow(scheduledGroup);
  const regression = onlyBusinessGroup(script, scheduledGroup);
  expect(regression.steps.map(step => step.id)).toEqual(['search-scheduled-tasks']);
  const other: Step = {
    id: 'optional-feature', type: 'wait', source: 'agent', control: { kind: 'sequence' },
    children: [{ id: 'optional-delay', type: 'wait', source: 'agent', params: { durationMs: 1 } }],
  };
  for (const siblings of [[], [other], [{ ...other, id: 'renamed-feature' }]]) {
    const edited = { ...script, steps: [...siblings, ...regression.steps] };
    expect(onlyBusinessGroup(edited, scheduledGroup)).toEqual(regression);
  }
});

function workBuddyPort(value = '9233') {
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) throw new Error('CDP_PORT 必须是有效的十进制端口');
  return port;
}

it('保留 WorkBuddy 默认端口、采用显式实际端口并拒绝空值或非法端口', () => {
  expect(workBuddyPort()).toBe(9233);
  expect(workBuddyPort('51234')).toBe(51234);
  for (const invalid of ['', ' ', '0', '65536', '0x2411', '9233.5']) {
    expect(() => workBuddyPort(invalid)).toThrow(/CDP_PORT/);
  }
});

function isTaskHome(target: TargetInfo, nodes: SerializedNode[]) {
  return target.type === 'page' && target.isMain === true && /^WorkBuddy(?:\s|$)/.test(target.title.trim())
    && nodes.some(n => n.visible && n.tag === 'a' && /^WorkBuddy\s+\d+\.\d+\.\d+$/.test(n.text?.trim() ?? ''))
    && hasVisible(nodes, 'tab', '新建任务') && hasVisible(nodes, 'button', '创作文档');
}

it('操作前同时识别 WorkBuddy 主窗口和新建任务页，拒绝同名空壳或其他应用', () => {
  const target: TargetInfo = { id: 'main', type: 'page', isMain: true, title: 'WorkBuddy' };
  const controls = [
    { visible: true, role: 'tab', name: '新建任务' },
    { visible: true, role: 'button', name: '创作文档' },
  ];
  const home: SerializedNode[] = [...controls, { visible: true, tag: 'a', text: 'WorkBuddy\n5.11.3' }];
  const library = { ...target, title: 'WorkBuddy 资料库' };
  expect(isTaskHome(target, home)).toBe(true);
  expect(isTaskHome(library, home)).toBe(true);
  expect(isTaskHome(library, home.filter(node => node.name !== '创作文档'))).toBe(false);
  expect(isTaskHome({ ...target, title: 'WorkBuddyFake' }, home)).toBe(false);
  expect(isTaskHome({ ...target, title: 'CodeBuddy' }, home)).toBe(false);
  expect(isTaskHome({ ...target, isMain: false }, home)).toBe(false);
  expect(isTaskHome(target, controls)).toBe(false);
  expect(isTaskHome(target, [{ visible: true, role: 'textbox' }])).toBe(false);
});

async function freeWorkbenchPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    return (server.address() as { port: number }).port;
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
}

it('观察空转或只有终态时，不能把一次未执行的整稿登记为成功', async () => {
  for (const available of [[], [emptyDefaultDraft, workBuddyPhases.at(-1)![1]]]) {
    const phases: string[] = [];
    let reads = 0;
    const stop = new AbortController();
    const read = async (expression: string) => {
      if (++reads === 2) stop.abort();
      return available.includes(expression);
    };
    await expect(observeWorkBuddyFlow(read, phase => phases.push(phase), stop.signal)).rejects.toThrow();
    expect(reads).toBe(2);
    expect(phases).toEqual([]);
  }
});

it('第五组须观察草稿内的 PDF 技能组件、可发送状态，及移除后恢复的空白默认草稿', () => {
  const dom = independentDom(`<button role="tab" aria-selected="true">新建任务</button>
    <section><div role="textbox" contenteditable="true"></div>
      <button aria-label="更多操作" aria-expanded="false"></button><button aria-label="发送"></button></section>
    <div role="menuitem">workbuddy-pdf</div>`);
  try {
    // jsdom supplies the DOM structure; this fixture treats every element as rendered.
    dom.window.HTMLElement.prototype.checkVisibility = () => true;
    const field = dom.window.document.querySelector('[role=textbox]');
    const send = dom.window.document.querySelector('[aria-label=发送]');
    const phase = workBuddyPhases.find(([name]) => name === 'pdfSkillInDraft');
    expect(phase, '整稿须独立观察草稿里的已选 PDF 技能').toBeDefined();
    const token = '<span data-slate-void="true"><span contenteditable="false"><span role="button">workbuddy-pdf</span></span></span>';
    const hint = '<span data-slate-placeholder="true">输入任务</span>';
    for (const markup of ['', 'workbuddy-pdf', '<span>workbuddy-pdf</span>', '<strong>/workbuddy-pdf</strong>',
      '<span contenteditable="false">workbuddy-pdf</span>', token.replace('workbuddy-pdf', 'another-skill'),
      token + token, token + 'other draft text']) {
      field.innerHTML = markup;
      expect(dom.window.eval(phase![1]), markup).toBe(false);
    }
    field.innerHTML = '\uFEFF' + token + '\u200B';
    expect(dom.window.eval(phase![1])).toBe(true);
    send.disabled = true;
    expect(dom.window.eval(phase![1])).toBe(false);
    field.innerHTML = hint + '<span data-slate-void="true"></span>';
    expect(dom.window.eval(emptyDefaultDraft), '遗留的空组件也须被移除').toBe(false);
    field.innerHTML = hint;
    expect(dom.window.eval(emptyDefaultDraft)).toBe(true);
  } finally { dom.window.close(); }
});

it('第六组依次观察原列表、模板库、编辑表单、取消后模板库、列表及恢复的默认空草稿', () => {
  expect(workBuddyPhases.map(([name]) => name)).toEqual([
    'scheduleEmpty', 'scheduleRestored', 'pdfKitDetails', 'pdfKitClosedAtHome', 'editorialTeamDetails',
    'expertsRestored', 'modeEntry', 'modeInitiallyDefault', 'askModeSelected', 'modeRestoredToDefault',
    'pdfSkillInDraft', 'draftRestoredAfterPdfSkill', 'scheduleListBeforeTemplate', 'weeklyTemplateLibrary',
    'weeklyTemplateForm', 'templateLibraryAfterCancel', 'scheduleListAfterCancel', 'draftRestoredAfterTemplate',
  ]);
});

it('模板库和任务列表使用各自的公开控件，打开编辑表单时背景库不能算作已取消', () => {
  const dom = independentDom('<header data-testid="titlebar-row"></header><main data-testid="automation-workspace"></main>');
  try {
    dom.window.HTMLElement.prototype.checkVisibility = function (this: HTMLElement) { return !this.closest('[hidden]'); };
    const area = dom.window.document.querySelector('main');
    const header = dom.window.document.querySelector('header');
    const observe = (key: string) => dom.window.eval(workBuddyPhases.find(([name]) => name === key)![1]);
    const back = '<button aria-label="从模板添加"></button><span>从模板添加</span>';
    const gallery = '<div role="button"><strong>每周工作周报</strong><span>周报说明</span></div>';
    const list = '<div>全部 (12)</div><div><span>已暂停</span> (3)</div>';
    area.innerHTML = list;
    expect(observe('scheduleListBeforeTemplate')).toBe(true);
    expect(observe('weeklyTemplateLibrary')).toBe(false);
    area.innerHTML = '<p>全部任务说明</p><p>已暂停的操作</p>';
    expect(observe('scheduleListAfterCancel')).toBe(false);
    area.innerHTML = gallery;
    expect(observe('weeklyTemplateLibrary')).toBe(false);
    area.innerHTML = back + gallery;
    expect.soft(observe('weeklyTemplateLibrary'), '工作区内的同名按钮不能充当标题栏返回').toBe(false);
    area.innerHTML = gallery;
    header.innerHTML = back.replace('aria-label="从模板添加"', 'aria-label="其他"');
    expect(observe('weeklyTemplateLibrary')).toBe(false);
    header.innerHTML = back;
    expect(observe('weeklyTemplateLibrary')).toBe(true);
    header.hidden = true;
    expect(observe('weeklyTemplateLibrary')).toBe(false);
    header.hidden = false;
    area.innerHTML = '<div hidden>' + gallery + '</div>';
    expect(observe('weeklyTemplateLibrary')).toBe(false);
    area.innerHTML = '';
    expect(observe('weeklyTemplateLibrary')).toBe(false);
    area.innerHTML = gallery;
    expect(observe('scheduleListAfterCancel')).toBe(false);
    area.innerHTML = gallery + '<div role="dialog">新建定时任务</div>';
    expect(observe('templateLibraryAfterCancel')).toBe(false);
    area.innerHTML = gallery.replace('role="button"', 'role="group"');
    expect(observe('templateLibraryAfterCancel')).toBe(false);
    area.innerHTML = gallery;
    expect(observe('templateLibraryAfterCancel')).toBe(true);
    header.innerHTML = '';
    area.innerHTML = list;
    expect(observe('scheduleListAfterCancel')).toBe(true);
  } finally { dom.window.close(); }
});

it('预览前和取消后可见同名周报任务时，列表不能作为没有创建任务的证据', () => {
  const dom = independentDom('<main data-testid="automation-workspace"><span>全部 (12)</span><span>已暂停 (3)</span>' +
    '<div role="row"><span>每周工作周报</span></div></main>');
  try {
    dom.window.HTMLElement.prototype.checkVisibility = function (this: HTMLElement) { return !this.closest('[hidden]'); };
    const row = dom.window.document.querySelector('[role=row]');
    for (const key of ['scheduleListBeforeTemplate', 'scheduleListAfterCancel']) {
      const expression = workBuddyPhases.find(([name]) => name === key)![1];
      row.hidden = false;
      expect.soft(dom.window.eval(expression), key).toBe(false);
      row.hidden = true;
      expect(dom.window.eval(expression), key).toBe(true);
    }
  } finally { dom.window.close(); }
});

it('周报预填须来自可见对话框内的实际编辑值、已选周期和时间', () => {
  const prompt = '梳理本周仓库中的 PR 与 Issue 情况，整理主要进展、关键变更和待关注事项。';
  const name = '<input value="每周工作周报">';
  const editor = `<div role="textbox" contenteditable="true">${prompt}</div>`;
  const repeat = '<button>重复：<span>每周 周五</span></button>';
  const time = '<button>时间：<span>17:00</span></button>';
  const form = `<section role="dialog"><h2>新建定时任务</h2>${name}${editor}${repeat}${time}</section>`;
  const decoy = `<div role="button">每周工作周报 ${prompt} 重复：每周 周五 时间：17:00</div>`;
  const dom = independentDom(decoy);
  try {
    dom.window.HTMLElement.prototype.checkVisibility = function (this: HTMLElement) { return !this.closest('[hidden]'); };
    const phase = workBuddyPhases.find(([key]) => key === 'weeklyTemplateForm');
    expect(phase, '需要单独观察模板编辑表单').toBeDefined();
    const observes = (html: string) => {
      dom.window.document.body.innerHTML = decoy + html;
      return dom.window.eval(phase![1]);
    };
    expect(observes(form)).toBe(true);
    for (const html of [
      '', form.replace('role="dialog"', 'role="group"'), form.replace('新建定时任务', '其他对话框'),
      form.replace('<section', '<section hidden'), form + form,
      form.replace(name, '<span>每周工作周报</span>'), form.replace(name, name.replace('value=', 'placeholder=')),
      form.replace(name, name.replace('<input', '<input readonly')),
      form.replace(name, name.replace('<input', '<input hidden')),
      form.replace(editor, `<div role="textbox">${prompt}</div>`),
      form.replace(editor, editor.replace(prompt, `<span data-slate-placeholder="true">${prompt}</span>`)),
      form.replace(editor, editor.replace(prompt, `<span contenteditable="false">${prompt}</span>`)),
      form.replace(editor, editor.replace('PR', '')), form.replace(editor, editor.replace('Issue', '')),
      form.replace(repeat, '<span>重复：每周 周五</span>'), form.replace('每周 周五', '每周 周一'),
      form.replace(time, '<span>时间：17:00</span>'), form.replace('17:00', '07:00'),
      form.replace(time, '') + time,
    ]) expect(observes(html), html).toBe(false);
    expect(observes(form)).toBe(true);
    // Editing the property changes the draft. The original HTML attribute remains as the decoy.
    dom.window.document.querySelector('input').value = '另一名称';
    expect(dom.window.eval(phase![1])).toBe(false);
  } finally { dom.window.close(); }
});

it.runIf(!!process.env.ATG_CHROME_PATH)('公开详情须对用户可见，透明容器或其内部透明的关键文字均不能通过', async () => {
  const browser = await chromium.launch({ executablePath: process.env.ATG_CHROME_PATH });
  try {
    const page = await browser.newPage();
    const condition = workBuddyPhases.find(([name]) => name === 'editorialTeamDetails')![1];
    await page.setContent('<main><div role="dialog"><h2>汽车行业内容创作专家团</h2><p>汽车主笔</p>' +
      '<b>内容质检官</b><p>比亚迪汉EV的深度评测图文文章</p></div></main>');
    expect(await page.evaluate(condition)).toBe(true);
    for (const selector of ['main', 'h2', 'b']) {
      const style = await page.addStyleTag({ content: selector + ' { opacity: 0; }' });
      expect.soft(await page.evaluate(condition), selector).toBe(false);
      await style.evaluate(el => el.parentNode?.removeChild(el));
    }
  } finally { await browser.close(); }
});

function publicTool(client: Client, timeout = 90_000) {
  return async function call<T>(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout, signal });
    const block = (res.content as Array<{ type: string; text?: string }>).find(b => b.type === 'text');
    if (res.isError || !block?.text) throw new Error(`${name}: ${block?.text ?? '缺少文本响应'}`);
    return JSON.parse(block.text) as T;
  };
}

async function connectPrivatePeer(client: Client, own: () => void) {
  const call = publicTool(client);
  const port = workBuddyPort(process.env.CDP_PORT);
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'], cwd: root,
  }));
  const uiPort = await freeWorkbenchPort();
  const wb = await call<{ url: string; reused: boolean }>('workbench.start', { port: uiPort, cdpPort: port });
  if (!wb.reused) own();
  expect(wb.reused, '测试要求独立工作台').toBe(false);
  expect(Number(new URL(wb.url).port)).toBe(uiPort);
  expect(await call('app.connect', { port })).toMatchObject({ connected: true, port });
  const pages = (await call<TargetInfo[]>('app.list_targets')).filter(t => t.type === 'page' && t.isMain);
  expect(pages, '需要唯一的主页面').toHaveLength(1);
  return { main: pages[0], uiPort };
}

describe.skipIf(!live)('WorkBuddy 公开 stdio MCP 真机', () => {
  const client = new Client({ name: 'workbuddy-live-test', version: '1' });
  let ownWorkbench = false;
  let main: TargetInfo;
  let actorPort: number;
  let recordActorStop: ((stopped: boolean) => void) | undefined;
  const call = publicTool(client);
  const snapshot = () => call<SerializedNode[]>('page.snapshot', { targetId: main.id });
  async function home() {
    const nodes = await snapshot();
    expect(isTaskHome(main, nodes), '需要有 WorkBuddy 品牌、新建任务和创作文档控件的主界面').toBe(true);
    return nodes;
  }
  async function openFixture(path: string, groupId?: string) {
    const imported = await call<Script>('script.import', { path: join(root, path) });
    expect(imported.app.name).toBe('WorkBuddy');
    const script = groupId ? onlyBusinessGroup(imported, groupId) : imported;
    expect(await call('script.open', { script })).toMatchObject({ opened: true, steps: 1 });
    return script;
  }
  async function expectSuccessfulReplay(script: Script, fromStepId?: string) {
    const result = await call<RunResult>('actions.execute_steps', { script, fromStepId });
    const condition = result?.failedStepId === 'require-schedule-list'
      ? '定时任务样例前置检查失败，当前定时任务结果区须显示“已暂停”分组。' : '';
    expect(result, `${condition}MCP 回放结果 ${JSON.stringify(result)}`).toMatchObject({ ok: true });
  }
  async function restoreComposer(script: Script) {
    const visible = visibleComposerItems(await home());
    if (visible.length === 0) return;
    // 允许菜单本身少了一个功能项；唯一可见的带“添加文件”子项的容器才是收起依据。
    await call('page.waitUntil', {
      targetId: main.id, kind: 'visible', timeoutMs: 0,
      locator: { xpath: `(${composerMenu})[count(${composerMenu})=1]` },
    });
    await expectSuccessfulReplay(script, 'collapse-more-actions');
    expect(visibleComposerItems(await home())).toEqual([]);
  }
  beforeAll(async () => {
    ({ main, uiPort: actorPort } = await connectPrivatePeer(client, () => { ownWorkbench = true; }));
  }, 60_000);

  afterAll(async () => {
    let stopped = false;
    try {
      if (ownWorkbench) {
        stopped = (await call<{ stopped: boolean }>('workbench.stop')).stopped;
        expect(stopped).toBe(true);
      }
    } finally {
      try { await client.close(); }
      finally { recordActorStop?.(stopped); }
    }
  }, 30_000);

  it.skipIf(embedded || process.env.WORKBUDDY_FULL_FLOW !== '1')('独立观察整稿六组业务效果及恢复状态', async () => {
    const observer = new Client({ name: 'workbuddy-public-observer', version: '1' });
    const sdkTimeoutMs = 600_000;
    const execute = publicTool(client, sdkTimeoutMs);
    const watch = publicTool(observer, sdkTimeoutMs);
    const read = async (expression: string, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      // The SDK retains its abort listener after a reply. Stop only the in-flight read when playback ends.
      const pending = new AbortController();
      const abort = () => pending.abort();
      signal?.addEventListener('abort', abort, { once: true });
      try {
        const result = await watch<{ passed: boolean }>('assert.run', { kind: 'expr', value: expression }, pending.signal);
        return result.passed === true;
      } finally {
        signal?.removeEventListener('abort', abort);
      }
    };
    const stop = new AbortController();
    let owned = false;
    const evidence = {
      script: maintainedScript, groups: [] as { id: string; leaves: number }[], ports: [actorPort], sdkTimeoutMs,
      before: {} as Record<string, boolean>, idleControl: false, idleReads: 0, executionCalls: 0,
      started: '', finished: '', elapsedMs: 0, result: undefined as RunResult | undefined,
      phases: [] as { name: string; observed: string }[], observerError: undefined as string | undefined,
      finalReadError: undefined as string | undefined,
      after: {} as Record<string, boolean>, observerStopped: false, actorStopped: false,
    };
    const dir = join(root, 'test/reports');
    const report = join(dir, `workbuddy-full-flow-${randomUUID()}.json`);
    const save = () => { mkdirSync(dir, { recursive: true }); writeFileSync(report, JSON.stringify(evidence, null, 2) + '\n'); };
    recordActorStop = stopped => { evidence.actorStopped = stopped; save(); };
    let observed: Promise<void> | undefined;
    try {
      const peer = await connectPrivatePeer(observer, () => { owned = true; });
      evidence.ports.push(peer.uiPort);
      expect(peer.main.id).toBe(main.id);
      expect(main.title.trim()).toMatch(/^WorkBuddy(?:\s|$)/);
      // Each app.connect selected the unique main page. Read only public markers and boolean composer state.
      const homeVerified = async () => ({
        home: await read(homeChecks.home), scheduleTab: await read(homeChecks.scheduleTab),
        brandVersion: await read(homeChecks.brandVersion), emptyDefaultDraft: await read(emptyDefaultDraft),
      });
      expect(await execute('assert.run', { kind: 'expr', value: homeChecks.brandVersion })).toMatchObject({ passed: true });
      evidence.before = await homeVerified();
      expect(Object.values(evidence.before).every(Boolean), JSON.stringify(evidence.before)).toBe(true);
      const idlePhases: string[] = [];
      const idle = AbortSignal.timeout(180);
      await observeWorkBuddyFlow(async (expression, signal) => {
        const match = await read(expression, signal);
        evidence.idleReads++;
        return match;
      }, name => idlePhases.push(name), idle).catch(e => { if (!idle.aborted) throw e; });
      evidence.idleControl = evidence.idleReads > 0 && idlePhases.length === 0;
      expect(evidence.idleControl).toBe(true);
      const script = await call<Script>('script.import', { path: join(root, maintainedScript) });
      evidence.groups = script.steps.map(s => ({ id: s.id, leaves: s.children?.length ?? 0 }));
      expectSixBusinessGroups(script);
      expect(await call('script.open', { script })).toMatchObject({ opened: true, steps: 6 });
      const deadline = setTimeout(() => {
        evidence.observerError = '独立观察达到时限';
        stop.abort();
      }, sdkTimeoutMs);
      observed = observeWorkBuddyFlow(read, name => {
        evidence.phases.push({ name, observed: new Date().toISOString() });
      }, stop.signal).catch(e => {
        if (!stop.signal.aborted) evidence.observerError = e instanceof Error ? e.message : String(e);
      });
      evidence.started = new Date().toISOString();
      evidence.executionCalls++;
      try {
        evidence.result = await execute<RunResult>('actions.execute_steps', { script });
      } finally {
        evidence.finished = new Date().toISOString();
        evidence.elapsedMs = Date.parse(evidence.finished) - Date.parse(evidence.started);
        clearTimeout(deadline);
        stop.abort();
        await observed;
        try { evidence.after = await homeVerified(); }
        catch (e) { evidence.finalReadError = e instanceof Error ? e.message : String(e); }
        save();
      }
      expect(evidence.result).toMatchObject({ ok: true });
      expect(evidence.observerError).toBeUndefined();
      expect(evidence.phases.map(p => p.name)).toEqual(workBuddyPhases.map(([name]) => name));
      expect(evidence.finalReadError).toBeUndefined();
      expect(Object.values(evidence.after).every(Boolean), JSON.stringify(evidence.after)).toBe(true);
    } finally {
      stop.abort();
      await observed;
      try {
        if (owned) evidence.observerStopped = (await watch<{ stopped: boolean }>('workbench.stop')).stopped;
      } finally {
        await observer.close();
        save();
      }
      if (owned) expect(evidence.observerStopped).toBe(true);
    }
  }, 660_000);

  it.skipIf(embedded)('快照和非空白 PNG 对应同一 WorkBuddy 主窗口', async () => {
    await home();
    const dir = join(root, 'test/reports');
    mkdirSync(dir, { recursive: true });
    const savePath = join(dir, `workbuddy-main-${randomUUID()}.png`);
    const shot = await call<{ pngBase64: string; byteLength: number; savePath: string }>('page.screenshot', { targetId: main.id, savePath });
    expect(shot.savePath).toBe(savePath);
    const bytes = Buffer.from(shot.pngBase64, 'base64');
    expect(shot.byteLength).toBe(bytes.length);
    expectWindowScreenshot(bytes, savePath);
  }, 30_000);

  it.skipIf(embedded)('定时任务搜索无匹配、清除筛选并返回新建任务', async () => {
    const before = await home();
    expect(hasVisible(before, 'tab', '定时任务'), '需要从新建任务页进入可见的定时任务页签').toBe(true);
    const script = await openFixture(maintainedScript, scheduledGroup);
    await expectSuccessfulReplay(script);
    const restored = await home();
    expect(restored.some(n => n.visible && n.testId === 'automation-workspace')).toBe(false);
  }, 90_000);

  it.skipIf(embedded || process.env.WORKBUDDY_MENU_INTERACTION !== '1')('更多操作交互样本：展开、检查菜单、收起及错误前置', async () => {
    const before = await home();
    expect(hasVisible(before, 'button', '更多操作'), '需要可见的更多操作按钮').toBe(true);
    expect(visibleComposerItems(before)).toEqual([]);
    const script = await openFixture(composer);
    try {
      await expectSuccessfulReplay(script);
      expect(visibleComposerItems(await home())).toEqual([]);

      // 独立观察打开的菜单。完整稿要求先关闭菜单，在此状态应停在前置检查。
      await call('page.click', { targetId: main.id, locator: { role: 'button', name: '更多操作' } });
      expect(visibleComposerItems(await snapshot())).toEqual(menuItems);
      const result = await call<RunResult>('actions.execute_steps', { script });
      expect(result).toMatchObject({
        ok: false, failedStepId: 'menu-initially-absent', error: expect.stringMatching(/waitUntil 超时.*exists/),
      });
      expect(visibleComposerItems(await snapshot())).toEqual(menuItems);
    } finally {
      // 将恢复异常另记为测试失败，避免 finally 覆盖首次回放或断言的原始错误。
      const recoveryError = await restoreComposer(script).catch(error => String(error));
      expect.soft(recoveryError, '恢复 WorkBuddy 更多操作菜单').toBeUndefined();
    }
  }, 120_000);

  it.skipIf(!embedded)('旧版内嵌编辑器的独立 webview 暴露可见 textbox', async () => {
    expect(main.title).toMatch(/\bWorkBuddy\b/i);
    const targets = await call<TargetInfo[]>('app.list_targets');
    const webviews = targets.filter(t => t.type === 'webview');
    expect(webviews.length, '已指定内嵌编辑器夹具，需要可枚举的 webview').toBeGreaterThan(0);
    for (const view of webviews) {
      const nodes = await call<SerializedNode[]>('page.snapshot', { targetId: view.id });
      if (nodes.some(n => n.visible && n.role === 'textbox')) return;
    }
    throw new Error('目标 webview 快照均无可见 textbox');
  }, 60_000);
});
