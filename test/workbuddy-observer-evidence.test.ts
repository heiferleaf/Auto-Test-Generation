import { expect, it } from 'vitest';
import { independentDom } from './helpers/independent-dom';
import { workBuddyPhases } from './helpers/workbuddy-flow-observer';

function observe(phase: string, html: string, clearInput = false) {
  const expression = workBuddyPhases.find(([key]) => key === phase)![1];
  const { window } = independentDom(html);
  try {
    const field = window.document.querySelector('textarea');
    if (clearInput) {
      expect(field.defaultValue).not.toBe('');
      field.value = '';
    }
    const result = window.eval(expression);
    if (clearInput) expect(field.value).toBe('');
    return result;
  } finally { window.close(); }
}

it('定时任务无匹配不得借用工作区其他位置的提示或忽略当前列表记录', () => {
  const empty = '<p>没有匹配的定时任务</p>';
  const read = (body: string) => observe('scheduleEmpty', `<main data-testid="automation-workspace">
    <input placeholder="搜索定时任务/记录" value="atg-no-scheduled-task-41738">${body}</main>`);
  const sidebar = `<aside>${empty}</aside>`;
  expect(read(empty)).toBe(true);
  expect.soft(read(sidebar)).toBe(false);
  for (const rows of [
    '<div role="row"><span role="cell">每周工作周报</span><span role="cell">已暂停</span></div>',
    '<ul><li><h3>每周工作周报</h3><small>运行中</small></li></ul>',
  ]) {
    expect.soft(read(sidebar + rows), rows).toBe(false);
    expect.soft(read(rows + empty), rows).toBe(false);
    expect.soft(read(`<div hidden>${rows}</div>` + empty), rows).toBe(true);
    expect.soft(read(`<aside>${rows}</aside>` + empty), rows).toBe(true);
  }
});

it.each(['scheduleRestored', 'scheduleListBeforeTemplate', 'scheduleListAfterCancel'])(
  '%s 只接受当前列表的分组，不能借用旁栏或尚在加载的列表', phase => {
    const headings = '<span>全部 (12)</span><span>已暂停 (3)</span>';
    const read = (body: string) => observe(phase, `<main data-testid="automation-workspace">
      <input placeholder="搜索定时任务/记录">${body}</main>`);
    expect(read(headings)).toBe(true);
    expect.soft(read(`<aside>${headings}</aside><div>全部</div>`)).toBe(false);
    // These fixtures expose group labels outside the task rows. A record's status is local to that row.
    for (const record of [
      '<div role="row"><span role="cell">日报</span><span role="cell">已暂停</span></div>',
      '<ul><li>日报<span role="status">已暂停</span></li></ul>',
    ]) {
      expect.soft(read('<span>全部</span>' + record), record).toBe(false);
      expect.soft(read(headings + record), record).toBe(true);
    }
    for (const busy of ['<div aria-busy="true"></div>', '<div role="status">加载中…</div>', '<p>加载中…</p>']) {
      expect.soft(read(headings + busy), busy).toBe(false);
      expect.soft(read(headings + `<aside>${busy}</aside>`), busy).toBe(true);
      expect.soft(read(headings + `<div hidden>${busy}</div>`), busy).toBe(true);
    }
  },
);

it.each(['scheduleListBeforeTemplate', 'scheduleListAfterCancel'])(
  '%s 不能用筛选后的日报列表证明没有同名周报', phase => {
    // Only the current list's visible search field can establish an active query.
    const { window } = independentDom(`<main data-testid="automation-workspace">
      <div><input placeholder="搜索定时任务/记录" value="旧查询"></div>
      <span>全部 (1)</span><span>已暂停 (1)</span>
      <div role="row"><span role="cell">日报</span><span role="status">已暂停</span></div></main>`);
    try {
      const expression = workBuddyPhases.find(([key]) => key === phase)![1];
      const field = window.document.querySelector('input');
      field.value = '日报';
      expect.soft(window.eval(expression), '当前显示筛选结果').toBe(false);
      expect(field.value).toBe('日报');
      field.value = '';
      expect.soft(window.eval(expression), '已清空，初始属性仍有旧值').toBe(true);
      field.value = '日报';
      field.parentElement.hidden = true;
      expect.soft(window.eval(expression), '隐藏旧查询框').toBe(true);
      field.remove();
      expect.soft(window.eval(expression), '未显示查询框').toBe(true);
    } finally { window.close(); }
  },
);

it('周报表单以对话框标题为准，不能借用旁边的同文提示', () => {
  const form = (heading: string) => `<section role="dialog">${heading}
    <input value="每周工作周报">
    <textarea>梳理本周仓库中的 PR 与 Issue 情况，整理主要进展、关键变更和待关注事项。</textarea>
    <button>重复：每周 周五</button><button>时间：17:00</button></section>`;
  const read = (heading: string) => observe('weeklyTemplateForm', form(heading));
  expect(read('<h2>新建定时任务</h2>')).toBe(true);
  const split = '<h2><span>新建</span><span>定时任务</span></h2>';
  expect.soft(read(split)).toBe(true);
  expect.soft(read('<div role="heading"><span>新建</span><span>定时任务</span></div>')).toBe(true);
  // The fixture uses native headings, role=heading, or an explicit header/div title block.
  const header = '<header><span>新建定时任务</span></header>';
  expect.soft(read(header)).toBe(true);
  expect.soft(read(header + header)).toBe(false);
  expect.soft(read(header + header.replace('<header>', '<header hidden>'))).toBe(true);
  expect.soft(read('<header><span>新建</span><span>定时任务</span></header>')).toBe(true);
  expect.soft(read('<div>新建定时任务</div><div>新建定时任务</div>')).toBe(false);
  expect.soft(read(split + split)).toBe(false);
  expect.soft(read('<h2>新建定时任务</h2>' + split)).toBe(false);
  expect.soft(read(split.replace('</h2>', '<span>旧版</span></h2>'))).toBe(false);
  expect.soft(read('<h2>编辑定时任务</h2><p>新建定时任务</p>')).toBe(false);
  expect.soft(read('<h2>新建定时任务</h2><h2>新建定时任务</h2>')).toBe(false);
  expect.soft(read('<div role="heading">新建定时任务<span>旧版</span></div>')).toBe(false);
  expect.soft(read('<div>编辑定时任务</div><span>新建定时任务</span>')).toBe(false);
  expect.soft(read('<div>新建定时任务</div>')).toBe(true);
});

it('专家团详情不读取已清空的输入框初始标题或正文', () => {
  const title = '汽车行业内容创作专家团';
  const body = '比亚迪汉EV的深度评测图文文章';
  const dialog = (heading: string, example: string) =>
    `<div role="dialog">${heading}<p>汽车主笔</p><b>内容质检官</b>${example}</div>`;
  const heading = `<h2>${title}</h2>`, example = `<p>${body}</p>`;
  expect(observe('editorialTeamDetails', dialog(heading, example))).toBe(true);
  // A plain caption in this dialog is a run of spans before the first body paragraph.
  for (const [plain, valid] of [
    [`<span>${title}</span><span>旧版</span>`, false],
    [`<span>${title}</span><span hidden>旧版</span>`, true],
    [`<span><span>${title}</span></span><span>旧版</span>`, false],
    [`<span><span>${title}</span></span><span hidden>旧版</span>`, true],
    ['<span>汽车行业</span><span>内容创作专家团</span>', true],
  ] as const) {
    for (const html of [plain, `<div>${plain}</div>`]) {
      expect.soft(observe('editorialTeamDetails', dialog(html, example)), html).toBe(valid);
    }
  }
  expect.soft(observe('editorialTeamDetails', dialog(heading, `<textarea>${body}</textarea>`), true)).toBe(false);
  expect.soft(observe('editorialTeamDetails', dialog(`<textarea>${title}</textarea>`, example), true)).toBe(false);
});

it.each(['scheduleListBeforeTemplate', 'scheduleListAfterCancel'])(
  '%s 依据列表标题的完整内容排除旧版，标题边界不明时保留同名冲突', phase => {
    const list = (row: string) => `<main data-testid="automation-workspace">
      <span>全部 (12)</span><span>已暂停 (3)</span><ul><li>${row}</li></ul></main>`;
    const name = '<span>每周</span><span>工作周报</span>', suffix = '<span>旧版</span>';
    // A native button or role=button identifies an independent action inside a cell.
    // Generic spans remain caption fragments, including a visible version suffix.
    for (const control of ['button', 'div role="button"']) {
      const button = (caption: string) => `<${control}>${caption}</${control.split(' ')[0]}>`;
      const cell = (buttons: string) => list(`<div role="cell">${buttons}</div>`);
      expect.soft(observe(phase, cell(button(name) + button('删除'))), control).toBe(false);
      expect.soft(observe(phase, cell(button(name + suffix) + button('删除'))), control).toBe(true);
      expect.soft(observe(phase, cell(button('每周') + button('工作周报'))), control).toBe(true);
    }
    for (const [row, clear] of [
      [`<h3>${name}${suffix}</h3>`, true],
      [`<div role="heading"><span>每周工作周报</span>${suffix}</div>`, true],
      [`<h3>${name}</h3>${suffix}`, false],
      [name + suffix, false],
      [name + '<small>已暂停</small>', false],
    ] as const) expect.soft(observe(phase, list(row)), row).toBe(clear);
  },
);
