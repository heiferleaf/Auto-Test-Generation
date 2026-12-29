import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import { runAssertion } from '../src/executor/assert';
import type { Script, Step } from '../src/types/step';
import { temporaryReports } from './helpers/temporary-reports';
import { isUnmetWait, stepFailureDetail } from './helpers/workbuddy-flow-observer';

const caseId = 'WB-COMPOSER-497';
const directory = 'D:\\Office samples\\' + caseId;
const word = caseId + '-样本室月报.docx', slides = caseId + '-样本室月报.pptx';
const prompt = `请生成两份真实可打开的本地 Office 文件并列为本任务产物。请将 Word 文件“${word}”和 PPT 文件“${slides}”直接保存到这个专用测试目录：${directory}。` +
  `月报只使用以下合成数据：收样 12 件，已完成 9 件，待复核 3 件。Word 正文与 PPT 每页均写明代号 ${caseId}。` +
  'PPT 共三页，标题依次为“概况”“结果”“下一步”。两份文件均使用纯文字简版，无需配图、动画和逐页调整。请在会话的产物区给出两个文件。不要上传云端，不发送文件或公开分享链接。';

function generation(target: string) {
  const source = readFileSync(new URL('../examples/workbuddy-office-delivery.script.json', import.meta.url), 'utf8');
  const script: Script = JSON.parse(source, (key, value) => {
    if (typeof value === 'string') return value.replaceAll('{{CASE_ID}}', caseId)
      .replaceAll('{{OUTPUT_DIR}}', directory).replaceAll('{{HOST_TARGET_ID}}', target);
    // The local fixture renders synchronously, including its input handler.
    return key === 'timeoutMs' ? 0 : value;
  });
  script.steps = script.steps.filter(group => group.id === 'generate-report');
  expect(script.steps).toHaveLength(1);
  expect(script.steps[0].control?.kind).toBe('sequence');
  const steps = script.steps[0].children!;
  for (const step of steps) expect(step.target, step.id).toBe(target);
  expect(steps.filter(s => !['waitUntil', 'assert'].includes(s.type))).toMatchObject([
    { type: 'fill', id: 'write-material', params: { value: prompt } },
    { type: 'click', id: 'dispatch-once' },
  ]);
  return script;
}

const legacy = '<button>Select model: Hy4 flash</button>';
const legacyRole = '<div role="button" aria-label="Select model: Hy4 flash">模型</div>';
const otherRole = '<div role="button" aria-label="Select model: Hy4.1 flash plus">其它模型</div>';
const model = '<button aria-label="Select model: Hy4.1 flash">模型</button>';
const other = '<button aria-label="Select model: Hy4.1 flash plus">模型</button>';
const zero = '<span data-slate-zero-width="n">\uFEFF<br></span>';
const hint = '<span contenteditable="false" data-slate-placeholder="true">今天帮你做些什么？@ 添加上下文，/调用技能与指令</span>';
const empty = zero + hint;
const second = '<div id="second" role="textbox" contenteditable="true">保留第二份草稿</div>';
const anotherSend = '<button id="other" form="delivery" aria-label="发送">发送</button>';
const reference = '<span contenteditable="false" data-reference="another-document"></span>';
const attachment = '<span data-reference="attachment"></span>';
const artifact = `<button aria-label="${word}">预览</button>`;
type Change = { draft?: string; models?: string; extra?: string; disabled?: boolean };
type Setup = Change & { plain?: boolean; nested?: boolean };
type Evidence = {
  inputs: string[][]; buttons: [string, string, string, boolean][]; mutations: number; extraMutations: number;
  submissions: { form: string; target: string; model: string; text: string; trusted: boolean }[];
};
type Surface = HTMLElement & { evidence: Evidence };

function refusedAfterHover(error?: string) {
  const detail = stepFailureDetail(error, 'dispatch-once') ?? '';
  const [headline, ...frames] = detail.split(/\r?\n/);
  if (frames.some(line => !/^\s+at \S.*:\d+:\d+\)?$/.test(line) ||
    /Error|超时|timeout|timed? ?out|断开|；原因：/i.test(line))) return false;
  // The page driver can echo its locator failure twice. Never discard a second distinct cause.
  const prefix = 'CLICK: 无法确定点击对象，';
  const causes = headline.startsWith(prefix) ? headline.slice(prefix.length).split('；原因：') : [headline];
  if (causes.length > 2 || causes.some(cause => cause !== causes[0])) return false;
  const reason = causes[0].replace(/^(?:jsHandle\.evaluate|locator\.evaluateAll): Error: /, '').replace(/^CLICK: /, '');
  return /^(?:定位对象|定位所指的操作对象或含义|操作命令|可见文字)已(?:变化|改变)(?:，已取消点击|，未找到符合定位信息的可见控件)?$/.test(reason) ||
    /^未找到(?:匹配对象|符合定位信息的可见控件|在指定范围内同时符合条件的可见点击对象)$/.test(reason);
}

it('仅接受本次发送定位失效，拒绝混杂的语法错误、超时或其它步骤的失败', () => {
  const changed = 'locator.evaluateAll: Error: CLICK: 定位对象已变化，未找到符合定位信息的可见控件';
  const prefix = 'CLICK: 无法确定点击对象，' + changed + '；原因：';
  const frames = '\n    at eval (eval at evaluate (:311:30), <anonymous>:2:39)\n    at UtilityScript.evaluate (<anonymous>:313:16)';
  const refusal = prefix + changed + frames;
  expect(refusedAfterHover('step dispatch-once failed: ' + refusal)).toBe(true);
  expect(refusedAfterHover('jsHandle.evaluate: Error: CLICK: 定位所指的操作对象或含义已变化' + frames)).toBe(true);
  for (const fault of [
    'step write-material failed: ' + refusal, prefix + 'locator.evaluateAll: SyntaxError: invalid XPath',
    prefix + 'TimeoutError: waiting for locator', refusal + '\n连接断开', refusal + '；原因：超时',
    refusal + '\n    at eval (SyntaxError:1:2)', 'CLICK: 无法确定点击对象，语法错误；原因：' + changed,
  ]) expect(refusedAfterHover(fault), fault).toBe(false);
});

// Only a new headless profile and the debug port reported by that profile are used.
const executablePath = process.env.INDEPENDENT_CHROME_EXE ?? [
  process.env.ATG_CHROME_PATH, chromium.executablePath(), 'C:/Program Files/Google/Chrome/Application/chrome.exe',
].find(path => path && existsSync(path));

describe.runIf(executablePath)('Office 月报生成组在独立合成任务中只提交一次', () => {
  const profile = temporaryReports();
  const adapter = new PlaywrightCdpAdapter();
  let context: BrowserContext, page: Page, script: Script, steps: Step[];
  beforeAll(async () => {
    context = await chromium.launchPersistentContext(profile, {
      executablePath, headless: true, args: ['--remote-debugging-port=0'],
    });
    page = context.pages()[0];
    await page.setContent('<title>Office composer fixture</title>');
    const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    await adapter.connect({ port });
    const hosts = adapter.listTargets().filter(t => t.type === 'page' && t.title === 'Office composer fixture');
    expect(hosts).toHaveLength(1);
    adapter.selectTarget(hosts[0].id);
    script = generation(hosts[0].id);
    steps = script.steps[0].children!;
  }, 30_000);
  afterAll(async () => {
    try { await adapter.disconnect(); } finally { await context?.close(); }
  }, 20_000);

  async function show({ plain, nested, models = plain ? legacy : model, draft = plain ? '' : empty,
    extra = '', disabled = true }: Setup) {
    await page.mouse.move(1200, 700);
    const editor = `<div id="task" contenteditable="true" role="textbox"${plain ? '' : ' data-slate-editor="true"'}>${draft}</div>`;
    await page.setContent(`<title>Office composer fixture</title><style>[role=textbox]{min-height:2em}</style>
      <main><input id="note" value="已有备注"><button>选择分组</button><div id="models">${models}</div>
      <section id="draft">${nested ? `<div contenteditable="true">保留外层草稿${editor}</div>` : editor}</section>
      <form id="delivery"><button id="send" aria-label="发送" ${disabled ? 'disabled' : ''}>发送</button></form>
      <button id="contacts">发送给联系人</button><div id="extra">${extra}</div></main>`);
    await page.evaluate(() => {
      const main = document.querySelector('main') as Surface;
      const task = document.getElementById('task')!;
      const send = document.getElementById('send') as HTMLButtonElement;
      const record: Evidence = main.evidence = {
        inputs: [], buttons: [], mutations: 0, extraMutations: 0, submissions: [],
      };
      document.getElementById('note')!.focus();
      new MutationObserver(items => { record.mutations += items.length; })
        .observe(document.getElementById('draft')!, { subtree: true, childList: true, characterData: true });
      new MutationObserver(items => { record.extraMutations += items.length; })
        .observe(document.getElementById('extra')!, { subtree: true, childList: true, characterData: true });
      // Native form submission is independent of the pointer and click trace.
      document.addEventListener('submit', event => {
        event.preventDefault();
        const selected = document.querySelector('#models :is(button, [role=button])');
        record.submissions.push({
          form: (event.target as HTMLFormElement).id,
          target: event.submitter?.id ?? '', model: selected?.getAttribute('aria-label') ?? selected?.textContent ?? '',
          text: task.textContent ?? '', trusted: event.isTrusted,
        });
      }, true);
      document.addEventListener('input', event => {
        const field = event.target as HTMLElement;
        if (field === task) {
          // Slate removes the tip when an edit arrives. Never substitute the expected request for the actual input.
          task.querySelector('[data-slate-placeholder]')?.remove();
          send.disabled = !task.textContent;
        }
        record.inputs.push([field.id, document.activeElement!.id, field.textContent ?? '']);
      }, true);
      for (const name of ['pointerdown', 'mousedown', 'click']) document.addEventListener(name, event => {
        const button = (event.target as Element).closest('button, [role=button]');
        if (button) record.buttons.push([name, button.id, task.textContent ?? '', event.isTrusted]);
      }, true);
    });
  }

  async function changeTask(change: Change) {
    await page.evaluate(next => {
      if (next.draft !== undefined) document.getElementById('task')!.innerHTML = next.draft;
      if (next.models !== undefined) document.getElementById('models')!.innerHTML = next.models;
      if (next.extra !== undefined) document.getElementById('extra')!.innerHTML = next.extra;
      if (next.disabled !== undefined) (document.getElementById('send') as HTMLButtonElement).disabled = next.disabled;
    }, change);
  }

  function observe() {
    return page.evaluate(() => ({
      ...(document.querySelector('main') as Surface).evidence,
      note: (document.getElementById('note') as HTMLInputElement).value,
      draft: document.getElementById('draft')!.innerHTML,
      extra: document.getElementById('extra')!.innerHTML,
    }));
  }

  // A disconnected renderer, thrown expression or failed input is not a successful refusal.
  async function refused(stage: 'write' | 'send') {
    const result = await runCli({ adapter, script });
    const index = steps.findIndex(s => s.id === result.failedStepId);
    const write = steps.findIndex(s => s.type === 'fill');
    const send = steps.findIndex(s => s.type === 'click');
    expect(result.ok, result.error).toBe(false);
    expect(index, result.error).toBeGreaterThan(stage === 'write' ? -1 : write);
    expect(index, result.error).toBeLessThan(stage === 'write' ? write : send);
    const step = steps[index];
    if (step.type === 'assert') {
      expect(result.error).toBe(`断言失败 @ step ${step.id}: ${step.expect!.kind}`);
    } else {
      const test = step.params!.assertion!;
      expect(isUnmetWait(result.error, test.kind, step.id, test.kind === 'expr' ? test.value : undefined), result.error).toBe(true);
    }
  }

  it.each([
    { version: '5.11.3', plain: true, models: legacy },
    { version: '5.13.2', plain: false, models: model },
    { version: 'Hy4 flash 以 role=button 展示', plain: true, models: legacyRole },
    { version: '存在隐藏的无关 SVG 按钮', plain: false, models: model,
      extra: '<svg role="button" aria-label="other" hidden=""></svg>' },
  ])('$version 聚焦任务编辑区、填入完整合成请求、仅按下并点击对应发送按钮一次', async ({ plain, models, extra = '' }) => {
    await show({ plain, models, extra });
    const result = await runCli({ adapter, script });
    expect(result.ok, result.error).toBe(true);
    expect(await observe()).toMatchObject({
      inputs: [['task', 'task', prompt]], note: '已有备注',
      buttons: ['pointerdown', 'mousedown', 'click'].map(name => [name, 'send', prompt, true]),
      submissions: [{
        form: 'delivery', target: 'send', model: plain ? 'Select model: Hy4 flash' : 'Select model: Hy4.1 flash',
        text: prompt, trusted: true,
      }],
      extra, extraMutations: 0,
    });
  });

  it.each([
    { id: 'empty-draft', draft: empty, disabled: true, count: 240, depth: 2, tail: '' },
    { id: 'confirm-single-draft', draft: prompt, disabled: false, count: 240, depth: 2, tail: '' },
    { id: 'empty-draft', draft: empty, disabled: true, count: 420, depth: 24, tail: '' },
    { id: 'confirm-single-draft', draft: prompt, disabled: false, count: 420, depth: 24, tail: '' },
    { id: 'empty-draft', draft: empty, disabled: true, count: 420, depth: 24, tail: other },
    { id: 'confirm-single-draft', draft: prompt, disabled: false, count: 420, depth: 24, tail: `<button>${slides}</button>` },
  ])('$id 单次读取 $depth 层内 $count 个无关按钮及末项 $tail', async ({ id, draft, disabled, count, depth, tail }) => {
    const rows = Array.from({ length: count }, (_, i) =>
      `<div><div><button>历史任务 ${i + 1}</button></div></div>`).join('');
    const extra = '<div>'.repeat(depth - 2) + rows + '</div>'.repeat(depth - 2) + tail;
    await show({ draft, disabled, extra });
    expect(await page.locator('#extra' + ' > div'.repeat(depth) + ' > button').count()).toBe(count);
    if (tail) expect(await page.locator('#extra > button:last-child').isVisible()).toBe(true);
    const guard = steps.find(step => step.id === id)!;
    const condition = guard.expect ?? guard.params!.assertion!;
    expect(condition.kind).toBe('expr');
    const before = await observe();
    // One read through the real CDP adapter, without waitUntil retries or a timeout override.
    expect(await runAssertion(adapter, condition)).toMatchObject({ passed: !tail });
    expect(await observe()).toEqual(before);
  });

  it('5.13.2 的纯占位编辑区同时满足空稿断言和实际输入定位', async () => {
    await show({});
    const guard = steps.find(s => s.id === 'empty-draft')!;
    const condition = guard.expect ?? guard.params!.assertion!;
    expect.soft((await runAssertion(adapter, condition)).passed).toBe(true);
    expect(await adapter.query(steps.find(s => s.type === 'fill')!.locator!)).toMatchObject({ visible: true });
  });

  it('空白任务获得焦点时恢复旧稿，不得覆盖或提交', async () => {
    await show({ plain: true });
    const editor = page.locator('#task');
    const restored = '请保留尚未发送的申请单';
    await editor.evaluate((field, text) => {
      field.addEventListener('focus', event => {
        field.dataset.restored = String(event.isTrusted);
        field.textContent = text;
      }, { once: true });
    }, restored);
    const result = await runCli({ adapter, script });
    expect(await editor.getAttribute('data-restored')).toBe('true');
    expect.soft(await editor.textContent()).toBe(restored);
    expect.soft(await observe()).toMatchObject({ inputs: [], buttons: [], submissions: [], mutations: 1 });
    expect(result).toMatchObject({ ok: false, failedStepId: 'write-material' });
    const cause = stepFailureDetail(result.error, 'write-material');
    expect(cause).toMatch(/(?:填写|草稿|编辑|输入|定位|目标).*(?:变化|改变|不符|不匹配|失效)|未找到.*(?:编辑|输入|匹配|控件)/);
    expect(cause).not.toMatch(/超时|timeout|timed? ?out|断开|SyntaxError/i);
  });

  it.each([
    { reason: '空格', draft: ' ' + empty },
    { reason: '不可见字符', draft: empty + '\u200B' },
    { reason: '标记之外的 BOM', draft: '\uFEFF' + empty },
    { reason: '隐藏内容', draft: empty + '<span hidden>上次草稿</span>' },
    { reason: '空引用', draft: empty + reference },
    { reason: '仅有 data-reference 标记的附件', draft: empty + attachment },
    { reason: '附件', draft: empty + '<img alt="附件">' },
    { reason: '零宽标记内夹有引用', draft: zero.replace('</span>', reference + '</span>') + hint },
    { reason: '占位提示内夹有引用', draft: zero + hint.replace('</span>', reference + '</span>') },
    { reason: '零宽标记里的空格', draft: empty.replace('\uFEFF', '\uFEFF ') },
    { reason: '实际草稿与占位提示同文', draft: zero + '今天帮你做些什么？@ 添加上下文，/调用技能与指令' },
    { reason: '旧版纯空格', plain: true, draft: ' ' },
    { reason: '持有草稿的外层编辑器', nested: true },
  ])('$reason 在前置检查和实际填写定位中都受保护', async setup => {
    await show(setup);
    const before = await observe();
    expect.soft(await adapter.query(steps.find(s => s.type === 'fill')!.locator!)).toBeNull();
    await refused('write');
    expect(await observe()).toEqual(before);
  });

  it.each([
    { reason: '错误模型', models: other },
    { reason: '无模型', models: '' },
    { reason: '新旧模型同时可见', plain: true, models: model + legacy },
    { reason: '同一模型重复可见', models: model + model },
    { reason: '授权模型与其它模型同时可见', plain: true, models: legacy + other },
    { reason: '另有编辑器', extra: second },
    { reason: '另有发送入口', extra: anotherSend },
    { reason: '另有标签前后带空格的发送入口', extra: anotherSend.replace('aria-label="发送"', 'aria-label="  发送  "') },
    { reason: '可直接发送的非空状态', disabled: false },
    { reason: '已有本次 Word', extra: artifact },
    { reason: '已有本次 PPT', extra: `<button>${slides}</button>` },
  ])('$reason 在输入前停止', async setup => {
    await show(setup);
    const before = await observe();
    await refused('write');
    expect(await observe()).toEqual(before);
  });

  it.each([
    { reason: '切换到未授权模型', models: other },
    { reason: '新增模型入口', models: legacy + model },
    { reason: '模型入口消失', models: '' },
    { reason: '多了一个空格', draft: prompt + ' ' },
    { reason: '正文数字不同', draft: prompt.replace('12 件', '13 件') },
    { reason: '目录被更换', draft: prompt.replace(directory, 'D:/elsewhere') },
    { reason: '同文但嵌入引用', draft: prompt + reference },
    { reason: '已有本次文件', extra: artifact },
    { reason: '多了一个编辑器', extra: second },
    { reason: '多了一个发送入口', extra: anotherSend },
    { reason: '发送被禁用', disabled: true },
    { reason: 'Slate 编辑区附带空引用', plain: false, draft: prompt + reference },
    { reason: 'Slate 编辑区附带仅有 data-reference 的附件', plain: false, draft: prompt + attachment },
    { reason: 'Slate 编辑区增加空格', plain: false, draft: prompt + ' ' },
    { reason: 'Slate 任务切换到未授权模型', plain: false, models: other },
    { reason: 'Slate 任务出现第二份草稿', plain: false, extra: second },
    { reason: 'Slate 任务出现本轮文件', plain: false, extra: artifact },
  ])('输入后$reason，保留此次填写且不发送', async afterInput => {
    await show({ plain: afterInput.plain ?? true });
    // Wait for the real fill and its readback to finish. An earlier mutation could be
    // rejected by the input driver without ever exercising the script's send checks.
    const fill = adapter.fill.bind(adapter);
    let extraMutations: number | undefined;
    const hook = vi.spyOn(adapter, 'fill').mockImplementation(async (...args) => {
      await fill(...args);
      await changeTask(afterInput);
      extraMutations = (await observe()).extraMutations;
    });
    try { await refused('send'); } finally { hook.mockRestore(); }
    expect(await observe()).toMatchObject({
      inputs: [['task', 'task', prompt]], buttons: [], submissions: [], note: '已有备注',
      extra: afterInput.extra ?? '', extraMutations,
    });
    expect(await page.locator('#task').innerHTML()).toBe(afterInput.draft ?? prompt);
  });

  it.each([
    { reason: '换成未授权模型', replaceModel: other },
    { reason: '保留所选模型并增加另一 role=button 模型', addModel: otherRole },
    { reason: '新增标签前后带空格的模型', addModel: '<button aria-label="  Select model: Hy4.1 flash plus  ">其它模型</button>' },
    { reason: '在原文后加入无文本引用', append: reference },
    { reason: '在 Slate 原文后加入仅有 data-reference 的附件', append: attachment, plain: false },
    { reason: '在原文后加入两个可见换行', append: '<br><br>' },
    { reason: '只隐藏收样数量', fragment: '<span hidden="">12</span>' },
    { reason: '以 display 样式隐藏收样数量', fragment: '<span style="display: none">12</span>' },
    { reason: '以 visibility 样式隐藏收样数量', fragment: '<span style="visibility:hidden">12</span>' },
    { reason: '把收样数量移入独立换行块', fragment: '<div>12</div>' },
    { reason: '隐藏授权模型入口', hide: '#models button' },
    { reason: '隐藏任务编辑区', hide: '#task' },
    { reason: '出现本轮 Word', file: `<button>${word}</button>` },
    { reason: '出现本轮 PPT', file: `<button>${slides}</button>` },
    { reason: '出现标签带空格的本轮 Word', file: `<button aria-label="  ${word}  ">预览</button>` },
    { reason: '出现标题带空格的本轮 PPT', file: `<button title="  ${slides}  ">预览</button>` },
  ])('移入同一发送按钮时$reason，按下之前停止', async change => {
    const plain = change.plain ?? true;
    await show({ plain });
    // Keep Send stationary so hiding a field or inserting line breaks cannot itself move it off the pointer.
    await page.addStyleTag({ content: '#models{min-height:96px} #draft{min-height:240px}' });
    const send = page.locator('#send');
    const bounds = await send.boundingBox();
    await send.evaluate((button, next) => {
      button.addEventListener('mouseenter', event => {
        button.dataset.entered = String(event.isTrusted);
        const models = document.getElementById('models')!;
        if (next.replaceModel) models.innerHTML = next.replaceModel;
        if (next.addModel) models.insertAdjacentHTML('beforeend', next.addModel);
        if (next.append) document.getElementById('task')!.insertAdjacentHTML('beforeend', next.append);
        if (next.fragment) {
          const task = document.getElementById('task')!;
          task.innerHTML = task.innerHTML.replace('收样 12 件', '收样 ' + next.fragment + ' 件');
        }
        if (next.file) document.getElementById('extra')!.insertAdjacentHTML('beforeend', next.file);
        if (next.hide) document.querySelector<HTMLElement>(next.hide)!.style.display = 'none';
      }, { once: true });
    }, change);
    const result = await runCli({ adapter, script });
    expect(await send.getAttribute('data-entered')).toBe('true');
    expect(await send.getAttribute('aria-label')).toBe('发送');
    expect(await send.isEnabled()).toBe(true);
    expect(await send.boundingBox()).toEqual(bounds);
    const expectedModel = change.replaceModel ?? (plain ? legacy : model);
    if (change.hide === '#models button') {
      expect(await page.locator('#models button').textContent()).toBe('Select model: Hy4 flash');
    } else {
      expect(await page.locator('#models').innerHTML()).toBe(expectedModel + (change.addModel ?? ''));
    }
    if (change.hide) expect(await page.locator(change.hide).isVisible()).toBe(false);
    expect(await page.locator('#task').textContent()).toBe(prompt);
    const original = change.fragment ? prompt.replace('收样 12 件', '收样 ' + change.fragment + ' 件') : prompt;
    expect(await page.locator('#task').innerHTML()).toBe(original + (change.append ?? ''));
    if (change.fragment) expect(await page.locator('#task').innerText()).not.toBe(prompt);
    if (change.append === '<br><br>') expect(await page.locator('#task').innerText()).toBe(prompt + '\n\n');
    expect.soft(await observe()).toMatchObject({
      inputs: [['task', 'task', prompt]], buttons: [], submissions: [], note: '已有备注',
      extra: change.file ?? '', extraMutations: change.file ? 1 : 0,
    });
    expect(result).toMatchObject({ ok: false, failedStepId: 'dispatch-once' });
    expect(refusedAfterHover(result.error), result.error).toBe(true);
  }, 15_000);
});
