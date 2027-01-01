import type { Locator } from '../types/step';
import { REQUIRE_VISIBLE_FRAME_HOSTS } from './frame-hit-point';
import { REQUIRE_EXPOSED_SOURCE } from './region-hit';
import { elementOperationSource } from './dom-query';

/** Textarea.value normalizes line endings before applying the UTF-16 length limit.
 * Both the page and the guest must check the current limit again after beforeinput. */
export const TEXTAREA_VALUE_SOURCE = String.raw`(el, requested) => {
  if (el.localName !== 'textarea') return null;
  const value = requested.replace(/\r\n?/g, '\n');
  const check = () => {
    if (el.maxLength >= 0 && value.length > el.maxLength) {
      throw new Error('FILL: 输入内容超过文本框长度上限，未填入');
    }
    if (value.includes('\0')) throw new Error('FILL: 文本框无法完整保留空字符，未填入');
  };
  return { value, check };
}`;

/** Reject invalid data before dispatch. HTML color values are returned in lower case. */
export const NATIVE_INPUT_VALUE_SOURCE = `(el, value) => {
  if (el.localName !== 'input' || !/^(color|date|datetime-local|month|range|time|week)$/.test(el.type)) return null;
  const next = el.type === 'color' ? value.trim().toLowerCase() : value.trim();
  const probe = el.cloneNode(false);
  probe.value = next;
  if (probe.value !== next) throw new Error('FILL: 值不符合当前输入控件的格式');
  return next;
}`;

/** Keep the edit inside the selected renderer even when another WebContents owns keyboard input. */
export function nativeFillSource(locator: Locator, value: string): string {
  const lookup = elementOperationSource(locator, 'return { el, visibleOf, nameOf };', {
    modalScope: true, requireUnique: true, visibleOnly: true, strictIdentity: true, intersectXPath: true,
  });
  return `(() => {
    const resolve = () => ${lookup};
    const { el, visibleOf, nameOf } = resolve();
    if (!el || !visibleOf(el)) throw new Error('FILL: 未找到可见的编辑控件');
    const requested = ${JSON.stringify(value)};
    const textarea = (${TEXTAREA_VALUE_SOURCE})(el, requested);
    const value = textarea?.value ?? (${NATIVE_INPUT_VALUE_SOURCE})(el, requested) ?? requested;
    const doc = el.ownerDocument;
    // A form moved into another document retains the prototypes of its original window.
    const input = el.localName === 'input';
    const field = input || el.localName === 'textarea';
    const form = field ? el.form : null;
    const identity = () => JSON.stringify([el.type, el.getAttribute('name'), el.getAttribute('data-testid'), nameOf(el) || el.placeholder]);
    const original = identity();
    const requireExposed = ${REQUIRE_EXPOSED_SOURCE};
    const editable = () => {
      ${REQUIRE_VISIBLE_FRAME_HOSTS}
      if (!el.isConnected || !visibleOf(el) || el.editContext || el.matches(':disabled') || el.readOnly) return false;
      requireExposed(el, 'FILL');
      for (let parent = el; parent; parent = parent.parentElement || parent.getRootNode().host) {
        if (parent.matches('[aria-disabled="true" i],[aria-readonly="true" i]')) return false;
      }
      if (field && el.form !== form) return false;
      if (input && /^(hidden|file|checkbox|radio|button|submit|reset|image)$/.test(el.type)) return false;
      return field || el.isContentEditable;
    };
    if (!editable()) throw new Error('FILL: 目标不可编辑或为只读');
    // Both focus and beforeinput run application callbacks. Even an attached,
    // focused element can have been rebound to another row in the meantime.
    const focused = () => el.getRootNode().activeElement === el && editable() && original === identity() && resolve().el === el;
    el.focus();
    if (!focused()) throw new Error('FILL: 焦点或编辑对象已变化');
    textarea?.check();
    const selectContents = () => {
      const range = doc.createRange();
      range.selectNodeContents(el);
      const selection = doc.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    };
    if (!field) selectContents();
    const inputType = value === '' ? 'deleteContentBackward' : 'insertText';
    const event = new InputEvent('beforeinput', {
      bubbles: true, composed: true, cancelable: true, inputType, data: value === '' ? null : value,
    });
    if (!el.dispatchEvent(event)) throw new Error('FILL: 应用取消输入');
    if (!focused()) throw new Error('FILL: 输入前编辑对象的身份或焦点已变化');
    if (field) {
      textarea?.check();
      const prototype = input ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, value);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType, data: event.data }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      // Chromium's editing command uses this document's selection and emits its own input event.
      // A guest CDP Input command can instead write into a focused field in the embedding window.
      selectContents();
      let command = value === '' ? 'delete' : 'insertText';
      let argument = value;
      if (/[\\r\\n\\t]|^ | $|  /.test(value)) {
        // Blink inserts each line of insertText separately. Serialize plain text through DOM
        // nodes so a multiline replacement is one edit and user text can never supply markup.
        const fragment = doc.createElement('div');
        fragment.innerText = value;
        if (value.endsWith('\\n')) fragment.append(doc.createElement('br'));
        command = 'insertHTML';
        argument = fragment.innerHTML;
      }
      // Blink may turn ordinary spaces into NBSP while inserting a fragment. A scoped
      // rendering effect preserves characters during the edit without changing the author's style attribute.
      const preserveSpaces = command === 'insertHTML' && /[ \\t]/.test(value)
        && !['pre', 'pre-wrap', 'break-spaces'].includes(getComputedStyle(el).whiteSpace);
      const spacing = preserveSpaces ? el.animate({ whiteSpace: ['pre-wrap', 'pre-wrap'] }, { fill: 'both' }) : null;
      try {
        if (!doc.execCommand(command, false, argument)) throw new Error('FILL: 编辑命令未完成，结果未确认');
      } finally {
        spacing?.cancel();
      }
    }
    // A single microtask can run before nested updates from the input handler.
    // Cross one task boundary for textarea readback, without a fixed sleep.
    const settled = textarea ? new Promise(resolve => doc.defaultView.setTimeout(resolve, 0)) : Promise.resolve();
    return settled.then(() => {
      let actual = field ? el.value : el.innerText;
      if (!field && [...el.childNodes].every(n => n.nodeType === Node.TEXT_NODE || n.nodeName === 'BR')) {
        // Chromium represents an empty caret line with a final BR, including after a trailing newline.
        const children = [...el.childNodes];
        if (el.lastChild?.nodeName === 'BR') children.pop();
        actual = children.map(n => n.nodeName === 'BR' ? '\\n' : n.textContent).join('');
      }
      if (!el.isConnected || actual !== value) throw new Error('FILL: 输入已派发，目标最终内容与期望不符，未重试。结果未确认，请勿自动重发');
    });
  })()`;
}
