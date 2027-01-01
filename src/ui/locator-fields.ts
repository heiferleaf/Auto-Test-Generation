import type { Assertion, Locator } from '../types/step';
import { editField, editSelect } from './editor-fields';

type Prefix = 'locator' | 'assertion.locator' | 'condition.locator';
const clues = [
  ['role', '角色'], ['name', '对象名称'], ['text', '可见文本'],
  ['testId', '测试标识'], ['css', 'CSS'], ['xpath', 'XPath'],
] as const;

/** Action names are already visible above the disclosure. Conditions have their own scope. */
export function locatorFields(prefix: Prefix, locator: Locator = {}): HTMLDetailsElement {
  const detail = document.createElement('details');
  detail.className = 'ui-shell-locator-path';
  detail.dataset.locatorPath = 'true';
  const title = document.createElement('summary');
  title.textContent = '完整定位';
  detail.appendChild(title);
  for (const [key, label] of clues) {
    if (key === 'name' && prefix === 'locator') continue;
    detail.appendChild(editField(prefix + '.' + key, label, locator[key] ?? ''));
    if (key === 'text') {
      detail.appendChild(editSelect(prefix + '.textExact', '文字匹配', [
        { value: 'contains', label: '包含' }, { value: 'exact', label: '完全相同' },
      ], locator.textExact ? 'exact' : 'contains'));
    }
  }
  return detail;
}

export function updateClue(locator: Locator | undefined, key: string, value: string): Locator {
  const copy = { ...locator };
  if (key === 'textExact') copy.textExact = value === 'exact';
  else {
    const field = clues.find(([name]) => name === key)?.[0];
    if (field) {
      if (value === '') delete copy[field];
      else copy[field] = value;
    }
  }
  return copy;
}

/** Remove a cleared scope only after all edits, so switching clues preserves the match mode. */
export function normalizeCheck(check: Assertion): Assertion {
  if (!check.locator || Object.keys(check.locator).some(key => key !== 'textExact')) return check;
  const { locator: _empty, ...unscoped } = check;
  return unscoped;
}
