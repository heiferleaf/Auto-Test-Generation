import type { Locator } from '../types/step';
import { CLICK_HANDLER_SOURCE } from './click-handler';

/** Only the explicit text-only case previously discarded by the recorded-name length filter. */
export function hasLongExactCaption(locator: Locator): boolean {
  return locator?.textExact === true && (locator.text?.trim().length ?? 0) > 80 &&
    !locator.css && !locator.xpath && !locator.role && !locator.name && !locator.testId;
}

/** Resolve a complete visible caption to its owning action in the composed renderer DOM. */
export const LONG_CAPTION_SUBJECT_SOURCE = String.raw`
  ${CLICK_HANDLER_SOURCE}
  const captionRoles = new Set('button link menuitem menuitemcheckbox menuitemradio option radio checkbox switch tab treeitem'.split(' '));
  const ownsAction = el => Element.prototype.matches.call(el, 'button,a[href],details > summary:first-of-type')
    || (el instanceof HTMLLabelElement && el.control !== null)
    || captionRoles.has(Element.prototype.getAttribute.call(el, 'role')) || hasClickHandler(el);
  const isHeading = el => Element.prototype.matches.call(el, 'h1,h2,h3,h4,h5,h6,[role="heading"]');
  const separateLine = new WeakMap();
  const hasCompleteCaption = (el, action) => {
    if (el === action || isHeading(el)) return true;
    // Inline styling can split a single title across elements. A descendant's text can stand
    // alone when it fills the action or occupies a distinct rendered line beside other content.
    if (!separateLine.has(action)) {
      const full = renderedTextOf(action);
      const first = full.indexOf(loc.text);
      const end = first + loc.text.length;
      const bounded = first >= 0 && (first === 0 || full[first - 1] === '\n')
        && (end === full.length || full[end] === '\n');
      separateLine.set(action, bounded && full.indexOf(loc.text, first + 1) === -1);
    }
    return separateLine.get(action);
  };
  let subject = null, blockedCaption = null;
  function visitCaption(el, enclosingAction) {
    const action = ownsAction(el) ? el : enclosingAction;
    let children = el.shadowRoot?.childNodes || el.childNodes;
    if (el instanceof HTMLSlotElement) {
      const assigned = el.assignedNodes();
      if (assigned.length) children = assigned;
    }
    let hasDirectText = false;
    let titleBranches = 0;
    let hasIndependentText = false;
    for (const child of children) {
      if (child.nodeType === Node.TEXT_NODE) {
        if (child.data.trim()) hasDirectText = true;
      } else if (child.nodeType === Node.ELEMENT_NODE && !Element.prototype.matches.call(child, 'script,style,template')) {
        const content = visitCaption(child, action);
        if (content.owned) titleBranches++;
        if (content.independent) hasIndependentText = true;
      }
    }
    // A one-child wrapper repeats its caption. A separate action below owns its own title.
    // Read the rendered text only on text-bearing candidates inside an identifiable action.
    const hasTitle = hasDirectText || titleBranches > 0;
    if (action && action !== subject && hasTitle && !hasIndependentText
      && (hasDirectText || titleBranches > 1 || el === action || isHeading(el))
      && renderedTextOf(el) === loc.text && hasCompleteCaption(el, action) && visibleOf(action)) {
      if (limitToModal && !modal.allows(action)) blockedCaption = action;
      else {
        if (subject) throw new Error('LOCATOR_AMBIGUOUS: 多个可操作对象具有相同的可见标题。请核对所属区域或唯一的 testId');
        subject = action;
      }
    }
    // A hidden secondary control contributes no visible text to its parent's caption.
    const nestedTitle = action !== enclosingAction && enclosingAction && hasTitle && renderedTextOf(el).trim() !== '';
    return { owned: action === enclosingAction && hasTitle, independent: hasIndependentText || nestedTitle };
  }
  visitCaption(document.documentElement, null);
  if (!subject) modal.require(blockedCaption);
`;
