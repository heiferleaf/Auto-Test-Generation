// @vitest-environment jsdom
// 通过 jsdom 的 DOM 事件验证动作目标、合并输入和条件点选。

import { describe, it, expect, beforeEach } from 'vitest';
import { RECORD_INJECT, RECORD_DRAIN, PICK_INJECT, PICK_DRAIN, PICK_STOP, REC_BUF, PICK_RESULT } from '../src/recorder/inject';

function setupNestedButton() {
  // 点击图标时，动作录制归属外层按钮。
  const btn = document.createElement('button');
  btn.id = 'submit-btn';
  btn.setAttribute('aria-label', '提交');
  const span = document.createElement('span');
  span.className = 'icon';
  const i = document.createElement('i');
  i.textContent = 'ok';
  span.appendChild(i);
  btn.appendChild(span);
  document.body.appendChild(btn);
  return { btn, span, i };
}

// 在 window 环境中执行录制注入脚本。
function runInWindow(code: string): void {
  // eslint-disable-next-line no-new-func
  new Function(code)();
}

// DRAIN 返回本轮录制结果。
function evalInWindow(code: string): unknown {
  // eslint-disable-next-line no-new-func
  return new Function('return ' + code)();
}

function fireClick(el: Element) {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}

function fireInput(el: HTMLInputElement, value: string) {
  el.value = value;
  el.dispatchEvent(new InputEvent('input', { bubbles: true }));
}

describe('B5 DOM 录制与条件点选', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    // 同一个 document 复用监听器，每次单独清空缓冲。
    (window as any)[REC_BUF] = [];
  });

  it('点击嵌套图标时记录按钮的名称和 ID 定位', () => {
    const { btn, i } = setupNestedButton();
    const other = btn.cloneNode(true) as HTMLButtonElement;
    other.id = 'another-submit-btn';
    btn.before(other);
    runInWindow(RECORD_INJECT);
    fireClick(i);
    const events = evalInWindow(RECORD_DRAIN) as any[];
    expect(events).toHaveLength(1);
    const loc = events[0].locator;
    expect(loc.name).toBe('提交');
    const matches = () => document.querySelectorAll(loc.css);
    expect(matches()).toHaveLength(1);
    expect(matches()[0]).toBe(btn);
    btn.id = 'renamed-submit-btn';
    expect(matches()).toHaveLength(0);
    btn.id = 'submit-btn';
    expect(matches()[0]).toBe(btn);
    expect(btn.type).toBe('submit');
    btn.type = 'button';
    expect(matches()).toHaveLength(0);
  });

  it('连续输入拼音和中文终值，保留一个 fill 及正确输入框', () => {
    const inp = document.createElement('input');
    inp.id = 'msg';
    inp.setAttribute('aria-label', '消息正文');
    document.body.appendChild(inp);
    runInWindow(RECORD_INJECT);
    fireInput(inp, 'n');
    fireInput(inp, 'ni');
    fireInput(inp, 'ni ');
    fireInput(inp, '你好');
    const events = evalInWindow(RECORD_DRAIN) as any[];
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('fill');
    expect(events[0].params.value).toBe('你好');
    expect(events[0].locator.name).toBe('消息正文');
    expect(events[0].locator.css).toBe('#msg');
  });

  it('切换输入框时分别记录两个 fill', () => {
    const a = document.createElement('input');
    a.id = 'a'; a.setAttribute('aria-label', 'A');
    const b = document.createElement('input');
    b.id = 'b'; b.setAttribute('aria-label', 'B');
    document.body.appendChild(a);
    document.body.appendChild(b);
    runInWindow(RECORD_INJECT);
    fireInput(a, 'aa');
    fireInput(b, 'bb');
    const events = evalInWindow(RECORD_DRAIN) as any[];
    expect(events).toHaveLength(2);
    expect(events[0].locator.name).toBe('A');
    expect(events[1].locator.name).toBe('B');
  });

  it('先点击再填值，事件保持原有顺序', () => {
    const btn = document.createElement('button');
    btn.setAttribute('aria-label', '提交');
    const inp = document.createElement('input');
    inp.id = 'x'; inp.setAttribute('aria-label', 'X');
    document.body.appendChild(btn);
    document.body.appendChild(inp);
    runInWindow(RECORD_INJECT);
    fireClick(btn);
    fireInput(inp, 'hi');
    const events = evalInWindow(RECORD_DRAIN) as any[];
    expect(events.map((e) => e.type)).toEqual(['click', 'fill']);
  });

  it('PICK_INJECT keeps the exact icon selected as a condition, while action recording retains its button ancestor', () => {
    const { i } = setupNestedButton();
    i.setAttribute('aria-label', 'Picked condition icon');
    i.setAttribute('data-testid', 'picked-condition-icon');
    // jsdom has no layout; this fixture represents a visible icon, not a zero-size surface.
    Object.defineProperty(i, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect(36, 20, 18, 18) });
    runInWindow(PICK_INJECT);
    fireClick(i);
    const res = evalInWindow(PICK_DRAIN) as any;
    expect(res).toBeTruthy();
    expect(res.name).toBe('Picked condition icon');
    expect(res.testId).toBe('picked-condition-icon');
    expect(document.querySelector(res.css)).toBe(i);
    expect((window as any)[PICK_RESULT]).toBeNull();
  });

  it('取消点选后，点击正常触发业务且不生成点选结果', () => {
    runInWindow(PICK_INJECT);
    const { btn } = setupNestedButton();
    let submitted = 0;
    btn.addEventListener('click', () => { submitted++; });
    runInWindow(PICK_STOP);
    fireClick(btn);
    expect(submitted).toBe(1);
    expect((window as any)[PICK_RESULT]).toBeNull();
  });
});
