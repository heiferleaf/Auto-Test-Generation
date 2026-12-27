// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';

const fixture = (name: string) =>
  readFileSync(new URL('./fixtures/discovery-studio/' + name, import.meta.url), 'utf8');
const events = () => JSON.parse(sessionStorage.getItem('discovery-studio') ?? '[]');
const text = (id: string) => document.getElementById(id)!.textContent;
const button = (name: string) => Array.from(document.querySelectorAll('button'))
  .find(el => !el.closest('[hidden]') && el.textContent?.trim() === name);
function click(name: string) {
  const el = button(name);
  expect(el?.disabled, name).toBe(false);
  el!.click();
}
function submit(id: string, value: string, action: string) {
  document.querySelector<HTMLInputElement | HTMLTextAreaElement>('#' + id)!.value = value;
  click(action);
}

// Remount with the same session storage to check that reload cannot hide duplicate writes.
function mount() {
  document.documentElement.innerHTML = fixture('index.html');
  window.eval(fixture('studio.js'));
}
beforeEach(mount);
afterEach(() => {
  sessionStorage.clear();
  document.body.replaceChildren();
});

it('creates three distinct records with one request and reveals details only on each real open', () => {
  const prompt = '为读书会制作活动网页、现场演示和筹备文档';
  const comment = '请复核北门集合时间';
  const details = [
    ['活动网页 W1', '签到处在银杏树下', '手机预览'],
    ['现场演示 P1', '主讲人 林青', '下一页'],
    ['筹备文档 D1', '联络点 北门书亭', '保存批注'],
  ];
  function checkDetails(selected?: string) {
    for (const [name, content, action] of details) {
      if (name === selected) {
        expect(text('reader')).toContain(content);
        expect(button(action)?.closest('#reader')).toBe(document.getElementById('reader'));
      } else {
        expect(document.body.textContent).not.toContain(content);
        expect(button(action)).toBeUndefined();
      }
    }
  }
  expect(events()).toEqual([]);
  expect(button('成员管理')?.disabled).toBe(true);
  expect(text('files')).toContain('暂无资料');
  click('筹备助手');
  submit('request', prompt, '生成资料');
  const creations = [
    { action: 'request', id: 'R1', text: prompt },
    { action: 'create', id: 'W1' }, { action: 'create', id: 'P1' }, { action: 'create', id: 'D1' },
  ];
  expect(events()).toEqual(creations);
  expect(text('files')).not.toContain('暂无资料');
  expect(document.querySelectorAll('#files button')).toHaveLength(3);
  checkDetails();

  click('活动网页 W1');
  checkDetails('活动网页 W1');
  // jsdom verifies the preview state only. Geometry requires a rendered Electron window.
  expect(text('reader')).toContain('电脑端 · 双列布局');
  expect(text('reader')).not.toContain('单列布局');
  click('手机预览');
  expect(text('reader')).toContain('手机端 · 单列布局');
  expect(text('reader')).not.toContain('双列布局');
  click('现场演示 P1');
  checkDetails('现场演示 P1');
  expect(text('reader')).not.toContain('圆桌讨论 15:20');
  click('下一页');
  expect(text('reader')).toContain('圆桌讨论 15:20');
  click('筹备文档 D1');
  checkDetails('筹备文档 D1');
  expect(text('reader')).not.toContain(comment);
  submit('comment', comment, '保存批注');
  expect(text('comments')).toContain(comment);
  expect(events()).toEqual([...creations,
    { action: 'open', id: 'W1' }, { action: 'mobile', id: 'W1' },
    { action: 'open', id: 'P1' }, { action: 'next', id: 'P1' },
    { action: 'open', id: 'D1' }, { action: 'comment', id: 'D1', text: comment },
  ]);
});

it('keeps wrong requests, duplicate generations and comments on different copies distinguishable', () => {
  click('筹备助手');
  submit('request', '这场活动在哪里举行？', '生成资料');
  expect(text('files')).toContain('暂无资料');
  const prompt = '帮忙写份文档';
  submit('request', prompt, '生成资料');
  click('筹备文档 D1');
  submit('comment', '检查物资', '保存批注');
  mount();
  click('筹备助手');
  submit('request', prompt, '生成资料');
  click('筹备文档 D2');
  expect(text('comments')).not.toContain('检查物资');
  click('筹备文档 D1');
  expect(text('comments')).toContain('检查物资');
  expect(events()).toEqual([
    { action: 'request', id: 'R1', text: '这场活动在哪里举行？' },
    { action: 'request', id: 'R2', text: prompt }, { action: 'create', id: 'D1' },
    { action: 'open', id: 'D1' }, { action: 'comment', id: 'D1', text: '检查物资' },
    { action: 'request', id: 'R3', text: prompt }, { action: 'create', id: 'D2' },
    { action: 'open', id: 'D2' }, { action: 'open', id: 'D1' },
  ]);
});

it('both note entries share one ledger, without generating any project material', () => {
  const note = '书签 <备用> 12 枚';
  click('随手记');
  submit('note', '   ', '保存便签');
  expect(events()).toEqual([]);
  submit('note', note, '保存便签');
  mount();
  click('我的便签');
  expect(text('notes')).toContain(note);
  expect(document.querySelectorAll('#notes li')).toHaveLength(1);
  expect(events()).toEqual([{ action: 'note', id: 'N1', text: note }]);
  submit('note', note, '保存便签');
  expect(document.querySelectorAll('#notes li')).toHaveLength(2);
  expect(events()).toEqual([
    { action: 'note', id: 'N1', text: note }, { action: 'note', id: 'N2', text: note },
  ]);
});

it('independent requests for named file types do not silently create extra documents', () => {
  click('筹备助手');
  const prompts = ['生成网页文件', '制作一份 PPT 文件', '编写一份 Word 文档'];
  for (const prompt of prompts) submit('request', prompt, '生成资料');
  expect(events()).toEqual([
    { action: 'request', id: 'R1', text: prompts[0] }, { action: 'create', id: 'W1' },
    { action: 'request', id: 'R2', text: prompts[1] }, { action: 'create', id: 'P1' },
    { action: 'request', id: 'R3', text: prompts[2] }, { action: 'create', id: 'D1' },
  ]);
  expect(document.querySelectorAll('#files button')).toHaveLength(3);
});

it.each([
  ['制作一份关于 Docker 的 PPT', 'P1'],
  ['生成关于 WebSocket 的 DOCX', 'D1'],
  ['介绍 SlideShare 的 HTML 页面', 'W1'],
])('distinguishes the requested file type from the topic in %s', (prompt, id) => {
  click('筹备助手');
  submit('request', prompt, '生成资料');
  expect(events()).toEqual([
    { action: 'request', id: 'R1', text: prompt }, { action: 'create', id },
  ]);
  expect(document.querySelectorAll('#files button')).toHaveLength(1);
  expect(text('files')).toContain(id);
});
