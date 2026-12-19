import type { Locator } from '../types/step';
import type { SelectOptions } from './adapter';
import { elementOperationSource } from './dom-query';

/** Native select has one value mutation and one input/change pair, shared by page and webview. */
export function nativeSelectSource(locator: Locator, option: string, options?: SelectOptions): string {
  const by = options?.by ?? 'value';
  if (by !== 'value' && by !== 'label') throw new Error(`SELECT: 未知选择方式 ${by}`);
  if (typeof option !== 'string') throw new Error('SELECT: 选项必须是字符串');
  return elementOperationSource(locator, `
    if (!el) throw new Error('SELECT: 未找到可见的下拉控件');
    if (el.tagName !== 'SELECT') throw new Error('SELECT: 仅支持原生 select，自定义下拉请使用其实际操作步骤');
    if (el.multiple) throw new Error('SELECT: 当前步骤不支持原生多选 multiple');
    if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') throw new Error('SELECT: 控件已禁用 disabled');
    if (!visibleOf(el)) throw new Error('SELECT: 控件不可见 visible=false');
    const matches = [...el.options].filter(item => item[${JSON.stringify(by)}] === ${JSON.stringify(option)});
    if (matches.length !== 1) throw new Error('SELECT: 选项缺失或不唯一 option');
    const selected = matches[0];
    if (selected.disabled || selected.closest('optgroup:disabled')) throw new Error('SELECT: 选项已禁用 disabled');
    // The label identifies an option node even when another option has the same value.
    const setter = Object.getOwnPropertyDescriptor(el.ownerDocument.defaultView.HTMLSelectElement.prototype, 'selectedIndex').set;
    setter.call(el, selected.index);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return selected.value;
  `, { modalScope: true, requireUnique: true, visibleSemanticOnly: true });
}
