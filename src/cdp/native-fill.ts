import type { Locator } from '../types/step';
import { elementOperationSource } from './dom-query';

/** Keep the edit inside the selected renderer even when another WebContents owns keyboard input. */
export function nativeFillSource(locator: Locator, value: string): string {
  return elementOperationSource(locator, `
    if (!el || !visibleOf(el)) throw new Error('FILL: 未找到可见的编辑控件');
    const value = ${JSON.stringify(value)};
    const doc = el.ownerDocument;
    const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
    const editable = () => {
      if (!el.isConnected || !visibleOf(el) || el.editContext || el.matches(':disabled') || el.readOnly) return false;
      for (let parent = el; parent; parent = parent.parentElement || parent.getRootNode().host) {
        if (parent.matches('[aria-disabled="true" i],[aria-readonly="true" i]')) return false;
      }
      if (el instanceof HTMLInputElement && /^(hidden|file|checkbox|radio|button|submit|reset|image)$/.test(el.type)) return false;
      return field || el.isContentEditable;
    };
    if (!editable()) throw new Error('FILL: 目标不可编辑或为只读');
    const focused = () => el.getRootNode().activeElement === el && editable();
    el.focus();
    if (!focused()) throw new Error('FILL: 焦点或编辑对象已变化');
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
    if (!focused()) throw new Error('FILL: 应用已切换编辑对象');
    if (field) {
      const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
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
    // Let input listeners publish their immediate model updates before reporting success.
    return Promise.resolve().then(() => {
      let actual = field ? el.value : el.innerText;
      if (!field && [...el.childNodes].every(n => n.nodeType === Node.TEXT_NODE || n.nodeName === 'BR')) {
        // Chromium represents an empty caret line with a final BR, including after a trailing newline.
        const children = [...el.childNodes];
        if (el.lastChild?.nodeName === 'BR') children.pop();
        actual = children.map(n => n.nodeName === 'BR' ? '\\n' : n.textContent).join('');
      }
      if (!el.isConnected || actual !== value) throw new Error('FILL: 输入已派发，目标最终内容与期望不符，未重试');
    });
  `, { modalScope: true, requireUnique: true, visibleSemanticOnly: true });
}
