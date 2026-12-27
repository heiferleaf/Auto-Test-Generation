import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { importScript } from '../src/script/io';
import type { Assertion, Locator } from '../src/types/step';
import type { TestDom } from './helpers/dom';
import { independentDom } from './helpers/independent-dom';

const script = importScript(readFileSync(new URL('../examples/workbuddy.script.json', import.meta.url), 'utf8'));

// Observe the real guards between two actions. A check after a fill cannot protect the existing query.
function allowed(groupId: string, after: string, before: string, html: string, value: string, query?: string, other?: string) {
  const group = script.steps.find(step => step.id === groupId)!;
  expect(group.control?.kind).toBe('sequence');
  const steps = group.children!;
  const start = steps.findIndex(step => step.id === after);
  const end = steps.findIndex(step => step.id === before);
  expect(start).toBeGreaterThanOrEqual(0);
  if (after === 'verify-no-match') expect(['waitUntil', 'assert']).toContain(steps[start].type);
  else expect(steps[start].type).toBe('click');
  expect(end).toBeGreaterThan(start);
  const action = steps[end];
  expect(action.type).toBe(query === undefined ? 'click' : 'fill');
  const { window }: TestDom = independentDom(html);
  try {
    const doc = window.document;
    window.Element.prototype.checkVisibility = function () { return !this.closest('[hidden]'); };
    Object.defineProperty(window.HTMLElement.prototype, 'getBoundingClientRect', {
      value(this: HTMLElement) {
        return this.checkVisibility() ? new window.DOMRect(10, 10, 160, 32) : new window.DOMRect();
      },
    });
    Object.defineProperty(window.HTMLElement.prototype, 'getClientRects', {
      value(this: HTMLElement) { return this.checkVisibility() ? [this.getBoundingClientRect()] : []; },
    });
    Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
      get(this: HTMLElement) { return this.textContent; },
    });
    const inputs = [...doc.querySelectorAll('input')];
    if (other !== undefined) {
      expect(inputs).toHaveLength(2);
      inputs[0].value = other;
    }
    const input = inputs[other === undefined ? 0 : 1];
    input.value = value; // Keep the HTML attribute unchanged, as when a user edits the field.
    input.focus();
    const focused = doc.activeElement;
    const values = inputs.map(field => field.value);
    const original = doc.body.innerHTML;
    const events: string[] = [];
    for (const name of ['click', 'input', 'change', 'submit']) {
      doc.addEventListener(name, () => events.push(name), true);
    }
    function resolve(locator: Locator) {
      const result = locator.xpath
        ? doc.evaluate(locator.xpath, doc, null, window.XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
        : undefined;
      const nodes = result
        ? Array.from({ length: result.snapshotLength }, (_, i) => result.snapshotItem(i) as HTMLElement)
        : [...doc.querySelectorAll<HTMLElement>('*')];
      const matches = (actual: string, clue?: string) => clue === undefined ||
        (locator.textExact ? actual.trim() === clue : actual.includes(clue));
      return nodes.filter(node => !node.closest('[hidden]') && (!locator.css || node.matches(locator.css))
        && (!locator.role || (node.getAttribute('role') ?? (node.tagName === 'BUTTON' ? 'button' : '')) === locator.role)
        && (!locator.testId || node.dataset.testid === locator.testId)
        && matches(node.getAttribute('aria-label') ?? node.innerText, locator.name)
        && matches(node.innerText, locator.text));
    }
    function passes(check: Assertion) {
      if (check.kind === 'expr') {
        const outcome = window.eval(check.value!);
        expect(typeof outcome).toBe('boolean');
        return outcome;
      }
      const matches = check.locator ? resolve(check.locator) : [doc.body];
      if (check.kind === 'visible' || check.kind === 'exists') return matches.length > 0;
      if (check.kind === 'textContains') return matches.length === 1 && matches[0].innerText.includes(check.value!);
      throw new Error('未覆盖条件 ' + check.kind);
    }
    const guards = steps.slice(start + 1, end).map(step => {
      expect(step.target).toBe(action.target);
      expect(step.control).toBeUndefined();
      if (step.type === 'waitUntil') return step.params!.assertion!;
      if (step.type === 'assert') return (step.expect ?? step.params?.assertion)!;
      throw new Error('不应在检查前执行其他操作 ' + step.id);
    });
    if (steps[start].expect) guards.unshift(steps[start].expect!);
    const ready = guards.every(passes);
    expect(events).toEqual([]);
    expect(doc.activeElement).toBe(focused);
    expect(doc.body.innerHTML).toBe(original);
    expect(inputs.map(field => field.value)).toEqual(values);
    if (before === 'clear-search' && ready) {
      const hits = resolve(action.locator!);
      if (hits.length === 1) expect(hits[0]).toBe(doc.getElementById('task-clear'));
      return hits.length === 1;
    }
    if (query !== undefined) {
      expect(action.params?.value).toBe(query);
      const hits = resolve(action.locator!);
      if (before === 'clear-skills-search' && !ready) return false;
      if (inputs.length === 2 && inputs.every(field => field.checkVisibility()) && inputs[0].isEqualNode(inputs[1])) {
        expect(hits).not.toHaveLength(1);
      } else {
        expect(hits).toHaveLength(1);
        expect(hits[0]).toBe(input);
      }
    }
    return ready;
  } finally {
    window.close();
  }
}

it.each([
  ['search-scheduled-tasks', 'open-search', 'enter-unmatched-query', 'atg-no-scheduled-task-41738',
    '<main data-testid="automation-workspace"><input type="text" role="textbox" placeholder="搜索定时任务/记录"></main>'],
  ['inspect-public-pdfkit', 'choose-skills', 'search-pdfkit', '腾讯文档 PDFKit',
    '<main><input type="text" placeholder="搜索技能"></main>'],
  ['attach-installed-pdf-skill', 'draft-skill-open-picker', 'draft-skill-filter', 'PDF',
    '<section role="dialog"><input type="text" role="combobox" placeholder="搜索技能"></section>'],
])('%s 只在目标查询框为空时填写', (group, open, fill, query, html) => {
  const canFill = (value: string) => allowed(group, open, fill, html, value, query);
  expect(canFill('')).toBe(true);
  expect.soft(canFill('我正在查找的内容')).toBe(false);
  const twoFields = '<aside><input type="search" role="searchbox" placeholder="搜索联系人"></aside>' + html;
  expect.soft(allowed(group, open, fill, twoFields, '我的查询', query, '')).toBe(false);
  expect.soft(allowed(group, open, fill, twoFields, '', query, '联系人甲')).toBe(true);
  const duplicate = html.replace(/<input [^>]*>/u, '$&$&');
  expect.soft(allowed(group, open, fill, duplicate, '', query, ''), '同名查询框均为空').toBe(false);
  const hiddenFirst = html.replace(/<input [^>]*>/u, '<div hidden>$&</div>$&');
  expect.soft(allowed(group, open, fill, hiddenFirst, '原查询', query, ''), '隐藏空框不能掩盖可见查询').toBe(false);
  expect.soft(allowed(group, open, fill, hiddenFirst, '', query, '旧查询'), '只使用可见的空框').toBe(true);
  const nested = html.replace(/<input [^>]*>/u, '<fieldset>$&</fieldset>');
  expect.soft(allowed(group, open, fill, nested, '', query)).toBe(true);
  expect.soft(allowed(group, open, fill, nested.replace('<fieldset>', '<fieldset disabled>'), '', query)).toBe(false);
  for (const disabled of [false, true]) {
    const wrapped = html.replace(/<input [^>]*>/u, `<div aria-disabled="${disabled}"><span>$&</span></div>`);
    expect.soft(allowed(group, open, fill, wrapped, '', query), wrapped).toBe(!disabled);
  }
});

const scheduledQuery = 'atg-no-scheduled-task-41738';
const taskField = '<input type="text" role="textbox" placeholder="搜索定时任务/记录">';
const taskClear = '<button id="task-clear" aria-label="清除">清除</button>';
const taskSearch = (input: string, clear = taskClear) =>
  `<main data-testid="automation-workspace"><div>${input}${clear}</div><p>没有匹配的定时任务</p></main>`;

it.each([
  ['search-scheduled-tasks', 'verify-no-match', 'clear-search', scheduledQuery, taskField, undefined],
  ['inspect-public-pdfkit', 'close-pdfkit-details', 'clear-skills-search', '腾讯文档 PDFKit',
    '<input type="text" placeholder="搜索技能">', ''],
] as const)('%s 清理前重新核对当前可写查询与本次完整输入', (group, start, action, query, field, next) => {
  const panel = (html: string) => next === undefined ? taskSearch(html) : `<main>${html}</main>`;
  const clean = (value: string, html = panel(field), other?: string) =>
    allowed(group, start, action, html, value, next, other);
  expect(clean(query)).toBe(true);
  if (next === '') expect.soft(clean(query, '<section><div>' + field + '</div></section>')).toBe(true);
  for (const changed of [query + ' 补充', query.slice(0, -1), ' ' + query, '用户的新查询']) {
    expect.soft(clean(changed), changed).toBe(false);
  }
  const hidden = panel('<span hidden>' + field + '</span>' + field);
  expect.soft(clean(query, hidden, '旧查询'), '隐藏值无关').toBe(true);
  expect.soft(clean('用户的新查询', hidden, query), '隐藏框仍保留旧值').toBe(false);
  expect.soft(clean(query, panel(field + field), query), '重复可见查询').toBe(false);
  for (const blocked of [
    field.replace('<input', '<input readonly'), field.replace('<input', '<input disabled'),
    `<fieldset disabled>${field}</fieldset>`, `<div aria-disabled="true">${field}</div>`,
  ]) {
    expect.soft(clean(query, panel(blocked)), blocked).toBe(false);
  }
  const unrelated = next === undefined
    ? '<aside>' + field + '</aside>' + taskSearch('')
    : '<section role="dialog">' + field.replace('<input', '<input role="combobox"') + '</section>';
  expect.soft(clean(query, unrelated), '只有另一处查询仍匹配').toBe(false);
});

it('定时任务只点击当前工作区内的清除，外侧同名按钮不得代替', () => {
  const external = '<aside><button aria-label="清除">清除</button></aside>';
  const clean = (html: string) => allowed('search-scheduled-tasks', 'verify-no-match', 'clear-search', html, scheduledQuery);
  expect.soft(clean(external + taskSearch(taskField)), '前置同名按钮不干扰').toBe(true);
  expect.soft(clean(taskSearch(taskField) + external), '后置同名按钮不干扰').toBe(true);
  expect.soft(clean(external + taskSearch(taskField, '')), '目标清除按钮已消失').toBe(false);
  const clearAll = taskClear.replaceAll('清除', '清除全部记录');
  expect.soft(clean(taskSearch(taskField, clearAll)), '同一位置改为清除全部记录').toBe(false);
});

const team = '汽车行业内容创作专家团';
it.each([
  ['开场', 'team-open-expert-directory', 'team-search-automotive', '', team],
  ['清理', 'team-close-details', 'team-clear-search', team, ''],
])('专家查询%s只允许改写本次预期的可见查询', (_, start, fill, expected, next) => {
  const field = '<input type="text" placeholder="搜索专家">';
  const directory = (fields: string) => `<main><div role="tablist">
    <button role="tab" aria-selected="${expected === ''}">专家</button>
    <button role="tab" aria-selected="${expected !== ''}">专家团</button>
  </div>${fields}</main>`;
  const canFill = (value: string, prefix = '', previous?: string) => allowed(
    'inspect-automotive-editorial-team', start, fill, directory(prefix + field), value, next, previous,
  );
  const hidden = '<div hidden>' + field + '</div>';
  expect.soft(canFill(expected), '唯一可见的预期查询').toBe(true);
  expect.soft(canFill(expected, hidden, '另一个搜索词'), '忽略隐藏输入框').toBe(true);
  expect.soft(canFill(team + ' 其他资料'), '保留用户追加的内容').toBe(false);
  expect.soft(canFill('保留这个查询', hidden, expected), '隐藏输入框仍是预期值').toBe(false);
  expect.soft(canFill(expected, field, expected), '两个都可见时不能猜测').toBe(false);
});

it('周报表单只接受可编辑的标题，拒绝同值的备注和搜索框', () => {
  const name = '<input value="每周工作周报">';
  const form = `<section role="dialog"><h2>新建定时任务</h2>${name}
    <div role="textbox" contenteditable="true">梳理本周仓库中的 PR 与 Issue 情况，包括新增、已关闭及重点讨论。输出一份周报，涵盖主要进展、关键变更和待关注事项。</div>
    <button>重复：每周 周五</button><button>时间：17:00</button><button>取消</button></section>`;
  const verified = (html: string, title = '每周工作周报') =>
    allowed('preview-weekly-report-template', 'weekly-preview', 'weekly-cancel', html, title);
  expect(verified(form)).toBe(true);
  const heading = '<h2>新建定时任务</h2>';
  for (const changed of [
    '<h2>编辑定时任务</h2><p>新建定时任务</p>',
    '<h2>新建定时任务<span>旧版</span></h2>',
  ]) expect.soft(verified(form.replace(heading, changed)), changed).toBe(false);
  expect.soft(verified(form, '另一个任务')).toBe(false);
  for (const search of [
    name.replace('<input ', '<input role="searchbox" '),
    `<div role="search">${name}</div>`,
    `<search>${name}</search>`,
  ]) {
    expect.soft(verified(form.replace(name, name + search)), search).toBe(true);
    expect.soft(verified(form.replace(name, search)), search).toBe(false);
  }
  for (const state of ['readonly', 'disabled']) {
    expect.soft(verified(form.replace('<input ', `<input ${state} `)), state).toBe(false);
  }
  expect.soft(verified(form.replace(name, `<fieldset>${name}</fieldset>`))).toBe(true);
  expect.soft(verified(form.replace(name, `<fieldset disabled>${name}</fieldset>`))).toBe(false);
  expect.soft(verified(form.replace('<input ', '<input aria-label="任务名称" '))).toBe(true);
  expect.soft(verified(form.replace('<input ', '<input aria-label="备注" '))).toBe(false);
  const named = name.replace('<input ', '<input aria-label="任务名称" ');
  for (const field of [name, named]) {
    for (const disabled of [false, true]) {
      const wrapped = `<div aria-disabled="${disabled}"><span>${field}</span></div>`;
      expect.soft(verified(form.replace(name, wrapped)), wrapped).toBe(!disabled);
    }
  }
  expect.soft(verified(form.replace(name, named + named)), '两个同值标题').toBe(false);
  const conflicting = '<label for="task-name">备注</label>' + named.replace('<input ', '<input id="task-name" ');
  expect.soft(verified(form.replace(name, conflicting)), '标题同时标注为备注').toBe(false);
  for (const [caption, expected] of [['任务名称', true], ['备注', false]] as const) {
    const field = `<label for="field">${caption}</label><input id="field" `;
    expect.soft(verified(form.replace('<input ', field)), caption).toBe(expected);
  }
  const title = '<span id="caption">任务名称</span>';
  const note = '<span id="caption">备注</span>';
  for (const [labels, expected] of [
    [title, true], [note, false], [title + title, false], [title + note, false], [note + title, false],
  ] as const) {
    const linked = form.replace('<input ', `${labels}<input aria-labelledby="caption" `);
    expect.soft(verified(linked), labels).toBe(expected);
  }
  const both = form.replace('<input ', '<input aria-label="任务名称" ').replace('<div role="textbox"',
    '<input aria-label="备注" value="每周工作周报"><div role="textbox"');
  expect.soft(verified(both, '另一个任务')).toBe(false);
});
