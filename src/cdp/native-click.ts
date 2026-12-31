import type { Locator } from '../types/step';
import { canRecoverTestId, elementOperationSource, exactClickOperationSource, hasExactClickSubject, hasScopedExactText, VERIFY_COMMAND_SOURCE } from './dom-query';
import { CLICK_HANDLER_SOURCE, DISCLOSURE_OWNER, DISCLOSURE_SUMMARY_SOURCE, ELEMENT_CLICK_POINT_SOURCE } from './click-handler';

function semanticSubject(loc: Locator): boolean {
  return !!(loc.role || loc.testId || loc.name || loc.text) && !loc.css && !loc.xpath;
}

/** Use exactly the same native recipient for a click and its pre-dispatch picture. */
export function nativeClickSubjectSource(loc: Locator, operation: string): string {
  // This closure belongs to one capture or one press. Its nested pointer checks share the initial scope.
  return `(() => { const context = { exactCaption: ${hasScopedExactText(loc)} }; return ${readNativeSubject(loc, operation)}; })()`;
}

function readNativeSubject(loc: Locator, operation: string): string {
  if (hasExactClickSubject(loc)) return exactClickOperationSource(loc, `
    if (el) ${VERIFY_COMMAND_SOURCE}
    ${operation}
  `);
  if (semanticSubject(loc)) return elementOperationSource(loc, `
    if (el) ${VERIFY_COMMAND_SOURCE}
    ${operation}
  `, { modalScope: true, requireUnique: true, visibleSemanticOnly: true,
    leafText: !!loc.text && !loc.role && !loc.testId && !loc.name });
  // Structural and semantic clues must agree, even for a broad CSS selector.
  return elementOperationSource(loc, `
    if (!el || !visibleOf(el)) throw new Error(context.command ? 'CLICK: 定位对象已变化' : 'CLICK: 未找到可见的操作对象');
    ${VERIFY_COMMAND_SOURCE}
    el = (${DISCLOSURE_OWNER})(el) || el;
    ${operation}
  `, { modalScope: true, requireUnique: true, visibleOnly: true, strictIdentity: true, intersectXPath: true,
    recoverTestId: canRecoverTestId(loc) });
}

/** When previewing, retain the same renderer closure for the press. It remembers
 * both the matched element and the command which would receive the click. */
export function nativeClickPointReader(loc: Locator, paint?: string): string {
  const inspect = readNativeSubject(loc, `
    if (!el || el !== pinned) throw new Error('CLICK: 定位所指的对象已变化');
    if (wasDisclosure && !isDisclosureSummary(el)) throw new Error('CLICK: 展开控件已变化');
    if (hadHandler && !hasClickHandler(el)) throw new Error('CLICK: 卡片点击处理已失效');
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    return (${ELEMENT_CLICK_POINT_SOURCE})(el, context.node);
  `);
  const reader = nativeClickSubjectSource(loc, `{
    if (!el) return null;
    ${DISCLOSURE_SUMMARY_SOURCE}
    ${CLICK_HANDLER_SOURCE}
    const pinned = el, wasDisclosure = isDisclosureSummary(el), hadHandler = hasClickHandler(el);
    const readPoint = () => ${inspect};
    ${paint ? `evidence.subject = pinned;
    evidence.readClickPoint = readPoint;
    return (${paint})(pinned);` : 'return readPoint;'}
  }`);
  return paint ? `(evidence => ${reader})` : reader;
}
