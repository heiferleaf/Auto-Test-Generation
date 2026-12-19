import { setTimeout as delay } from 'node:timers/promises';

// Each check returns a boolean from the visible public region. No editor or task text leaves the page.
function condition(body: string) {
  return `(() => {
    const visible = el => !!el && el.getClientRects().length > 0 &&
      el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const shown = (css, scope = document) => Array.from(scope.querySelectorAll(css)).filter(visible);
    const textOf = root => {
      const parts = [], walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const n = walk.currentNode;
        if (n.nodeValue.trim() && visible(n.parentElement)) parts.push(n.nodeValue);
      }
      return parts.join(' ').replace(/\\s+/g, ' ').trim();
    };
    const home = () => shown('button[role=tab][aria-selected=true]').some(t => textOf(t) === '新建任务');
    ${body}
  })()`;
}

const workspace = `const areas = shown('[data-testid=automation-workspace]');
  if (areas.length !== 1) return false;
  const area = areas[0];
  // Select just known UI labels. Never serialize the workspace or visit the contents of task rows.
  const labeled = label => {
    const matches = document.evaluate('.//text()[starts-with(normalize-space(.), "' + label + '")]',
      area, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    const parents = [];
    for (let i = 0; i < matches.snapshotLength; i++) {
      const node = matches.snapshotItem(i);
      const tail = node.nodeValue.trim().slice(label.length).trim();
      if ((!tail || /^[(（]\\s*\\d+\\s*[)）]$/.test(tail)) && visible(node.parentElement)) parents.push(node.parentElement);
    }
    return parents;
  };`;
const composer = `const fields = shown('[role=textbox][contenteditable=true]');
  if (fields.length !== 1 || !home()) return false;
  const field = fields[0];
  let box = field.parentElement;
  while (box && !box.querySelector('button[aria-label="更多操作"]')) box = box.parentElement;
  if (!box) return false;
  const more = box.querySelector('button[aria-label="更多操作"]');
  const badges = shown('[role=status]', box).map(textOf);`;

export const homeChecks = {
  home: condition(`return home() && shown('button,[role=button]').some(b =>
    b.getAttribute('aria-label') === '创作文档' || textOf(b) === '创作文档');`),
  scheduleTab: condition(`return shown('button[role=tab]').some(t => textOf(t) === '定时任务');`),
  brandVersion: condition(`return shown('a').some(a => /^WorkBuddy\\s+5\\.11\\.3$/.test(textOf(a)));`),
};

export const emptyDefaultDraft = condition(`${composer}
  const send = box.querySelector('button[aria-label="发送"]');
  const hint = field.querySelector('[data-slate-placeholder]');
  if (!visible(more) || more.getAttribute('aria-expanded') !== 'false' || !visible(send) || !send.disabled ||
      badges.includes('计划') || badges.includes('仅问答') || !visible(hint) || !textOf(hint) ||
      field.querySelector('[data-slate-void=true]')) return false;
  const walk = document.createTreeWalker(field, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const n = walk.currentNode;
    if (!hint.contains(n) && n.nodeValue.replace(/[\\u200B\\uFEFF]/gu, '').trim()) return false;
  }
  return true;`);

function dialog(title: string, required: string[]) {
  return condition(`const contents = shown('[role=dialog]').map(textOf).filter(s => s.includes(${JSON.stringify(title)}));
    return contents.length === 1 && ${JSON.stringify(required)}.every(s => contents[0].includes(s));`);
}

function mode(ask: boolean) {
  return condition(`${composer}
    const opts = shown('[role=menuitemcheckbox]').filter(o => textOf(o).includes('仅问答') && textOf(o).includes('Ask'));
    if (opts.length !== 1) return false;
    const opt = opts[0], menu = opt.closest('[role=menu]');
    return visible(menu) && textOf(menu).includes('${ask ? '当前为问答模式' : '当前为默认模式'}') &&
      opt.getAttribute('aria-checked') === '${ask}' && badges.includes('仅问答') === ${ask} && !badges.includes('计划');`);
}

const scheduleList = condition(`${workspace}
  return shown('[role=dialog]').length === 0 && labeled('全部').length > 0 && labeled('已暂停').length > 0 &&
    labeled('没有匹配的定时任务').length === 0 && labeled('从模板添加').length === 0 &&
    labeled('每周工作周报').length === 0;`);

const templateLibrary = condition(`${workspace}
  if (shown('[role=dialog]').length) return false;
  const back = shown('[data-testid=titlebar-row] button').filter(button => !area.contains(button) &&
    (button.getAttribute('aria-label') === '从模板添加' || button.title === '从模板添加'));
  return back.length === 1 && labeled('每周工作周报').some(el => el.closest('button,[role=button]'));`);

const weeklyTemplateForm = condition(`const dialogs = shown('[role=dialog]');
  if (dialogs.length !== 1) return false;
  const form = dialogs[0];
  const titles = document.evaluate('.//text()[normalize-space(.)="新建定时任务"]', form, null,
    XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
  if (titles.snapshotLength !== 1 || !visible(titles.snapshotItem(0).parentElement)) return false;
  const writable = el => !el.matches(':disabled,[readonly],[aria-readonly=true],[aria-disabled=true]');
  if (shown('input:not([type]),input[type=text]', form).filter(el =>
      writable(el) && el.value === '每周工作周报').length !== 1) return false;
  const content = field => {
    if (!writable(field)) return '';
    if (field.matches('textarea')) return field.value;
    if (!field.matches('[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"]')) return '';
    const walk = document.createTreeWalker(field, NodeFilter.SHOW_TEXT);
    let prompt = '';
    while (walk.nextNode()) {
      const node = walk.currentNode;
      if (visible(node.parentElement) && !node.parentElement.closest(
        '[data-slate-placeholder],[contenteditable=false],[aria-hidden=true]')) prompt += node.nodeValue;
    }
    return prompt;
  };
  const editors = shown('textarea,[role=textbox][contenteditable]', form);
  const hasPrompt = editors.filter(el => {
    const prompt = content(el).replace(/\\s+/gu, '');
    return prompt.includes('梳理本周仓库中的PR与Issue情况') && prompt.includes('主要进展、关键变更和待关注事项');
  }).length === 1;
  const buttons = shown('button', form).filter(writable).map(button => textOf(button).replace(/\\s+/gu, ''));
  return hasPrompt && buttons.includes('重复：每周周五') && buttons.includes('时间：17:00');`);

// Repeated states (cleared search, home, default mode) only count after the business effect that precedes them.
export const workBuddyPhases: ReadonlyArray<readonly [string, string]> = [
  ['scheduleEmpty', condition(workspace + 'return labeled("没有匹配的定时任务").length > 0;')],
  ['scheduleRestored', condition(workspace + 'return labeled("已暂停").length > 0 && !labeled("没有匹配的定时任务").length;')],
  ['pdfKitDetails', dialog('腾讯文档 PDFKit', ['PDF全能工具箱，覆盖阅读分析、自然语言编辑、格式转换、表单处理、加密签名、OCR、IR等全场景',
    'v1.0.1', '试试这样用', '帮我把这份 PDF 转成 Word',
    '提取这个 PDF 里的所有表格数据', '把这两个 PDF 合并成一个，加上页码和水印'])],
  ['pdfKitClosedAtHome', condition(`return home() && shown('[role=textbox][contenteditable=true]').length === 1 &&
    !shown('[role=dialog]').some(d => textOf(d).includes('腾讯文档 PDFKit'));`)],
  ['editorialTeamDetails', dialog('汽车行业内容创作专家团', ['汽车主笔', '内容质检官', '比亚迪汉EV的深度评测图文文章'])],
  ['expertsRestored', condition(`const inputs = shown('input[placeholder="搜索专家"]');
    const lists = shown('[role=tablist]').filter(l => shown('button[role=tab]', l).some(t => textOf(t) === '专家团'));
    return inputs.length === 1 && inputs[0].value === '' && lists.length === 1 &&
      shown('button[role=tab][aria-selected=true]', lists[0]).some(t => textOf(t) === '专家');`)],
  ['modeEntry', condition(`${composer}
    return more.getAttribute('aria-expanded') === 'true' && shown('[role=menu]').some(m =>
      shown('[role=menuitem]', m).some(o => textOf(o) === '模式'));`)],
  ['modeInitiallyDefault', mode(false)],
  ['askModeSelected', mode(true)],
  ['modeRestoredToDefault', mode(false)],
  ['pdfSkillInDraft', condition(`${composer}
    const tokens = shown('[data-slate-void=true]', field);
    if (tokens.length !== 1) return false;
    const label = shown('[role=button]', tokens[0]).filter(b => {
      const owner = b.closest('[contenteditable]');
      return owner?.getAttribute('contenteditable') === 'false' && tokens[0].contains(owner) && textOf(b) === 'workbuddy-pdf';
    });
    const send = box.querySelector('button[aria-label="发送"]');
    return label.length === 1 && textOf(field).replace(/[\\u200B\\uFEFF]/gu, '').trim() === 'workbuddy-pdf' &&
      visible(send) && !send.disabled && shown('[data-slate-placeholder]', field).length === 0;`)],
  ['draftRestoredAfterPdfSkill', emptyDefaultDraft],
  ['scheduleListBeforeTemplate', scheduleList],
  ['weeklyTemplateLibrary', templateLibrary],
  ['weeklyTemplateForm', weeklyTemplateForm],
  ['templateLibraryAfterCancel', templateLibrary],
  ['scheduleListAfterCancel', scheduleList],
  ['draftRestoredAfterTemplate', emptyDefaultDraft],
];

export async function observeWorkBuddyFlow(
  read: (expression: string, signal: AbortSignal) => Promise<boolean>,
  record: (phase: string) => void,
  signal: AbortSignal,
) {
  for (const [phase, expression] of workBuddyPhases) {
    while (!signal.aborted) {
      if (await read(expression, signal)) {
        if (!signal.aborted) record(phase);
        break;
      }
      // Check only the next causal state, with one outstanding read across the system.
      await delay(25, undefined, { signal });
    }
    signal.throwIfAborted();
  }
}
