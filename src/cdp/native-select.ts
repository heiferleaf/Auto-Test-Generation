import { validTextLocator, type Locator } from '../types/step';
import type { SelectOptions } from './contracts';
import { elementOperationSource } from './dom-query';
import { OPTION_POINTS, OPTION_ROWS } from './option-observation';
import { REQUIRE_EXPOSED_SOURCE } from './region-hit';

// Resolve native properties without invoking instance accessors installed by
// the host application. Reading a list must never dispatch a selection.
const SELECT_READER = `
  const getter = (prototype, key) => Function.call.bind(Object.getOwnPropertyDescriptor(prototype, key).get);
  const itemsOf = getter(HTMLSelectElement.prototype, 'options');
  const indexOfSelection = getter(HTMLSelectElement.prototype, 'selectedIndex');
  const optionLabel = getter(HTMLOptionElement.prototype, 'label');
  const optionValue = getter(HTMLOptionElement.prototype, 'value');
  const optionSelected = getter(HTMLOptionElement.prototype, 'selected');
  const optionIndex = getter(HTMLOptionElement.prototype, 'index');
  const groupLabel = getter(HTMLOptGroupElement.prototype, 'label');
  const hidden = node => {
    if (node.matches('[hidden], [inert], [aria-hidden="true" i]')) return true;
    const style = getComputedStyle(node);
    return style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
      style.contentVisibility === 'hidden' || style.opacity === '0';
  };
  // innerText includes hidden and unselected choices, even for a closed popup.
  const textOf = node => {
    if (node.localName !== 'select') return nativeObservationText(node);
    const item = itemsOf(node)[indexOfSelection(node)];
    if (!item) return '';
    for (let part = item; part && part !== node; part = part.parentElement) if (hidden(part)) return '';
    return optionLabel(item);
  };
`;

// The popup is normally closed, so options themselves need not have layout boxes.
// Resolve the control first. An option must never disambiguate two different forms.
function withNativeSelect(locator: Locator, operation: string): string {
  if (!locator || !validTextLocator(locator)) throw new Error('SELECT: 下拉框定位条件无效');
  return elementOperationSource(locator, `
    if (!el) {
      const combined = ['role', 'name', 'testId', 'text', 'css', 'xpath'].filter(key => loc[key] !== undefined).length > 1;
      throw new Error(combined ? 'SELECT: 没有同时匹配所有条件的可见下拉控件，请检查定位线索是否冲突' : 'SELECT: 未找到可见的下拉控件');
    }
    if (el.tagName !== 'SELECT') throw new Error('SELECT: 仅支持原生 select，自定义下拉请使用其实际操作步骤');
    if (el.hasAttribute('multiple')) throw new Error('SELECT: 当前步骤不支持原生多选 multiple');
    if (!visibleWithStyles(el, null, true)) throw new Error('SELECT: 控件不可见 visible=false');
    // Hosts can replace window.parent with a message proxy. Follow the owning DOM instead.
    let view = window;
    for (let depth = 0; view !== view.top; depth++) {
      const owner = view.frameElement;
      if (!owner) throw new Error('SELECT: 无法核实跨域子页面的宿主，未执行操作');
      if (!view.innerWidth || !view.innerHeight || !visibleWithStyles(owner, null, true) ||
          owner.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) {
        throw new Error('SELECT: 所在子页面不可见');
      }
      const next = owner.ownerDocument.defaultView;
      if (!next || next === view || depth >= 32) throw new Error('SELECT: 无法确认子页面归属');
      view = next;
    }
    let disabled = el.matches(':disabled');
    for (let node = el; node && !disabled; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
      disabled = node.matches('[aria-disabled="true" i]');
    }
    function* choices() {
      // Chromium also supports wrappers inside customizable selects. Cache their
      // inherited state for this pass instead of climbing every path for every row.
      const scopes = new Map([[el, { group: null, hidden: false, disabled }]]);
      for (const item of itemsOf(el)) {
        const path = [];
        let parent = item.parentElement;
        while (parent && !scopes.has(parent)) {
          path.push(parent);
          parent = parent.parentElement;
        }
        if (!parent) continue;
        let scope = scopes.get(parent);
        while (path.length) {
          const node = path.pop();
          scope = {
            group: node.localName === 'optgroup' ? node : scope.group,
            hidden: scope.hidden || hidden(node),
            disabled: scope.disabled || node.matches('optgroup[disabled], [aria-disabled="true" i]'),
          };
          scopes.set(node, scope);
        }
        if (scope.hidden || hidden(item)) continue;
        yield { item, group: scope.group, disabled: scope.disabled || item.matches('[disabled], [aria-disabled="true" i]') };
      }
    }
    // Keep label, value and group indivisible even when writing by a short key.
    const describe = ({ item, group, disabled }) => ({
      label: optionLabel(item), value: optionValue(item), group: group ? groupLabel(group) : null,
      selected: optionSelected(item), disabled,
    });
    const rowSize = row => {
      let size = 0;
      for (const text of [row.label, row.value, row.group ?? '']) {
        for (const point of text) if (++size > ${OPTION_POINTS}) return size;
      }
      return size;
    };
    ${operation}
  `, { modalScope: true, requireUnique: true, controlReader: SELECT_READER, strictIdentity: true, intersectXPath: true });
}

/** Stop at the first row of the next page. Never ship a partial label or value as a usable selector. */
export function nativeOptionsSource(locator: Locator, offset = 0): string {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('SELECT: 无效的选项偏移');
  const read = withNativeSelect(locator, `
    const offset = ${offset};
    const options = [];
    let index = 0, points = 0;
    for (const choice of choices()) {
      if (index++ < offset) continue;
      if (options.length === ${OPTION_ROWS}) return { disabled, options, nextOffset: offset + options.length };
      const row = describe(choice);
      points += rowSize(row);
      if (points > ${OPTION_POINTS}) {
        if (!options.length) throw new Error('SELECT: 单个选项超过 ${OPTION_POINTS} 个码点，不能用截断内容选择');
        return { disabled, options, nextOffset: offset + options.length };
      }
      options.push(row);
    }
    return { disabled, options, nextOffset: null };
  `);
  // A native guest must not retain CDP exception objects for expected lookup failures.
  return `(() => {
    try { return ${read}; }
    catch (error) { return { readError: String(error?.message || '下拉选项读取失败') }; }
  })()`;
}

/** Choose the exact node even with repeated values. A synchronous change handler
 * may veto the edit; never advance to a submit step with a different selection. */
export function nativeSelectSource(locator: Locator, option: string, options?: SelectOptions): string {
  const by = options?.by ?? 'value';
  if (by !== 'value' && by !== 'label') throw new Error(`SELECT: 未知选择方式 ${by}`);
  if (typeof option !== 'string') throw new Error('SELECT: 选项必须是字符串');
  return withNativeSelect(locator, `
    if (disabled) throw new Error('SELECT: 控件已禁用 disabled');
    let match;
    for (const choice of choices()) {
      if (${by === 'value' ? 'optionValue' : 'optionLabel'}(choice.item) !== ${JSON.stringify(option)}) continue;
      if (match) throw new Error('SELECT: 选项不唯一 option');
      match = choice;
    }
    if (!match) throw new Error('SELECT: 选项缺失 option');
    if (match.disabled) throw new Error('SELECT: 选项已禁用 disabled');
    const row = describe(match);
    if (rowSize(row) > ${OPTION_POINTS}) throw new Error('SELECT: 单个选项超过 ${OPTION_POINTS} 个码点，不能选择');
    const selected = match.item;
    const initialValue = row.value;
    (${REQUIRE_EXPOSED_SOURCE})(el, 'SELECT');
    const setter = Object.getOwnPropertyDescriptor(el.ownerDocument.defaultView.HTMLSelectElement.prototype, 'selectedIndex').set;
    setter.call(el, optionIndex(selected));
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (el.isConnected && (itemsOf(el)[indexOfSelection(el)] !== selected || optionValue(selected) !== initialValue)) {
      throw new Error('SELECT: 软件未保留所选项，已派发选择事件，请先核对结果，不要重试');
    }
    return initialValue;
  `);
}
