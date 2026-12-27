import { setTimeout as delay } from 'node:timers/promises';

// MCP may repeat the same cause. Only unwrap an exact copy for the failed step.
// Splitting at the first separator could discard a real failure or part of an expression.
export function stepFailureDetail(error: string | undefined, id: string) {
  const prefix = `step ${id} failed: `;
  if (!error?.startsWith(prefix)) return error;
  const detail = error.slice(prefix.length);
  const separator = '；原因：';
  const half = (detail.length - separator.length) / 2;
  if (Number.isInteger(half) && detail.startsWith(separator, half) &&
      detail.slice(0, half) === detail.slice(half + separator.length)) return detail.slice(0, half);
  return detail;
}

// The echoed expression can itself quote error messages.
export function isUnmetWait(error: string | undefined, kind: string | undefined, id: string, scriptExpression?: string) {
  if (!error || !kind) return false;
  const timeout = stepFailureDetail(error, id)?.trim().match(/^waitUntil\s*(?:超时|timed? ?out)\s*(.*)$/i);
  if (!timeout) return false;
  const details = timeout[1];
  if (kind === 'expr' && /^(?:\d+\s*ms)?，(?:最后一次未匹配原因：)?expr\s*(?:条件未满足|返回\s*false)$/i.test(details))
    return scriptExpression === undefined;
  const trace = details.match(/^（\d+ms，轮询 \d+ 次）: (\w+)；期望 (.+)，最后一次未匹配原因：(.+)$/);
  if (!trace || trace[1] !== kind) return false;
  // A different second cause must not hide an earlier read failure.
  let expected: unknown;
  try { expected = JSON.parse(trace[2]); } catch { return false; }
  const reason = trace[3];
  if (kind === 'expr') {
    const prefix = '表达式求值不为真：';
    if (!reason.startsWith(prefix)) return false;
    // Only the JSON expectation contains the full source. The last reason can be clipped.
    if (typeof expected !== 'string' || (scriptExpression !== undefined && expected !== scriptExpression)) return false;
    const expression = expected.replace(/\s+/g, ' ').trim();
    const echo = reason.slice(prefix.length);
    return !!echo && (echo === expression || (expression.length > 160 && echo === expression.slice(0, 160) + '…'));
  }
  if (kind === 'visible' || kind === 'exists') return expected === null &&
    ((kind === 'visible' && reason === '节点存在但不可见') || /^未找到节点(?:（locator=\{.*\}）)?$/.test(reason));
  if (kind === 'textContains') return /^(?:(?:整页|节点|元素)文本为「.*」|取不到指定元素文本|快照中未找到匹配的可见正文)$/.test(reason);
  return false;
}

// Each check returns a boolean from the visible public region. No editor or task text leaves the page.
function condition(body: string) {
  return `(() => {
    const ancestor = (el, accepts) => {
      for (let node = el; node; node = node.parentElement) if (accepts(node)) return node;
      return null;
    };
    const visible = el => {
      if (!el) return false;
      const box = el.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return false;
      return !ancestor(el, node => {
        const style = getComputedStyle(node);
        return node.hasAttribute('hidden') || style.display === 'none' || style.opacity === '0' ||
          style.visibility === 'hidden' || style.visibility === 'collapse' || style.contentVisibility === 'hidden';
      });
    };
    const shown = (css, scope = document) => {
      const nodes = scope.querySelectorAll(css), list = [];
      for (let i = 0; i < nodes.length; i++) if (visible(nodes[i])) list.push(nodes[i]);
      return list;
    };
    const visitText = (node, read) => {
      // A textarea's children are its default value, even after the user clears it.
      if (node.tagName === 'TEXTAREA') return;
      const children = node.childNodes;
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child.nodeType === 3) read(child);
        else if (child.nodeType === 1) visitText(child, read);
      }
    };
    const fragmentsOf = (root, excluded) => {
      const parts = [];
      visitText(root, n => {
        if (n.nodeValue.trim() && visible(n.parentElement) &&
            (!excluded || !ancestor(n.parentElement, parent => parent === excluded))) parts.push(n.nodeValue);
      });
      return parts;
    };
    const textOf = root => fragmentsOf(root).join(' ').replace(/\\s+/g, ' ').trim();
    const home = () => shown('button[role=tab][aria-selected=true]').some(t => textOf(t) === '新建任务');
    ${body}
  })()`;
}

const workspace = `const areas = shown('[data-testid=automation-workspace]');
  if (areas.length !== 1) return false;
  const area = areas[0];
  // Keep only exact public labels and their owners, never a copy of the task list.
  const labels = ['全部', '已暂停', '没有匹配的定时任务', '从模板添加', '每周工作周报'];
  const hits = [];
  visitText(area, node => {
    const name = node.nodeValue.trim().replace(/[(（]\\s*\\d+\\s*[)）]$/, '').trim();
    const loading = /^(?:正在加载|加载中)[.…]*$/.test(name);
    if ((labels.includes(name) || loading) && visible(node.parentElement)) {
      hits.push({ name, owner: node.parentElement, loading });
    }
  });
  const labeled = name => hits.filter(hit => hit.name === name).map(hit => hit.owner);`;
const composer = `const fields = shown('[role=textbox][contenteditable=true]');
  if (fields.length !== 1 || !home()) return false;
  const field = fields[0];
  const panelOf = node => ancestor(node, el =>
    ['ASIDE', 'SECTION', 'MAIN', 'FORM', 'DIALOG', 'ARTICLE'].includes(el.tagName) ||
    ['region', 'dialog', 'form', 'complementary', 'main'].includes(el.getAttribute('role')));
  const panel = panelOf(field);
  const local = (selector, parent) => shown(selector, parent).filter(el => panelOf(el) === panel);
  const moreSelector = 'button[aria-label="更多操作"]';
  const box = ancestor(field.parentElement, parent => panelOf(parent) === panel && local(moreSelector, parent).length > 0);
  if (!box) return false;
  const triggers = local(moreSelector, box);
  if (triggers.length !== 1) return false;
  const more = triggers[0], sends = local('button[aria-label="发送"]', box);
  // The current mode may sit beside the inner editor and toolbar wrapper.
  const badges = local('[role=status]', panel || document).map(badge => fragmentsOf(badge).join('').trim());`;

export const homeChecks = {
  home: condition(`return home() && shown('button,[role=button]').some(b =>
    b.getAttribute('aria-label') === '创作文档' || textOf(b) === '创作文档');`),
  scheduleTab: condition(`return shown('button[role=tab]').some(t => textOf(t) === '定时任务');`),
  brandVersion: condition(`return shown('a').some(a => /^WorkBuddy\\s+5\\.11\\.3$/.test(textOf(a)));`),
};

export const emptyDefaultDraft = condition(`${composer}
  if (more.getAttribute('aria-expanded') !== 'false' || sends.length !== 1 || !sends[0].disabled ||
      badges.includes('计划') || badges.includes('仅问答') || field.querySelector('[data-slate-void=true]')) return false;
  const hints = field.querySelectorAll('[data-slate-placeholder]'), hint = hints[0];
  if (hint ? hints.length !== 1 || hint.getAttribute('data-slate-placeholder') !== 'true' || !visible(hint) || !textOf(hint) :
      field.getAttribute('data-slate-editor') !== 'true') return false;
  // A disabled send button alone cannot prove the absence of a draft or an attachment.
  const inHint = el => hint && ancestor(el, parent => parent === hint);
  const components = field.querySelectorAll('[contenteditable=false],[role=button],button,img,svg,video,audio,iframe,input,textarea');
  for (let i = 0; i < components.length; i++) {
    if (!inHint(components[i])) return false;
  }
  let empty = true;
  visitText(field, node => {
    if (!inHint(node.parentElement) && node.nodeValue.replace(/[\\u200B\\uFEFF]/gu, '').trim()) empty = false;
  });
  return empty;`);

const dialogTitle = `const hasTitle = (d, title) => {
  const headings = shown('h1,h2,h3,h4,h5,h6,[role=heading]', d);
  if (headings.length) return textOf(headings[0]) === title || fragmentsOf(headings[0]).join('').trim() === title;
  // An unlabelled pane can start with a plain title. A mention later
  // in the description does not establish the identity of the pane.
  const first = [];
  visitText(d, node => {
    if (first.length || !node.nodeValue.trim() || !visible(node.parentElement)) return;
    if (!ancestor(node.parentElement, el => el.tagName === 'BUTTON' || el.getAttribute('role') === 'button'))
      first.push(node.parentElement);
  });
  if (first.length !== 1 || ancestor(first[0], el => el.tagName === 'P' || el.tagName === 'LI')) return false;
  if (first[0].tagName !== 'SPAN') return textOf(first[0]) === title;
  // A plain title can be split into adjacent highlighted spans, including a version suffix.
  let start = first[0];
  while (start.parentElement !== d && start.parentElement.tagName === 'SPAN') start = start.parentElement;
  const siblings = start.parentElement.childNodes;
  let caption = '';
  for (let i = 0; i < siblings.length; i++) {
    const current = siblings[i];
    if (current !== start && !caption) continue;
    if (current.nodeType === 3) caption += current.nodeValue.trim();
    if (current.nodeType !== 1 || !visible(current)) continue;
    if (current.tagName !== 'SPAN') break;
    caption += fragmentsOf(current).join('').trim();
  }
  return caption === title;
};`;

function dialog(title: string, required: string[]) {
  return condition(`${dialogTitle}
    const dialogs = shown('[role=dialog]').filter(d => hasTitle(d, ${JSON.stringify(title)}));
    if (dialogs.length !== 1) return false;
    const contents = textOf(dialogs[0]);
    return ${JSON.stringify(required)}.every(s => contents.includes(s));`);
}

// A submenu can render inside its parent or in a separate popup. Follow
// explicit controls first, including the one hop through the mode item.
const composerMenus = `${composer}
  const controls = shown('button,[role=button],[role=menuitem]');
  const pointsTo = (node, attr, target) => !!target.id &&
    (node.getAttribute(attr) || '').split(/\\s+/).includes(target.id);
  const menuOf = node => ancestor(node.parentElement, el => el.getAttribute('role') === 'menu');
  const owned = (menu, depth = 0) => {
    if (!menu || depth > 1 || more.getAttribute('aria-expanded') === 'false') return false;
    const owners = controls.filter(control =>
      pointsTo(control, 'aria-controls', menu) || pointsTo(menu, 'aria-labelledby', control));
    if (owners.length > 1) return false;
    if (owners.length) {
      const owner = owners[0];
      if (owner.getAttribute('aria-controls') && !pointsTo(owner, 'aria-controls', menu)) return false;
      if (owner === more) return true;
      return owner.getAttribute('role') === 'menuitem' && textOf(owner) === '模式' &&
        owner.getAttribute('aria-expanded') !== 'false' && owned(menuOf(owner), depth + 1);
    }
    const parent = menuOf(menu);
    if (parent) return owned(parent, depth + 1);
    if (more.getAttribute('aria-controls')) return false;
    if (ancestor(menu, el => el === box)) return true;
    // Unlabelled popups can be mounted at document level. A different
    // editor, sidebar or named panel is a separate operation area.
    return more.getAttribute('aria-expanded') === 'true' &&
      !ancestor(menu, el => el.tagName === 'ASIDE' || el.tagName === 'SECTION' ||
        ['region', 'dialog', 'toolbar', 'complementary'].includes(el.getAttribute('role')));
  };`;

function mode(ask: boolean) {
  return condition(`${composerMenus}
    const opts = shown('[role=menuitemcheckbox]').filter(o => textOf(o).includes('仅问答') && textOf(o).includes('Ask') &&
      owned(menuOf(o)));
    if (opts.length !== 1) return false;
    const opt = opts[0], menu = menuOf(opt);
    return visible(menu) && textOf(menu).includes('${ask ? '当前为问答模式' : '当前为默认模式'}') &&
      opt.getAttribute('aria-checked') === '${ask}' && badges.includes('仅问答') === ${ask} && !badges.includes('计划');`);
}

const scheduleResults = `${workspace}
  const inResults = el => ancestor(el, node => node === area ||
    ['ASIDE', 'DIALOG', 'NAV'].includes(node.tagName) ||
    ['complementary', 'dialog', 'navigation', 'menu'].includes(node.getAttribute('role'))) === area;
  const resultLabels = name => labeled(name).filter(inResults);
  const queries = shown('input[placeholder="搜索定时任务/记录"]', area);
  const hasGroup = name => resultLabels(name).some(el => !ancestor(el, node =>
    ['TR', 'LI'].includes(node.tagName) || ['row', 'listitem', 'status'].includes(node.getAttribute('role'))));
  if (area.getAttribute('aria-busy') === 'true' || shown('[aria-busy=true],[role=progressbar]', area).some(inResults) ||
      hits.some(hit => hit.loading && inResults(hit.owner))) return false;`;

const scheduleList = condition(`${scheduleResults}
  if (queries.some(field => inResults(field) && field.value !== '')) return false;
  const weekly = '每周工作周报';
  // A heading delimits a complete title even in a list without columns.
  // Bare spans can include unrelated metadata, so a possible match still blocks the check.
  const column = el => ancestor(el, node => ['TD', 'TH', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BUTTON'].includes(node.tagName) ||
    ['cell', 'gridcell', 'rowheader', 'columnheader', 'heading', 'button'].includes(node.getAttribute('role')));
  const hasWeeklyTitle = row => {
    // Highlighted fragments can share a cell. A period in another cell
    // cannot supply a missing prefix of the title.
    const parts = [];
    visitText(row, node => {
      const part = node.nodeValue.trim();
      if (!part || !visible(node.parentElement)) return;
      const cell = column(node.parentElement) || row;
      // A separate status is a boundary even inside the title cell.
      // Keep it in the sequence so fragments on opposite sides cannot join.
      const separateState = node.parentElement !== cell && ['已暂停', '运行中'].includes(part) &&
        textOf(node.parentElement) === part;
      if (separateState || ancestor(node.parentElement, el => el.getAttribute('role') === 'status')) {
        parts.push({ cell: null, text: null });
        return;
      }
      parts.push({ cell, text: weekly.includes(part) ? part : null });
    });
    return parts.some(({ text: part, cell }, i) => {
      if (!part || !weekly.startsWith(part)) return false;
      if (cell !== row && parts[i - 1]?.cell === cell) return false;
      while (part.length < weekly.length && parts[i + 1]?.cell === cell && parts[i + 1].text) part += parts[++i].text;
      return part === weekly && (cell === row || parts[i + 1]?.cell !== cell);
    });
  };
  const rows = shown('[role=row],tr,[role=listitem],li', area).filter(inResults);
  return shown('[role=dialog]').length === 0 && hasGroup('全部') && hasGroup('已暂停') &&
    resultLabels('没有匹配的定时任务').length === 0 && resultLabels('从模板添加').length === 0 &&
    !resultLabels(weekly).some(el => !column(el) || !ancestor(el, node => rows.includes(node))) &&
    !rows.some(hasWeeklyTitle);`);

const templateLibrary = condition(`${workspace}
  if (shown('[role=dialog]').length) return false;
  const back = shown('[data-testid=titlebar-row] button').filter(button => !ancestor(button, el => el === area) &&
    (button.getAttribute('aria-label') === '从模板添加' || button.title === '从模板添加'));
  return back.length === 1 && labeled('每周工作周报').some(el =>
    ancestor(el, parent => parent.tagName === 'BUTTON' || parent.getAttribute('role') === 'button'));`);

const weeklyTemplateForm = condition(`${dialogTitle}
  const dialogs = shown('[role=dialog]');
  if (dialogs.length !== 1 || !hasTitle(dialogs[0], '新建定时任务')) return false;
  const form = dialogs[0];
  // A split heading and its wrapping block describe the same title. Separate visible titles conflict.
  const titles = shown('h1,h2,h3,h4,h5,h6,[role=heading],header,div', form)
    .filter(el => fragmentsOf(el).join('').trim() === '新建定时任务');
  if (titles.filter(el => !ancestor(el.parentElement, parent => titles.includes(parent))).length > 1) return false;
  const blocked = form.querySelectorAll(':disabled,[readonly],[aria-readonly=true],[aria-disabled=true]');
  const writable = el => {
    if (ancestor(el, node => node.getAttribute('aria-disabled') === 'true')) return false;
    for (let i = 0; i < blocked.length; i++) if (blocked[i] === el) return false;
    return true;
  };
  const fields = shown('input:not([type]),input[type=text]', form).filter(el =>
    !ancestor(el, owner => owner.tagName === 'SEARCH' || ['search', 'searchbox'].includes(owner.getAttribute('role'))) &&
    ![el.getAttribute('placeholder'), el.getAttribute('aria-label')].some(label => label && /搜索|查找|search/i.test(label)));
  // Resolve each field independently of its value. An explicit conflicting
  // association cannot fall back to the sole unlabelled field rule.
  const labels = document.querySelectorAll('label');
  const named = (el, candidates, pattern) => {
    const names = [];
    if (el.hasAttribute('aria-label')) names.push(el.getAttribute('aria-label'));
    if (el.hasAttribute('aria-labelledby')) {
      const ids = el.getAttribute('aria-labelledby').trim().split(/\\s+/);
      const indexed = document.querySelectorAll('[id]'), fragments = [];
      for (let i = 0; i < ids.length; i++) {
        let ref = null;
        for (let j = 0; j < indexed.length; j++) {
          if (indexed[j].getAttribute('id') !== ids[i]) continue;
          if (ref) return false;
          ref = indexed[j];
        }
        if (!ids[i] || !ref) return false;
        fragments.push(textOf(ref));
      }
      names.push(fragments.join(''));
    }
    for (let i = 0; i < labels.length; i++) {
      const label = labels[i], id = label.getAttribute('for');
      if (id === null ? ancestor(el.parentElement, parent => parent === label) : id && id === el.getAttribute('id')) {
        // A wrapping label can contain the textarea's initial value as a text node.
        names.push(fragmentsOf(label, el).join(''));
      }
    }
    const fallback = el.getAttribute('title') || el.getAttribute('placeholder');
    if (!names.length && fallback) names.push(fallback);
    if (!names.length) return candidates.length === 1;
    return names.every(name => pattern.test(name.replace(/\\s+/gu, '')));
  };
  const nameFields = fields.filter(el => named(el, fields, /^(?:请输入)?(?:任务)?(?:标题|名称)[:：]?$/));
  if (nameFields.length !== 1 || !writable(nameFields[0]) || nameFields[0].value !== '每周工作周报') return false;
  // Establish field ownership before reading its value. A matching note cannot
  // identify the task body, and a second editor nested inside it owns its text.
  const editors = shown('textarea,[role=textbox][contenteditable]', form);
  const nestedField = el => el.tagName === 'TEXTAREA' || el.getAttribute('role') === 'textbox' ||
    el.hasAttribute('contenteditable');
  const bodies = editors.filter(el => !ancestor(el.parentElement, nestedField) &&
    named(el, editors, /^任务内容[:：]?$/));
  if (bodies.length !== 1) return false;
  const content = field => {
    if (!writable(field)) return '';
    if (field.tagName === 'TEXTAREA') return field.value;
    if (!['true', '', 'plaintext-only'].includes(field.getAttribute('contenteditable'))) return '';
    // Restricted V8 evaluation rejects a nested callback assigning to a
    // captured string. Collect only this read's fragments in a fresh array.
    const fragments = [];
    visitText(field, node => {
      if (visible(node.parentElement) && !ancestor(node.parentElement, el =>
          el.hasAttribute('data-slate-placeholder') || (el !== field && nestedField(el)) ||
          el.getAttribute('aria-hidden') === 'true')) fragments.push(node.nodeValue);
    });
    return fragments.join('');
  };
  const prompt = content(bodies[0]).replace(/\\s+/gu, '');
  const hasPrompt = prompt.includes('梳理本周仓库中的PR与Issue情况') && prompt.includes('主要进展、关键变更和待关注事项');
  const settings = shown('button', form).map(button => ({ button, label: textOf(button).replace(/\\s+/gu, '') }));
  const selected = (prefix, value) => {
    const controls = settings.filter(item => item.label.startsWith(prefix));
    return controls.length === 1 && writable(controls[0].button) && controls[0].label === prefix + value;
  };
  return hasPrompt && selected('重复：', '每周周五') && selected('时间：', '17:00');`);

const scheduleQuery = `${scheduleResults}
  if (queries.length !== 1 || !inResults(queries[0])) return false;`;

// Repeated states (cleared search, home, default mode) only count after the business effect that precedes them.
export const workBuddyPhases: ReadonlyArray<readonly [string, string]> = [
  ['scheduleEmpty', condition(`${scheduleQuery}
    if (queries[0].value !== 'atg-no-scheduled-task-41738') return false;
    const empty = '没有匹配的定时任务';
    return resultLabels(empty).some(el => textOf(el) === empty) &&
      !shown('[role=row],tr,[role=listitem],li', area).some(inResults);`)],
  ['scheduleRestored', condition(`${scheduleQuery}
    return queries[0].value === '' && hasGroup('已暂停') && !resultLabels('没有匹配的定时任务').length;`)],
  ['pdfKitDetails', dialog('腾讯文档 PDFKit', ['PDF全能工具箱，覆盖阅读分析、自然语言编辑、格式转换、表单处理、加密签名、OCR、IR等全场景',
    'v1.0.1', '试试这样用', '帮我把这份 PDF 转成 Word',
    '提取这个 PDF 里的所有表格数据', '把这两个 PDF 合并成一个，加上页码和水印'])],
  ['pdfKitClosedAtHome', condition(`return home() && shown('[role=textbox][contenteditable=true]').length === 1 &&
    !shown('[role=dialog]').some(d => textOf(d).includes('腾讯文档 PDFKit'));`)],
  ['editorialTeamDetails', dialog('汽车行业内容创作专家团', ['汽车主笔', '内容质检官', '比亚迪汉EV的深度评测图文文章'])],
  ['expertsRestored', condition(`const inputs = shown('input[placeholder="搜索专家"]');
    const lists = shown('[role=tablist]').filter(l => shown('button[role=tab]', l).some(t => textOf(t) === '专家团'));
    if (shown('[role=dialog]').some(dialog => fragmentsOf(dialog).join('').includes('汽车行业内容创作专家团'))) return false;
    return inputs.length === 1 && inputs[0].value === '' && lists.length === 1 &&
      shown('button[role=tab][aria-selected=true]', lists[0]).some(t => textOf(t) === '专家');`)],
  ['modeEntry', condition(`${composerMenus}
    return more.getAttribute('aria-expanded') === 'true' &&
      shown('[role=menuitem]').filter(item => textOf(item) === '模式' && owned(menuOf(item))).length === 1;`)],
  ['modeInitiallyDefault', mode(false)],
  ['askModeSelected', mode(true)],
  ['modeRestoredToDefault', mode(false)],
  ['pdfSkillInDraft', condition(`${composer}
    const tokens = shown('[data-slate-void=true]', field);
    if (tokens.length !== 1) return false;
    const label = shown('[role=button]', tokens[0]).filter(b => {
      const owner = ancestor(b, el => el.hasAttribute('contenteditable'));
      return owner?.getAttribute('contenteditable') === 'false' && ancestor(owner, el => el === tokens[0]) &&
        textOf(b) === 'workbuddy-pdf';
    });
    return label.length === 1 && textOf(field).replace(/[\\u200B\\uFEFF]/gu, '').trim() === 'workbuddy-pdf' &&
      sends.length === 1 && !sends[0].disabled && shown('[data-slate-placeholder]', field).length === 0;`)],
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
