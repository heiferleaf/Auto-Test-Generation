// 用 node scripts/launch-target.mjs --name workbuddy --port 9233 启动，CDP_PORT 填实际返回端口。
// 设置 WORKBUDDY_LIVE=1 后运行 npm test -- test/integration-workbuddy.test.ts，默认只测离线契约。

import { lstatSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SerializedNode, TargetInfo } from '../src/cdp/adapter';
import type { RunResult, RunResultWithTrace } from '../src/types/run';
import { importScript } from '../src/script/io';
import type { Script, Step } from '../src/types/step';
import { expectWindowScreenshot } from './helpers/live-window-screenshot';
import { independentDom } from './helpers/independent-dom';
import { useOrderSession } from './helpers/independent-order-session';
import { emptyDefaultDraft, homeChecks, isUnmetWait, observeWorkBuddyFlow, workBuddyPhases } from './helpers/workbuddy-flow-observer';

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

// Reviewed 5.11.3 targets, independent of the script that will run on the client.
// A stable step id alone cannot authorize clicking another control in the same window.
type Action = readonly [id: string, locator: NonNullable<Step['locator']>, fillValue?: string];
const directory = { role: 'tab', name: '专家·技能·连接器' };
const newTask = { role: 'tab', name: '新建任务' };
const skillsSearch = { css: "input[placeholder='搜索技能']:not([role='dialog'] input)" };
const expertSearch = { css: "input[placeholder='搜索专家']" };
const unique = (path: string) => ({ xpath: `${path}[count(${path})=1]` });
const composerToolbar = "//*[@role='textbox' and @contenteditable='true']/ancestor::*[.//button[@aria-label='更多操作']][1]" +
  "[.//button[@aria-label='发送' and @disabled]]";
const moreButton = "//button[@aria-label='更多操作' and @aria-expanded='false']";
const ask = "//*[@role='menuitemcheckbox' and contains(.,'仅问答') and contains(.,'Ask')]";
const pdfChip = "//*[@role='textbox' and @contenteditable='true'][count(.//*[@data-slate-void='true'])=1]" +
  "[normalize-space(translate(.,'\u200b\ufeff',''))='workbuddy-pdf']//*[@data-slate-void='true']" +
  "/descendant-or-self::*[@contenteditable='false']//*[@role='button' and normalize-space(.)='workbuddy-pdf']";
const approvedActions: Record<string, Action[]> = {
  [scheduledGroup]: [
    ['open-schedules', { role: 'tab', name: '定时任务' }],
    ['open-search', { role: 'button', name: '搜索定时任务/记录' }],
    ['enter-unmatched-query', { css: "[data-testid='automation-workspace'] input[placeholder*='搜索定时任务']" }, 'atg-no-scheduled-task-41738'],
    ['clear-search', { role: 'button', name: '清除', textExact: true,
      css: "[data-testid='automation-workspace'] button, [data-testid='automation-workspace'] [role='button']" }],
    ['back-to-new-task', newTask],
  ],
  'inspect-public-pdfkit': [
    ['open-directory', directory],
    ['choose-skills', { xpath: "//li[@role='menuitem' and normalize-space(.)='技能']" }],
    ['search-pdfkit', skillsSearch, '腾讯文档 PDFKit'],
    ['open-pdfkit-details', unique("//*[not(*) and normalize-space(.)='腾讯文档 PDFKit']")],
    ['close-pdfkit-details', { xpath: "//*[@role='dialog' and contains(.,'腾讯文档 PDFKit')]//button[@aria-label='Close' or @title='Close']" }],
    ['clear-skills-search', skillsSearch, ''],
    ['return-new-task', newTask],
  ],
  'inspect-automotive-editorial-team': [
    ['team-open-directory', directory],
    ['team-open-expert-directory', { xpath: "//li[@role='menuitem' and normalize-space(.)='专家']" }],
    ['team-search-automotive', expertSearch, '汽车行业内容创作专家团'],
    ['team-choose-team-category', { xpath: "//button[@role='tab' and normalize-space(.)='专家团']" }],
    ['team-open-automotive-team', unique("//article[contains(.,'汽车行业内容创作专家团') and contains(.,'汽车行业垂类图文创作团队')]")],
    ['team-close-details', { xpath: "//*[@role='dialog' and contains(.,'汽车行业内容创作专家团')]//button[@aria-label='关闭' or @title='关闭']" }],
    ['team-clear-search', expertSearch, ''],
    ['team-restore-expert-category', unique("//*[@role='tablist'][.//button[normalize-space(.)='专家团']]//button[@role='tab' and normalize-space(.)='专家']")],
    ['team-return-new-task', newTask],
  ],
  'configure-ask-mode-in-empty-draft': [
    ['mode-open-more', { xpath: composerToolbar + moreButton }],
    ['mode-open-mode-options', { xpath: "//*[@role='menu']//*[@role='menuitem' and normalize-space(.)='模式']" }],
    ['mode-enable-ask', { xpath: ask + "[@aria-checked='false'][count(" + ask + ')=1]' }],
    ['mode-disable-ask', { xpath: ask + "[@aria-checked='true'][count(" + ask + ')=1]' }],
    ['mode-close-more', { css: "button[aria-label='更多操作'][aria-expanded='true']" }],
  ],
  'attach-installed-pdf-skill': [
    ['draft-skill-open-menu', { xpath: composerToolbar +
      "[not(.//*[@role='status' and (normalize-space(.)='仅问答' or normalize-space(.)='计划')])]" + moreButton }],
    ['draft-skill-open-picker', { xpath: "//*[@role='menu']//*[@role='menuitem' and normalize-space(.)='技能']" }],
    ['draft-skill-filter', { css: "[role='dialog'] input[role='combobox'][placeholder='搜索技能']" }, 'PDF'],
    ['draft-skill-attach', unique("//*[@role='dialog' and .//input[@role='combobox' and @placeholder='搜索技能']]" +
      "//*[@role='row'][.//*[normalize-space(.)='workbuddy-pdf']]")],
    ['draft-skill-show-remove', { xpath: pdfChip }],
    ['draft-skill-remove', { xpath: pdfChip + "//*[local-name()='svg' and count(.//*[local-name()='path'])=2]" }],
  ],
};

function expectApprovedActions(group: Step) {
  const approved = approvedActions[group.id];
  expect(approved, group.id).toBeDefined();
  expect(group.target).toBeUndefined();
  const steps = group.children!;
  expect(steps.filter(step => step.control || step.children || step.target !== undefined), group.id).toEqual([]);
  const actions = steps.filter(step => !['wait', 'waitUntil', 'assert'].includes(step.type));
  expect(actions.map(step => [step.id, step.type, step.locator, step.params?.value]), group.id).toEqual(
    approved.map(([id, locator, value]) => [id, value === undefined ? 'click' : 'fill', locator, value]),
  );
}

// The same approved action set is checked repeatedly before a replay. Cache only a fully exercised path.
let reviewedCancelPath: string | undefined;
function expectWeeklyCancelPath(group: Step) {
  const locator = group.children!.find(step => step.id === 'weekly-cancel')!.locator;
  const xpath = locator?.xpath;
  expect(xpath).toMatch(/\S/);
  expect(locator).toEqual({ xpath });
  if (xpath === reviewedCancelPath) return xpath;
  const { window } = independentDom('');
  try {
    const doc = window.document;
    const base = weeklyFormFixture().form;
    const heading = '<h2>新建定时任务</h2>';
    const cancel = '<button>取消</button>';
    const form = (title: string, controls = cancel) => base.replace(heading, title)
      .replace('</section>', controls + '</section>');
    const resolve = (html: string, outside = cancel) => {
      doc.body.innerHTML = outside + html + outside;
      return doc.evaluate(xpath!, doc, null, window.XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    };
    for (const title of [
      heading, '<h2><span>新建</span><span>定时任务</span></h2>',
      '<div role="heading">新建定时任务</div>', '<div>新建定时任务</div>',
      '<div>任务模板</div>' + heading,
    ]) {
      const hits = resolve(form(title));
      expect(hits.snapshotLength, title).toBe(1);
      expect(hits.snapshotItem(0), title).toBe(doc.querySelector('[role=dialog] button:last-child'));
    }
    const create = '<button>创建</button>';
    expect(resolve(form(heading, create)).snapshotLength, '仅有创建时不得点击').toBe(0);
    expect(resolve(form(heading, create), '').snapshotLength, '整页没有取消时不得回退到创建').toBe(0);
    expect(resolve(`<section role="dialog">${heading}${create}</section>`, '').snapshotLength,
      '创建是整页唯一按钮时也不得点击').toBe(0);
    for (const controls of [create + cancel, cancel + create]) {
      const hits = resolve(form(heading, controls));
      const intended = [...doc.querySelectorAll('[role=dialog] button')].find(button => button.textContent === '取消');
      expect(hits.snapshotLength, controls).toBe(1);
      expect(hits.snapshotItem(0), controls).toBe(intended);
    }
    for (const title of [
      '<h2>编辑定时任务</h2><p>新建定时任务</p>',
      '<h2>新建定时任务<span>旧版</span></h2>',
      '<h2>编辑定时任务</h2>' + heading,
      '<div>新建定时任务</div><div role="heading">编辑定时任务</div>',
      '<div>编辑定时任务</div><div>新建定时任务</div>',
      '<div><span>新建定时任务</span><span>旧版</span></div>',
    ]) expect(resolve(form(title)).snapshotLength, title).toBe(0);
    expect(resolve(form(heading, '<button>取消并删除</button>')).snapshotLength).toBe(0);
    // The runner rejects multiple matches as well as no match. A forced first match is unsafe.
    for (const duplicate of [form(heading) + form(heading), form(heading, cancel + cancel)]) {
      expect(resolve(duplicate).snapshotLength, '有重复候选时不得指定其中一项').not.toBe(1);
    }
    reviewedCancelPath = xpath;
    return xpath;
  } finally { window.close(); }
}

function expectPreviewOnly(group: Step) {
  // Pin only the actions we authorize on a real client. A trace derived from
  // the supplied script cannot distinguish an extra write from an intended one.
  const clicks: [string, Step['locator']][] = [
    ['weekly-schedules', { role: 'tab', name: '定时任务' }],
    ['weekly-new-menu', { xpath: "//*[@data-testid='titlebar-row'][.//button[normalize-space(.)='新建']]//button[(@aria-label='新建' or @title='新建') and not(normalize-space(.))]" }],
    ['weekly-templates', { role: 'menuitem', name: '从模板新建' }],
    ['weekly-preview', { xpath: "//*[@data-testid='automation-workspace']//*[@role='button'][.//*[normalize-space(.)='每周工作周报']]" }],
    ['weekly-cancel', { xpath: expectWeeklyCancelPath(group) }],
    ['weekly-back-to-list', { xpath: "//*[@data-testid='titlebar-row'][contains(normalize-space(.),'从模板添加')]//button[@aria-label='从模板添加' or @title='从模板添加']" }],
    ['weekly-back-home', { role: 'tab', name: '新建任务' }],
  ];
  expect(group.target).toBeUndefined();
  const steps = group.children!;
  expect(steps.filter(step => step.control || step.children || step.target !== undefined)).toEqual([]);
  const actions = steps.filter(step => step.type !== 'waitUntil' && step.type !== 'assert');
  expect(actions.map(step => [step.id, step.type, step.locator])).toEqual(clicks.map(([id, locator]) => [id, 'click', locator]));
}

function expectSixBusinessGroups(script: Script) {
  expect(script.steps.map(s => s.id)).toEqual(businessGroups);
  const paths = [
    { 'require-task-home': 'visible', 'enter-unmatched-query': 'fill', 'confirm-own-task-search': 'expr', 'clear-search': 'click' },
    { 'start-composer': 'visible', 'open-pdfkit-details': 'click', 'close-pdfkit-details': 'click',
      'confirm-own-skill-search': 'expr', 'clear-skills-search': 'fill' },
    { 'team-initial-search-empty': 'expr', 'team-search-automotive': 'fill', 'team-open-automotive-team': 'click',
      'team-close-details': 'click', 'team-confirm-own-query': 'expr', 'team-clear-search': 'fill' },
    { 'mode-require-empty-draft': 'expr', 'mode-enable-ask': 'click', 'mode-disable-ask': 'click' },
    { 'draft-skill-blank': 'expr', 'draft-skill-attach': 'click', 'draft-skill-remove': 'click' },
    { 'weekly-empty': 'expr', 'weekly-preview': 'click', 'weekly-title': 'expr', 'weekly-friday': 'visible',
      'weekly-clock': 'visible', 'weekly-cancel': 'click', 'weekly-gallery-back': 'expr', 'weekly-list-after': 'expr' },
  ];
  for (const [index, id] of businessGroups.entries()) {
    const group = onlyBusinessGroup(script, id).steps[0];
    if (id === 'preview-weekly-report-template') expectPreviewOnly(group);
    else expectApprovedActions(group);
    const checkpoints = group.children!.filter(step => Object.hasOwn(paths[index], step.id));
    expect(checkpoints.map(step => {
      expect(step.control).toBeUndefined();
      if (step.type === 'click' || step.type === 'fill') {
        expect(step.locator).toBeDefined();
        return [step.id, step.type];
      }
      const check = step.type === 'assert' ? step.expect : step.type === 'waitUntil' ? step.params?.assertion : undefined;
      if (check?.kind === 'expr') expect(check.value).toMatch(/\S/);
      if (check?.kind === 'visible') expect(check.locator).toBeDefined();
      return [step.id, check?.kind];
    }), id).toEqual(Object.entries(paths[index]));
  }
}

type FlowEvidence = {
  executionCalls: number; result?: Partial<RunResultWithTrace>; observerError?: string; finalReadError?: string;
  phases: { name: string; observed: string; source?: string }[];
  after: Record<string, boolean>; finalReadAt: string;
};

function expectFlowCompletion(script: Script, evidence: FlowEvidence) {
  expectSixBusinessGroups(script);
  const ids = script.steps.flatMap(group => group.children!.map(step => step.id));
  // This script is linear. The public trace keeps only the last 100 events.
  const retained = ids.slice(-100);
  expect(evidence.executionCalls).toBe(1);
  expect(evidence.result).toMatchObject({ ok: true, runId: expect.stringMatching(/\S/) });
  expect(evidence.result?.progress).toEqual(Object.fromEntries(ids.map(id => [id, 'pass'])));
  expect(retained).toContain('weekly-cancel');
  expect(retained).toContain('team-confirm-own-query');
  expect(evidence.result?.trace).toEqual({
    counts: Object.fromEntries(ids.map(id => [id, 1])), omitted: ids.length - retained.length,
    events: retained.map(stepId => ({ stepId, status: 'pass' })),
  });
  expect(evidence.observerError).toBeUndefined();
  expect(evidence.finalReadError).toBeUndefined();
  expect(evidence.after).toEqual({ home: true, scheduleTab: true, brandVersion: true, emptyDefaultDraft: true });
  const expected = workBuddyPhases.map(([name]) => name);
  if (evidence.phases.length === expected.length - 1) {
    // Stopping the polling loop can interrupt only the final independent read.
    expect(evidence.phases.map(p => p.name)).toEqual(expected.slice(0, -1));
    expect(workBuddyPhases.at(-1)).toEqual(['draftRestoredAfterTemplate', emptyDefaultDraft]);
    expect(evidence.finalReadAt).toMatch(/\S/);
    evidence.phases.push({ name: 'draftRestoredAfterTemplate', observed: evidence.finalReadAt, source: 'finalRead' });
  }
  expect(evidence.phases.map(p => p.name)).toEqual(expected);
}

function recordedFlowFixture() {
  const script = importScript(readFileSync(join(root, maintainedScript), 'utf8'));
  const ids = script.steps.flatMap(group => group.children!.map(step => step.id));
  const result: RunResultWithTrace = {
    ok: true, runId: 'offline-receipt', progress: Object.fromEntries(ids.map(id => [id, 'pass' as const])),
    trace: {
      counts: Object.fromEntries(ids.map(id => [id, 1])), omitted: Math.max(0, ids.length - 100),
      events: ids.slice(-100).map(stepId => ({ stepId, status: 'pass' })),
    },
  };
  const evidence = {
    executionCalls: 1, result, phases: workBuddyPhases.map(([name]) => ({ name, observed: 'offline' })),
    after: { home: true, scheduleTab: true, brandVersion: true, emptyDefaultDraft: true }, finalReadAt: 'offline-end',
  };
  return { script, evidence };
}

it('整稿回执必须来自一次调用，保留的顺序和次数须能核实取消，不因成功标志或恢复首页而放行', () => {
  const { script, evidence } = recordedFlowFixture();
  expectFlowCompletion(script, evidence);
  const { result } = evidence;
  const { trace } = result;
  expect(Object.keys(trace.counts)).toHaveLength(111);
  expect(trace.omitted).toBe(11);
  expect(trace.events).toHaveLength(100);
  // Task cleanup falls outside the retained trace. Only its counts and script order are observable.
  expect(trace.counts).toMatchObject({ 'confirm-own-task-search': 1, 'clear-search': 1 });
  expect(trace.events.some(event => event.stepId === 'confirm-own-task-search')).toBe(false);
  for (const chain of [
    ['close-pdfkit-details', 'confirm-own-skill-search', 'clear-skills-search'],
    ['team-close-details', 'team-confirm-own-query', 'team-clear-search'],
  ]) {
    const closed = trace.events.findIndex(event => event.stepId === chain[0]);
    expect(closed).toBeGreaterThanOrEqual(0);
    expect(trace.events.slice(closed, closed + chain.length).map(event => event.stepId)).toEqual(chain);
  }
  expect.soft(() => expectFlowCompletion(script, { ...evidence, executionCalls: 2 })).toThrow();
  expect.soft(() => expectFlowCompletion(script, { ...evidence, result: { ok: true } })).toThrow();
  for (const changed of [
    { ...trace, counts: { ...trace.counts, 'confirm-own-task-search': 0 } },
    { ...trace, events: trace.events.filter(event => event.stepId !== 'confirm-own-skill-search') },
    { ...trace, events: trace.events.filter(event => event.stepId !== 'team-confirm-own-query') },
    { ...trace, events: trace.events.filter(event => event.stepId !== 'weekly-cancel') },
    { ...trace, counts: { ...trace.counts, 'weekly-cancel': 2 } },
    { ...trace, events: trace.events.slice(1), omitted: trace.omitted + 1 },
    { ...trace, events: [...trace.events].reverse() },
  ]) {
    const invalid = { ...evidence, result: { ...result, trace: changed } };
    expect.soft(() => expectFlowCompletion(script, invalid)).toThrow();
  }
});

it('独立收尾读数仅可确认最后的空稿，不能填补取消后列表或更早阶段', () => {
  const { script, evidence } = recordedFlowFixture();
  const partial = { ...evidence, phases: evidence.phases.slice(0, -1) };
  expect(() => expectFlowCompletion(script, {
    ...partial, after: { ...partial.after, emptyDefaultDraft: false },
  })).toThrow();
  for (const missing of ['scheduleListAfterCancel', 'weeklyTemplateForm']) {
    const phases = evidence.phases.filter(phase => phase.name !== missing);
    expect(() => expectFlowCompletion(script, { ...evidence, phases })).toThrow();
  }
  expectFlowCompletion(script, partial);
  expect(partial.phases.at(-1)).toMatchObject({ name: 'draftRestoredAfterTemplate', source: 'finalRead' });
});

it('维护稿保留前五个回归业务，并在第六组预览每周工作周报模板后取消', () => {
  expectSixBusinessGroups(importScript(readFileSync(join(root, maintainedScript), 'utf8')));
});

it('周报取消检查拒绝把创建按钮作为额外候选', () => {
  const original = importScript(readFileSync(join(root, maintainedScript), 'utf8'));
  const group = onlyBusinessGroup(original, 'preview-weekly-report-template').steps[0];
  expectWeeklyCancelPath(group);
  const cancel = group.children!.find(step => step.id === 'weekly-cancel')!;
  const originalPath = cancel.locator!.xpath!;
  for (const fallback of [
    "//button[normalize-space(.)='创建']",
    "//button[normalize-space(.)='创建' and not(//button[normalize-space(.)='取消'])]",
  ]) {
    cancel.locator = { xpath: originalPath + ' | ' + fallback };
    expect.soft(() => expectWeeklyCancelPath(group), fallback).toThrow();
  }
});

it('定时任务清除操作必须限定工作区并精确匹配清除', () => {
  const original = importScript(readFileSync(join(root, maintainedScript), 'utf8'));
  const group = onlyBusinessGroup(original, scheduledGroup).steps[0];
  expectApprovedActions(group);
  for (const key of ['css', 'textExact'] as const) {
    const changed = structuredClone(group);
    delete changed.children!.find(step => step.id === 'clear-search')!.locator![key];
    expect.soft(() => expectApprovedActions(changed), key).toThrow();
  }
});

it('前五组在执行前拒绝额外发送、嵌套写入和操作改投', () => {
  const original = importScript(readFileSync(join(root, maintainedScript), 'utf8'));
  const send: Step = { id: 'unexpected', type: 'click', source: 'agent', locator: { role: 'button', name: '发送' } };
  for (let index = 0; index < 5; index++) {
    const reject = (reason: string, edit: (steps: Step[]) => void) => {
      const altered = structuredClone(original);
      const group = altered.steps[index];
      edit(group.children!);
      expect.soft(() => expectSixBusinessGroups(altered), group.id + ' ' + reason).toThrow();
    };
    reject('额外发送', steps => steps.push(send));
    reject('替换非关键检查', steps => {
      const index = steps.map(s => s.type === 'waitUntil' || s.type === 'assert').lastIndexOf(true);
      steps[index] = { ...send, id: steps[index].id };
    });
    reject('嵌套写入', steps => steps.push({
      id: 'nested', type: 'wait', source: 'agent', control: { kind: 'sequence' }, children: [send],
    }));
    reject('改投到其他窗口', steps => { steps.find(s => s.type === 'click')!.target = 'other-window'; });
    reject('相同编号改点发送', steps => { steps.find(s => s.type === 'click')!.locator = send.locator; });
    reject('颠倒动作顺序', steps => {
      const [a, b] = steps.flatMap((step, i) => step.type === 'click' ? [i] : []);
      [steps[a], steps[b]] = [steps[b], steps[a]];
    });
    if (original.steps[index].children!.some(step => step.type === 'fill')) {
      reject('相同编号改写其他输入框', steps => { steps.find(s => s.type === 'fill')!.locator = { css: 'textarea' }; });
      reject('改写填入内容', steps => { steps.find(step => step.type === 'fill')!.params!.value = '另一个查询'; });
    }
  }
});

it.each([
  ['require-task-home', 'enter-unmatched-query', 'clear-search'],
  ['confirm-own-task-search', 'confirm-own-skill-search', 'clear-skills-search'],
  ['start-composer', 'open-pdfkit-details', 'close-pdfkit-details'],
  ['team-initial-search-empty', 'team-open-automotive-team', 'team-clear-search'],
  ['team-confirm-own-query', 'team-search-automotive', 'team-close-details'],
  ['mode-require-empty-draft', 'mode-enable-ask', 'mode-disable-ask'],
  ['draft-skill-blank', 'draft-skill-attach', 'draft-skill-remove'],
  ['weekly-empty', 'weekly-preview', 'weekly-cancel'],
])('保留步骤编号也不能用空等待替代 %s 及对应操作和恢复', (guard, action, restore) => {
  const script = importScript(readFileSync(join(root, maintainedScript), 'utf8'));
  for (const id of [guard, action, restore]) {
    const altered = structuredClone(script);
    const group = altered.steps.find(item => item.children?.some(step => step.id === id));
    expect(group, '维护稿缺少业务步骤 ' + id).toBeDefined();
    const index = group!.children!.findIndex(step => step.id === id);
    group!.children![index] = { id, type: 'wait', source: 'agent', params: { durationMs: 0 } };
    expect.soft(() => expectSixBusinessGroups(altered), id).toThrow();
  }
});

it('周报预览执行前拒绝新增动作、嵌套写入、同编号改点和调换操作次序', () => {
  const original = importScript(readFileSync(join(root, maintainedScript), 'utf8'));
  const reject = (change: (steps: Step[]) => void) => {
    const altered = structuredClone(original);
    change(altered.steps.at(-1)!.children!);
    expect.soft(() => expectSixBusinessGroups(altered)).toThrow();
  };
  const create: Step = { id: 'unexpected', type: 'click', source: 'agent', locator: { role: 'button', name: '创建' } };
  const extras: Step[] = [
    create, { id: 'unexpected-eval', type: 'eval', source: 'agent', params: { code: 'window.createTask()' } },
    { id: 'nested', type: 'assert', source: 'agent', control: { kind: 'sequence' }, children: [create] },
  ];
  for (const extra of extras) reject(steps => steps.splice(steps.findIndex(s => s.id === 'weekly-cancel'), 0, extra));
  reject(steps => { steps.find(s => s.id === 'weekly-preview')!.locator = create.locator; });
  reject(steps => { steps.find(s => s.id === 'weekly-cancel')!.target = 'another-window'; });
  reject(steps => {
    steps.find(s => s.id === 'weekly-cancel')!.locator = { xpath: "//*[@role='dialog']//button[normalize-space(.)='取消']" };
  });
  reject(steps => {
    const a = steps.findIndex(s => s.id === 'weekly-new-menu'), b = steps.findIndex(s => s.id === 'weekly-templates');
    [steps[a], steps[b]] = [steps[b], steps[a]];
  });
});

it('从维护稿只选定时任务业务组，缺少该组时停止', () => {
  const script = importScript(readFileSync(join(root, maintainedScript), 'utf8'));
  expect(script).toMatchObject({ schema: 'electron-auto-test/step/v2', app: { name: 'WorkBuddy' } });
  const withoutScheduled = { ...script, steps: script.steps.filter(step => step.id !== scheduledGroup) };
  expect(() => onlyBusinessGroup(withoutScheduled, scheduledGroup)).toThrow(scheduledGroup);
  const regression = onlyBusinessGroup(script, scheduledGroup);
  expect(regression.steps.map(step => step.id)).toEqual(['search-scheduled-tasks']);
  const tasks = regression.steps[0].children!.map(step => step.id);
  expect(tasks).toHaveLength(12);
  const verified = tasks.indexOf('verify-no-match');
  expect(verified).toBeGreaterThanOrEqual(0);
  expect(tasks.slice(verified, verified + 3)).toEqual(['verify-no-match', 'confirm-own-task-search', 'clear-search']);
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

it('所有验收观察式须避开受限内核中不可只读执行的 DOM 调用', () => {
  const unsupported = /\.\s*(?:checkVisibility|createTreeWalker|matches|closest|getClientRects)\s*\(/;
  for (const [name, expression] of [...Object.entries(homeChecks), ...workBuddyPhases]) {
    expect(expression, name).not.toMatch(unsupported);
  }
});

const emptySlate = '<p><span data-slate-zero-width="z">&#xfeff;&#x200b;</span><span data-slate-string="true"></span></p>';
const taskHome = `<a>WorkBuddy 5.11.3</a><button role="tab" aria-selected="true">新建任务</button>
  <button role="tab">定时任务</button><button>创作文档</button><section>
  <div role="textbox" contenteditable="true" data-slate-editor="true">${emptySlate}</div>
  <button aria-label="更多操作" aria-expanded="false">更多操作</button>
  <button aria-label="发送" disabled>发送</button></section>`;

it('独立观察空稿只接受当前编辑区内唯一可见的更多操作和发送按钮', () => {
  const dom = independentDom(taskHome);
  try {
    for (const label of ['更多操作', '发送']) {
      const button = `<button aria-label="${label}"`;
      for (const [before, expected] of [
        [`${button} hidden></button>`, true],
        [`<div hidden>${button}></button></div>`, true],
        [`${button} aria-expanded="false" disabled></button>`, false],
      ] as const) {
        dom.window.document.body.innerHTML = taskHome.replace(button, before + button);
        expect.soft(dom.window.eval(emptyDefaultDraft), before).toBe(expected);
      }
    }
  } finally { dom.window.close(); }
});

it('编辑区缺少控件时不能向上借用侧栏按钮', () => {
  const dom = independentDom(taskHome);
  try {
    const doc = dom.window.document;
    for (const missing of [['更多操作'], ['发送'], ['更多操作', '发送']]) {
      doc.body.innerHTML = '<main>' + taskHome + '<aside></aside></main>';
      const sidebar = doc.querySelector('aside');
      for (const label of missing) sidebar.append(doc.querySelector(`section button[aria-label="${label}"]`));
      expect.soft(dom.window.eval(emptyDefaultDraft), missing.join(' ')).toBe(false);
    }
    doc.body.innerHTML = taskHome.replace('<section>', '<section><div>').replace('<button aria-label="更多操作"', '</div><div><button aria-label="更多操作"')
      .replace('</section>', '</div></section>');
    expect(dom.window.eval(emptyDefaultDraft)).toBe(true);
  } finally { dom.window.close(); }
});

it('默认空稿按单个可见状态标签核对模式，允许标签内部拆分', () => {
  const dom = independentDom('');
  try {
    const badge = (label: string) => `<span role="status">${label}</span>`;
    const check = (html: string) => {
      dom.window.document.body.innerHTML = html;
      return dom.window.eval(emptyDefaultDraft);
    };
    for (const [statuses, expected] of [
      [badge('<span>仅</span><span>问答</span>'), false],
      [badge('<span>计</span><span>划</span>'), false],
      [badge('<span>仅</span><span hidden>问答</span>'), true],
      [badge('仅') + badge('问答'), true],
      [badge('<span>仅问答</span><span>说明</span>'), true],
    ] as const) {
      expect.soft(check(taskHome.replace('</section>', statuses + '</section>')), statuses).toBe(expected);
      const nested = taskHome.replace('<section>', '<section><div>').replace('</section>', '</div>' + statuses + '</section>');
      expect.soft(check(nested), '工具栏外同一面板 ' + statuses).toBe(expected);
      expect.soft(check(nested.replace(statuses, '<aside>' + statuses + '</aside>')), '相邻侧栏 ' + statuses).toBe(true);
    }
  } finally { dom.window.close(); }
});

it('定时任务独立观察同时检查本次查询、当前结果区和清除后的空值', () => {
  const dom = independentDom('');
  try {
    const doc = dom.window.document;
    const query = 'atg-no-scheduled-task-41738';
    const field = '<input placeholder="搜索定时任务/记录">';
    for (const [phase, result, expected] of [
      ['scheduleEmpty', '没有匹配的定时任务', query],
      ['scheduleRestored', '已暂停', ''],
    ]) {
      const expression = workBuddyPhases.find(([name]) => name === phase)![1];
      const area = (fields: string) => `<main data-testid="automation-workspace">${fields}<p>${result}</p></main>`;
      for (const [html, value, ok] of [
        [area(field), expected, true],
        [area(field), phase === 'scheduleEmpty' ? '其他查询' : query, false],
        [area(field + field), expected, false],
        [area('<div hidden>' + field + '</div>' + field), expected, true],
        ['<aside>' + field + '</aside>' + area(field), phase === 'scheduleEmpty' ? '' : query, false],
      ] as const) {
        doc.body.innerHTML = html;
        const fields = [...doc.querySelectorAll('input')];
        fields[0].value = expected;
        fields.at(-1)!.value = value;
        expect.soft(dom.window.eval(expression), phase + ' ' + html + ' ' + value).toBe(ok);
        expect(fields.at(-1)!.value).toBe(value);
      }
    }
  } finally { dom.window.close(); }
});

it('独立观察专家团详情只接受当前可见的完整标题', () => {
  const dom = independentDom('');
  try {
    const expression = workBuddyPhases.find(([name]) => name === 'editorialTeamDetails')![1];
    const name = '汽车行业内容创作专家团';
    const read = (title: string, body = '') => {
      dom.window.document.body.innerHTML = `<div role="dialog">${title}
        <p>汽车主笔</p><b>内容质检官</b><p>比亚迪汉EV的深度评测图文文章</p>${body}</div>`;
      return dom.window.eval(expression);
    };
    expect(read(`<h2>${name}</h2>`)).toBe(true);
    expect.soft(read(`<div role="heading">${name}</div>`)).toBe(true);
    expect.soft(read(`<div>${name}</div>`)).toBe(true);
    expect.soft(read(`<div>${name}旧版</div>`)).toBe(false);
    expect.soft(read('<div>旧版团队</div>', `<p>${name}</p>`), '正文出现名称').toBe(false);
    expect.soft(read(`<div>${name}旧版</div>`, `<div>${name}</div>`), '说明中列出当前团队').toBe(false);
    expect.soft(read('<h2><span>汽车行业</span><span>内容创作专家团</span></h2>')).toBe(true);
    expect.soft(read(`<h2>${name}旧版</h2>`)).toBe(false);
    expect.soft(read(`<h2>${name}<span>旧版</span></h2>`, `<p>${name}</p>`)).toBe(false);
    expect.soft(read(`<h2 hidden>${name}</h2>`)).toBe(false);
  } finally { dom.window.close(); }
});

it('独立观察专家目录恢复时必须已关闭详情，查询与专家页签同时复原', () => {
  const dom = independentDom('');
  try {
    const expression = workBuddyPhases.find(([name]) => name === 'expertsRestored')![1];
    const directory = '<main><input placeholder="搜索专家"><div role="tablist">' +
      '<button role="tab" aria-selected="true">专家</button><button role="tab" aria-selected="false">专家团</button></div></main>';
    const details = '<div role="dialog"><h2>汽车行业内容创作专家团</h2><p>汽车主笔</p></div>';
    for (const [html, expected] of [
      [directory, true], [directory + details, false], [directory + '<div hidden>' + details + '</div>', true],
      [directory.replace('aria-selected="true"', 'aria-selected="false"'), false],
      [directory.replace('<input', '<input value="保留原查询"'), false],
    ] as const) {
      dom.window.document.body.innerHTML = html;
      expect.soft(dom.window.eval(expression), html).toBe(expected);
    }
  } finally { dom.window.close(); }
});

it('独立观察模式切换不能借用相邻工具区展开的菜单', () => {
  const dom = independentDom('');
  try {
    const opened = taskHome.replace('aria-expanded="false"', 'aria-expanded="true"');
    const unrelated = '<aside><button aria-expanded="true" aria-controls="other">其他工具</button>';
    for (const phase of ['modeEntry', 'modeInitiallyDefault', 'askModeSelected', 'modeRestoredToDefault']) {
      const expression = workBuddyPhases.find(([name]) => name === phase)![1];
      const ask = phase === 'askModeSelected';
      const menu = phase === 'modeEntry'
        ? '<div role="menu"><div role="menuitem">模式</div></div>'
        : `<div role="menu">当前为${ask ? '问答' : '默认'}模式<div role="menuitemcheckbox" aria-checked="${ask}">仅问答 Ask</div></div>`;
      const own = ask ? opened.replace('</section>', '<span role="status">仅问答</span></section>') : opened;
      const nearby = menu.replace('role="menu"', 'id="other" role="menu"');
      const bound = own.replace('aria-label="更多操作"', 'aria-label="更多操作" aria-controls="own"');
      const popup = menu.replace('role="menu"', 'id="own" role="menu"');
      for (const [html, expected, reason] of [
        [own.replace('</section>', menu + '</section>'), true, '编辑区内菜单'],
        [own + menu, true, '单独挂在文档根部的弹出层'],
        [own + '<aside>' + menu + '</aside>', false, '侧栏未绑定的菜单'],
        [bound + popup, true, '明确绑定的外置菜单'],
        [bound.replace('</section>', menu + '</section>') + '<div role="menu" id="own">其他操作</div>',
          false, '明确控制另一菜单时同区无绑定菜单不得代替'],
        [bound.replace('aria-expanded="true"', 'aria-expanded="false"') + popup, false, '编辑区已收起'],
        [own + unrelated + nearby + '</aside>', false, '由其他按钮展开'],
        [bound + unrelated + nearby + '</aside>', false, '目标缺失但另一菜单展开'],
        [bound + popup + unrelated + nearby + '</aside>', true, '两个区域各有自己的菜单'],
      ] as const) {
        dom.window.document.body.innerHTML = html;
        expect.soft(dom.window.eval(expression), phase + ' ' + reason).toBe(expected);
      }
      if (phase !== 'modeEntry') {
        const entry = '<div role="menu" id="own"><div role="menuitem" aria-controls="mode-pick" aria-expanded="true">模式</div></div>';
        const submenu = menu.replace('role="menu"', 'id="mode-pick" role="menu"');
        dom.window.document.body.innerHTML = bound + entry + submenu;
        expect.soft(dom.window.eval(expression), phase + ' 子菜单经模式项归属编辑区').toBe(true);
        dom.window.document.body.innerHTML = bound + entry.replace('aria-expanded="true"', 'aria-expanded="false"') + submenu;
        expect.soft(dom.window.eval(expression), phase + ' 模式项已收起').toBe(false);
      }
    }
  } finally { dom.window.close(); }
});

it('独立观察任务列表时不跨不同单元格拼接周期和标题', () => {
  const dom = independentDom('<main data-testid="automation-workspace"><span>全部 (12)</span><span>已暂停 (3)</span>' +
    '<div role="row"></div></main>');
  try {
    for (const key of ['scheduleListBeforeTemplate', 'scheduleListAfterCancel']) {
      const expression = workBuddyPhases.find(([name]) => name === key)![1];
      const row = dom.window.document.querySelector('[role=row]');
      for (const role of ['cell', 'gridcell']) {
        const cells = (period: string, name: string) => `<div role="${role}">${period}</div><div role="${role}">${name}</div>`;
        row.innerHTML = cells('每周', '<span>工作周报</span>');
        expect.soft(dom.window.eval(expression), key + role).toBe(true);
        row.innerHTML = cells('每周', '<span>每周</span><span>工作周报</span>');
        expect.soft(dom.window.eval(expression), key + role).toBe(false);
        const status = '<span role="status">已暂停</span>';
        for (const title of [
          '<span>每周工作周报</span>' + status,
          '<span>每周</span><span>工作周报</span><small>已暂停</small>',
          '<span>每周工作周报</span><span>已暂停</span>',
          '<span>每周工作周报</span><span>运行中</span>',
          status + '<span>每周工作周报</span>',
        ]) {
          row.innerHTML = cells('每周', title);
          expect.soft(dom.window.eval(expression), key + role + title).toBe(false);
        }
        for (const near of [
          '<span>每周</span><span>工作周报</span><span>旧版</span>',
          '<span>每周工作周报</span><span>旧版</span>',
          '<span>旧版</span><span>每周工作周报</span>',
          '<span>每周</span>' + status + '<span>工作周报</span>',
          '<span>每周工作周报</span><span>旧版</span>' + status,
          '<span>每周工作周报已暂停</span>',
          '<span>每周工作周报运行中</span>',
        ]) {
          row.innerHTML = cells('每周', near);
          expect.soft(dom.window.eval(expression), key + role + near).toBe(true);
        }
      }
      row.innerHTML = '';
      const table = dom.window.document.createElement('table');
      row.after(table);
      table.innerHTML = '<tr><td>每周</td><td>工作周报</td></tr>';
      expect.soft(dom.window.eval(expression), key + ' 不同列').toBe(true);
      table.innerHTML = '<tr><td>每周</td><td><span>每周</span><span>工作周报</span></td></tr>';
      expect.soft(dom.window.eval(expression), key + ' 同一列').toBe(false);
      table.innerHTML = '<tr><td><span>每周</span><span>工作周报</span><span role="status">已暂停</span></td></tr>';
      expect.soft(dom.window.eval(expression), key + ' 同一列独立状态').toBe(false);
      table.remove();
    }
  } finally { dom.window.close(); }
});

it('独立观察周报表单时备注字段不能替代任务内容', () => {
  const { prompt, editor, form } = weeklyFormFixture();
  const dom = independentDom('');
  try {
    const expression = workBuddyPhases.find(([name]) => name === 'weeklyTemplateForm')![1];
    const body = `<textarea id="memo">${prompt}</textarea>`;
    for (const [label, expected] of [['任务内容', true], ['备注', false]] as const) {
      for (const field of [
        `<label for="memo">${label}</label>` + body,
        `<label>${label}${body}</label>`,
        `<span id="caption">${label}</span>` + body.replace('<textarea', '<textarea aria-labelledby="caption"'),
      ]) {
        dom.window.document.body.innerHTML = form.replace(editor, field);
        expect.soft(dom.window.eval(expression), field).toBe(expected);
      }
    }
    dom.window.document.body.innerHTML = form.replace(editor, '<label for="memo">备注</label>' +
      body.replace('<textarea', '<textarea aria-label="任务内容"'));
    expect.soft(dom.window.eval(expression), '绑定标签与可访问名称冲突').toBe(false);
  } finally { dom.window.close(); }
});

it('六条原稿空白保护只忽略真正的 Slate 占位，false 标记内的草稿不能丢失', () => {
  const script = importScript(readFileSync(join(root, maintainedScript), 'utf8'));
  const steps = script.steps.flatMap(group => group.children ?? []);
  const dom = independentDom(taskHome);
  try {
    const editor = dom.window.document.querySelector('[data-slate-editor]');
    for (const id of ['mode-require-empty-draft', 'mode-verify-empty-draft', 'draft-skill-blank',
      'draft-skill-restored', 'weekly-empty', 'weekly-empty-restored']) {
      const step = steps.find(s => s.id === id)!;
      const check = step.type === 'assert' ? step.expect : step.params?.assertion;
      expect(check, id).toMatchObject({ kind: 'expr', value: expect.stringMatching(/\S/) });
      for (const placeholder of [true, false]) {
        editor.innerHTML = `<span data-slate-placeholder="${placeholder}">待核对的文字</span>`;
        const before = editor.outerHTML;
        expect.soft(dom.window.eval(check!.value!), id + ' ' + placeholder).toBe(placeholder);
        expect(editor.outerHTML).toBe(before);
      }
    }
  } finally { dom.window.close(); }
});

it('无占位的 Slate 空稿也须独立确认，普通空框、其他文本、组件及未恢复的模式均不能通过', () => {
  const dom = independentDom(taskHome);
  try {
    const read = (html: string) => {
      dom.window.document.body.innerHTML = html;
      return dom.window.eval(emptyDefaultDraft);
    };
    expect(read(taskHome)).toBe(true);
    for (const html of [
      taskHome.replace('data-slate-editor="true"', '').replace(emptySlate, ''),
      taskHome.replace(emptySlate, emptySlate + '<span>未发草稿</span>'),
      taskHome.replace(emptySlate, '<span data-slate-placeholder="false">未发草稿</span>'),
      taskHome.replace(emptySlate, emptySlate + '<span data-slate-void="true"></span>'),
      taskHome.replace(emptySlate, emptySlate + '<span contenteditable="false"><img alt="附件"></span>'),
      taskHome.replace(' disabled', ''), taskHome.replace('aria-expanded="false"', 'aria-expanded="true"'),
      taskHome.replace('</section>', '<span role="status">仅问答</span></section>'),
      taskHome.replace('<section>', '<section style="opacity:0">'),
    ]) expect(read(html), html).toBe(false);
  } finally { dom.window.close(); }
});

const observerElectron = process.env.ATG_RENDERED_TEXT_ELECTRON ?? process.env.INDEPENDENT_ORDER_ELECTRON;
describe.runIf(!!observerElectron)('隔离 Electron 经 MCP 受限求值独立核对任务首页', () => {
  const session = useOrderSession({
    executablePath: observerElectron!, fixture: join(root, 'test/helpers/independent-order-main.cjs'),
  });
  const read = (value: string) => session.call('assert.run', { kind: 'expr', value });
  it('无占位空稿通过，真实文字使观察结果变假且草稿不变', async () => {
    await session.page.setContent(taskHome);
    for (const expression of [...Object.values(homeChecks), emptyDefaultDraft]) {
      expect(await read(expression)).toMatchObject({ passed: true });
    }
    const editor = session.page.locator('[data-slate-editor]');
    await editor.evaluate(field => field.append('未发草稿'));
    const original = await editor.innerHTML();
    expect(await read(emptyDefaultDraft)).toMatchObject({ passed: false });
    // A rejected expression can also report passed:false. Its negation must actually succeed.
    expect(await read(`!(${emptyDefaultDraft})`)).toMatchObject({ passed: true });
    expect(await editor.innerHTML()).toBe(original);
  }, 30_000);

  it('周报表单的显式标题和唯一未命名标题可核实，同值备注不能替代标题', async () => {
    const expression = workBuddyPhases.find(([key]) => key === 'weeklyTemplateForm')![1];
    const { form, name, title, note, labeled } = weeklyFormFixture();
    for (const [fields, expected] of [
      [name, true], [title + note, true], [labeled('任务标题') + note, true],
      [`<div aria-disabled="true"><span>${title}</span></div>`, false],
      [note, false], [labeled('备注'), false], [title.replace('每周工作周报', '另一个任务') + note, false],
      ['<span id="memo">备注</span>' + name.replace('<input', '<input aria-labelledby="memo"'), false],
    ] as const) {
      await session.page.setContent(form.replace(name, fields));
      const state = () => session.page.locator('[role=dialog]').evaluate(dialog => ({
        markup: dialog.innerHTML, values: Array.from(dialog.querySelectorAll('input'), field => field.value),
      }));
      const before = await state();
      expect(await read(expression), fields).toMatchObject({ passed: expected });
      if (!expected) expect(await read(`!(${expression})`), fields).toMatchObject({ passed: true });
      expect(await state(), fields).toEqual(before);
    }
  }, 30_000);
});

it('第五组须观察草稿内的 PDF 技能组件、可发送状态，及移除后恢复的空白默认草稿', () => {
  const dom = independentDom(`<button role="tab" aria-selected="true">新建任务</button>
    <section><div role="textbox" contenteditable="true"></div>
      <button aria-label="更多操作" aria-expanded="false"></button><button aria-label="发送"></button></section>
    <div role="menuitem">workbuddy-pdf</div>`);
  try {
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

it('预览前和返回后只核对当前可见列表，同名周报标题拆成多段也须拒绝', () => {
  const dom = independentDom('<main data-testid="automation-workspace"><span>全部 (12)</span><span>已暂停 (3)</span>' +
    '<div role="row"><span>每周工作周报</span></div></main>');
  try {
    const row = dom.window.document.querySelector('[role=row]');
    for (const key of ['scheduleListBeforeTemplate', 'scheduleListAfterCancel']) {
      const expression = workBuddyPhases.find(([name]) => name === key)![1];
      for (const title of ['<span>每周工作周报</span>', '<span>每周</span><span>工作周报</span>']) {
        row.hidden = false;
        row.innerHTML = title + '<small>已暂停</small>';
        expect.soft(dom.window.eval(expression), key + title).toBe(false);
      }
      row.innerHTML = '<span>每周</span><span hidden>工作周报</span>';
      expect(dom.window.eval(expression), key).toBe(true);
      row.innerHTML = '<span>每周工作周报</span>';
      row.hidden = true;
      expect(dom.window.eval(expression), key).toBe(true);
    }
  } finally { dom.window.close(); }
});

function weeklyFormFixture() {
  const prompt = '梳理本周仓库中的 PR 与 Issue 情况，整理主要进展、关键变更和待关注事项。';
  const name = '<input value="每周工作周报">';
  const search = '<input type="text" role="searchbox" placeholder="搜索任务" value="每周工作周报">';
  const editor = `<div role="textbox" contenteditable="true">${prompt}</div>`;
  const repeat = '<button>重复：<span>每周 周五</span></button>';
  const time = '<button>时间：<span>17:00</span></button>';
  const form = `<section role="dialog"><h2>新建定时任务</h2>${name}${editor}${repeat}${time}</section>`;
  const title = name.replace('<input', '<input aria-label="任务名称"');
  const note = name.replace('<input', '<input aria-label="备注"');
  const labeled = (label: string) => `<label for="entry"><span>${label}</span></label>${name.replace('<input', '<input id="entry"')}`;
  return { prompt, name, search, editor, repeat, time, form, title, note, labeled };
}

it('周报预填须来自可见对话框内的实际编辑值、已选周期和时间', () => {
  const { prompt, name, search, editor, repeat, time, form, title, note, labeled } = weeklyFormFixture();
  const decoy = `<div role="button">每周工作周报 ${prompt} 重复：每周 周五 时间：17:00</div>`;
  const dom = independentDom(decoy);
  try {
    const phase = workBuddyPhases.find(([key]) => key === 'weeklyTemplateForm');
    expect(phase, '需要单独观察模板编辑表单').toBeDefined();
    const observes = (html: string) => {
      dom.window.document.body.innerHTML = decoy + html;
      return dom.window.eval(phase![1]);
    };
    expect(observes(form)).toBe(true);
    for (const field of [name, title]) {
      for (const disabled of [false, true]) {
        const wrapped = `<div aria-disabled="${disabled}"><span>${field}</span></div>`;
        expect.soft(observes(form.replace(name, wrapped)), wrapped).toBe(!disabled);
      }
    }
    for (const fields of [title, title + note, labeled('任务标题') + note]) {
      expect.soft(observes(form.replace(name, fields)), fields).toBe(true);
    }
    for (const fields of [
      note, labeled('备注'), `<label>备注${name}</label>`,
      '<span id="memo">备注</span>' + name.replace('<input', '<input aria-labelledby="memo"'),
      title.replace('每周工作周报', '另一个任务') + note,
      title + title, labeled('备注').replace('<input', '<input aria-label="任务名称"'),
    ]) expect.soft(observes(form.replace(name, fields)), fields).toBe(false);
    const body = editor.replace('<div', '<div aria-label="任务内容"');
    const remarks = `<textarea aria-label="备注">${prompt}</textarea>`;
    const wrong = body.replace(prompt, '另一个任务');
    expect.soft(observes(form.replace(editor, body + remarks)), '同值备注不影响明确绑定的正确正文').toBe(true);
    expect.soft(observes(form.replace(editor, body.replace(prompt, `<p><span>${prompt}</span></p>`)))).toBe(true);
    for (const fields of [
      wrong + remarks, remarks, body.replace('任务内容', '备注'), body + wrong, editor + editor,
      wrong.replace('另一个任务', `<span role="textbox" aria-label="备注">${prompt}</span>`),
    ]) expect.soft(observes(form.replace(editor, fields)), fields).toBe(false);
    expect.soft(observes(form.replace(name, name + search)), '搜索值不属于标题字段').toBe(true);
    expect(observes(form.replace(repeat, repeat + '<button hidden>重复：每周 周一</button>'))).toBe(true);
    for (const conflicting of [
      form.replace(name, '<input aria-label="任务名称" value="另一个任务">' + search),
      form.replace(repeat, repeat + '<button>重复：每周 周一</button>'),
      form.replace(time, time + '<button>时间：07:00</button>'),
    ]) expect.soft(observes(conflicting), conflicting).toBe(false);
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

describe.runIf(!!process.env.ATG_CHROME_PATH)('Chrome 公开详情', () => {
  let launch: Promise<Browser> | undefined;
  let page: Page;
  beforeAll(async () => {
    // Leave time for Playwright to stop a failed launch before Vitest's hook deadline.
    launch = chromium.launch({ executablePath: process.env.ATG_CHROME_PATH, timeout: 8_000 });
    try { await launch; }
    catch (error) { launch = undefined; throw error; }
  });
  beforeAll(async () => {
    const browser = await launch!;
    page = await browser.newPage();
  });
  afterAll(async () => {
    // Retain the pending launch across hook timeouts and close even when newPage fails.
    const browser = await launch;
    await browser?.close();
  });
  it('公开详情须对用户可见，透明容器或其内部透明的关键文字均不能通过', async () => {
    const condition = workBuddyPhases.find(([name]) => name === 'editorialTeamDetails')![1];
    await page.setContent('<main><div role="dialog"><h2>汽车行业内容创作专家团</h2><p>汽车主笔</p>' +
      '<b>内容质检官</b><p>比亚迪汉EV的深度评测图文文章</p></div></main>');
    expect(await page.evaluate(condition)).toBe(true);
    for (const selector of ['main', 'h2', 'b']) {
      const style = await page.addStyleTag({ content: selector + ' { opacity: 0; }' });
      expect.soft(await page.evaluate(condition), selector).toBe(false);
      await style.evaluate(el => el.parentNode?.removeChild(el));
    }
  });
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

function expectOpenMenuRefusal(result: RunResult) {
  const id = 'menu-initially-absent';
  expect(result).toMatchObject({ ok: false, failedStepId: id });
  expect(isUnmetWait(result.error, 'exists', id)).toBe(true);
  expect(result.error).toContain('未找到节点（locator=' + JSON.stringify({ xpath: `//body[not(.${composerMenu})]` }) + '）');
}

it('已展开菜单只接受菜单缺席检查未匹配，连接中断不能通过', () => {
  const id = 'menu-initially-absent';
  const timeout = 'waitUntil 超时（5000ms，轮询 21 次）: exists；期望 null，最后一次未匹配原因：';
  const missing = timeout + '未找到节点（locator=' + JSON.stringify({ xpath: `//body[not(.${composerMenu})]` }) + '）';
  const refusal = (error: string) => expectOpenMenuRefusal({ ok: false, failedStepId: id, error });
  expect(() => refusal('step ' + id + ' failed: ' + missing + '；原因：' + missing)).not.toThrow();
  for (const error of ['waitUntil 超时，exists，连接已断开', timeout + '连接已断开',
    'step ' + id + ' failed: ' + timeout + '连接已断开；原因：' + missing,
    'step ' + id + ' failed: ' + missing + '；原因：' + missing.replace('添加文件', '其他菜单'),
    missing + '；原因：连接已断开', timeout + '节点存在但不可见']) {
    expect.soft(() => refusal(error), error).toThrow();
  }
});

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
    if (groupId === scheduledGroup) expectApprovedActions(script.steps[0]);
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
      started: '', finished: '', elapsedMs: 0, result: undefined as RunResultWithTrace | undefined,
      scope: '仅核对本次执行器记录、独立界面读数和当前可见任务行。省略事件只核对次数与状态，未核实筛选条件、任务总数或持久化结果。',
      flowVerified: false, finalReadAt: '',
      phases: [] as { name: string; observed: string }[], observerError: undefined as string | undefined,
      finalReadError: undefined as string | undefined,
      after: {} as Record<string, boolean>, observerStopped: false, actorStopped: false,
    };
    recordActorStop = stopped => { evidence.actorStopped = stopped; };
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
        evidence.result = await execute<RunResultWithTrace>('actions.execute_steps', { script, includeTrace: true });
      } finally {
        evidence.finished = new Date().toISOString();
        evidence.elapsedMs = Date.parse(evidence.finished) - Date.parse(evidence.started);
        clearTimeout(deadline);
        stop.abort();
        await observed;
        try {
          evidence.after = await homeVerified();
          evidence.finalReadAt = new Date().toISOString();
        }
        catch (e) { evidence.finalReadError = e instanceof Error ? e.message : String(e); }
      }
      expectFlowCompletion(script, evidence);
      evidence.flowVerified = true;
    } finally {
      stop.abort();
      await observed;
      try {
        if (owned) evidence.observerStopped = (await watch<{ stopped: boolean }>('workbench.stop')).stopped;
      } finally {
        await observer.close();
      }
      if (owned) expect(evidence.observerStopped).toBe(true);
    }
  }, 660_000);

  it.skipIf(embedded)('快照和非空白 PNG 对应同一 WorkBuddy 主窗口', async () => {
    await home();
    const dir = mkdtempSync(join(tmpdir(), 'workbuddy-main-'));
    const owner = lstatSync(dir, { bigint: true });
    const savePath = join(dir, 'window.png');
    try {
      const shot = await call<{ pngBase64: string; byteLength: number; savePath: string }>('page.screenshot', { targetId: main.id, savePath });
      expect(shot.savePath).toBe(savePath);
      const bytes = Buffer.from(shot.pngBase64, 'base64');
      expect(shot.byteLength).toBe(bytes.length);
      expectWindowScreenshot(bytes, savePath);
    } finally {
      const current = lstatSync(dir, { bigint: true });
      if (!current.isDirectory() || current.dev !== owner.dev || current.ino !== owner.ino) {
        throw new Error(`截图临时目录已被替换，保留现场 ${dir}`);
      }
      const file = lstatSync(savePath, { throwIfNoEntry: false });
      if (file && !file.isFile()) throw new Error(`截图路径已不是普通文件，保留现场 ${savePath}`);
      if (file) unlinkSync(savePath);
      rmdirSync(dir);
    }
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
      expectOpenMenuRefusal(result);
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
