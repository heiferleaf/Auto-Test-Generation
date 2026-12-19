import type { Locator } from '../types/step';
import { elementOperationSource, exactClickOperationSource, hasExactClickSubject } from './dom-query';
import { CLICK_HANDLER_SOURCE, DISCLOSURE_OWNER, DISCLOSURE_SUMMARY_SOURCE, ELEMENT_CLICK_POINT_SOURCE } from './click-handler';
import { locatorToSelector } from './targets';

function semanticRole(loc: Locator): boolean {
  return !!loc.role && !loc.css && !loc.xpath;
}

/** Use exactly the same native recipient for a click and its pre-dispatch picture. */
export function nativeClickSubjectSource(loc: Locator, operation: string): string {
  // This closure belongs to one capture or one press. Its nested pointer checks share the initial scope.
  return `(() => { let requireIdentity = false; return ${readNativeSubject(loc, operation)}; })()`;
}

function readNativeSubject(loc: Locator, operation: string): string {
  if (semanticRole(loc)) return elementOperationSource(loc, operation, { modalScope: true, requireUnique: true, visibleSemanticOnly: true });
  if (hasExactClickSubject(loc)) return exactClickOperationSource(loc, operation);
  // Preserve legacy selectors while sharing the modal and shadow-root policy with other actions.
  const query = loc.css || loc.xpath ? loc : { css: locatorToSelector(loc).selector };
  return elementOperationSource(query, `
    if (!el || el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) throw new Error('CLICK: 未找到可操作的元素');
    el = (${DISCLOSURE_OWNER})(el) || el;
    ${operation}
  `, { modalScope: true, nativeCssClick: true, requireUnique: !!loc.xpath });
}

export function nativeClickPointReader(loc: Locator): string {
  const inspect = readNativeSubject(loc, `
    if (!el || el !== pinned) throw new Error('CLICK: 定位所指的对象已变化');
    if (wasDisclosure && !isDisclosureSummary(el)) throw new Error('CLICK: 展开控件已变化');
    if (hadHandler && !hasClickHandler(el)) throw new Error('CLICK: 卡片点击处理已失效');
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    return (${ELEMENT_CLICK_POINT_SOURCE})(el);
  `);
  return nativeClickSubjectSource(loc, `{
    if (!el) return null;
    ${DISCLOSURE_SUMMARY_SOURCE}
    ${CLICK_HANDLER_SOURCE}
    const pinned = el, wasDisclosure = isDisclosureSummary(el), hadHandler = hasClickHandler(el);
    return () => ${inspect};
  }`);
}
