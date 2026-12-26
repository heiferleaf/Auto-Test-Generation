import { UnconfirmedActionError } from './action-outcome';
import { MODAL_SCOPE_SOURCE } from './modal-scope';

/** ARIA interaction roles recognized by both recording and pointer hit testing. */
export const ACTION_ROLES_SOURCE = `
  const actionRoles = new Set('button link menuitem menuitemcheckbox menuitemradio option radio checkbox switch tab treeitem textbox searchbox combobox slider spinbutton listbox menu menubar tablist toolbar tree grid gridcell row'.split(' '));
`;

/** Only the first HTML summary child activates its parent details, even after a non-summary sibling. */
export const DISCLOSURE_SUMMARY_SOURCE = `
  const isDisclosureSummary = el => el.localName === 'summary' && el.namespaceURI === 'http://www.w3.org/1999/xhtml'
    && el.parentElement?.namespaceURI === el.namespaceURI && Element.prototype.matches.call(el, 'details > summary:first-of-type');
`;

/** Read native click slots in a renderer without invoking application-defined accessors. */
export const CLICK_HANDLER_SOURCE = `
  const clickHandlerReaders = [];
  for (const family of [
    typeof HTMLElement === 'function' ? HTMLElement : null,
    typeof SVGElement === 'function' ? SVGElement : null,
    typeof MathMLElement === 'function' ? MathMLElement : null,
  ]) {
    const get = family && Object.getOwnPropertyDescriptor(family.prototype, 'onclick')?.get;
    if (get) clickHandlerReaders.push({ family, get });
  }
  const hasClickHandler = el => {
    // Delegates on the document containers observe clicks without identifying the clicked control.
    if (el === document.body || el === document.documentElement) return false;
    for (const reader of clickHandlerReaders) {
      if (el instanceof reader.family) return typeof reader.get.call(el) === 'function';
    }
    return false;
  };
`;

export const CLICK_SUBJECT_SOURCE = `
  ${CLICK_HANDLER_SOURCE}
  ${ACTION_ROLES_SOURCE}
  ${DISCLOSURE_SUMMARY_SOURCE}
  const independent = 'button,a[href],input,select,textarea,label,[contenteditable]:not([contenteditable="false"])';
  const independentAction = node => {
    const role = (node.getAttribute('role') || '').toLowerCase();
    const tabIndex = node.getAttribute('tabindex');
    return Element.prototype.matches.call(node, independent) || isDisclosureSummary(node) || actionRoles.has(role)
      || (tabIndex !== null && Number(tabIndex) >= 0) || hasClickHandler(node);
  };
  const composedParent = node => node.assignedSlot || node.parentElement || node.getRootNode().host;
`;

/** A caption or decoration activates its summary unless a closer control owns that interaction. */
export const DISCLOSURE_OWNER = `el => {
  ${CLICK_SUBJECT_SOURCE}
  for (let node = el; node; node = composedParent(node)) {
    if (isDisclosureSummary(node)) return node;
    if (independentAction(node)) break;
  }
  return null;
}`;

/** Find a point owned by the subject, even when its center belongs to a nested action. */
function ownedClickPointSource(requireCardHandler: boolean): string {
  return `el => {
  const scope = (${MODAL_SCOPE_SOURCE})(el.ownerDocument);
  scope.require(el);
  // The browser forwards a label click to its associated control, even outside the dialog.
  if (scope.active) scope.require(el.closest('label')?.control);
  ${CLICK_SUBJECT_SOURCE}
  ${requireCardHandler ? "if (!hasClickHandler(el)) throw new Error('CLICK: 卡片点击处理已失效');" : ''}
  if (!el.isConnected || Element.prototype.matches.call(el, ':disabled')) throw new Error('CLICK: 目标已脱离或已禁用');
  for (let node = el; node; node = composedParent(node)) {
    if (node.hasAttribute('inert') || node.getAttribute('aria-disabled')?.toLowerCase() === 'true') throw new Error('CLICK: 目标已禁用');
    // Transparent elements can still receive real pointer events after hover.
    if (getComputedStyle(node).opacity === '0') throw new Error('CLICK: 目标已不可见');
  }
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  const originX = rect.left + parseFloat(style.borderLeftWidth);
  const originY = rect.top + parseFloat(style.borderTopWidth);
  const left = Math.max(0, originX), right = Math.min(innerWidth, rect.right - parseFloat(style.borderRightWidth));
  const top = Math.max(0, originY), bottom = Math.min(innerHeight, rect.bottom - parseFloat(style.borderBottomWidth));
  const ownsPoint = (x, y) => {
    let hit = document.elementFromPoint(x, y);
    // A document-level hit reports the host. Descend open roots to inspect the actual recipient.
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    for (let node = hit; node; node = composedParent(node)) {
      if (node === el) return true;
      // A list may delegate different operations to separately addressable descendants.
      if (independentAction(node) || node.hasAttribute('data-testid') || node.hasAttribute('data-action')) return false;
    }
    return false;
  };
  const samples = (start, end) => [(start + end) / 2, start + 1, end - 1];
  for (const y of samples(top, bottom)) for (const x of samples(left, right)) {
    if (x >= left && x < right && y >= top && y < bottom && ownsPoint(x, y)) {
      return { x, y, offsetX: x - originX, offsetY: y - originY };
    }
  }
  throw new Error('CLICK: 无法确认目标上独立于子控件的点击位置');
}`;
}

export const CARD_CLICK_POINT_SOURCE = ownedClickPointSource(true);
export const ELEMENT_CLICK_POINT_SOURCE = ownedClickPointSource(false);

export type ClickPoint = { x: number; y: number; offsetX: number; offsetY: number };

/** An adjacent navigation can render the recorded button late. Only an absent subject warrants another read. */
export async function acquireClickSubject<T>(read: () => Promise<T | null>, waitForAppearance: boolean): Promise<T> {
  // Pre-click evidence and dispatch each get up to two seconds to acquire their subject.
  const deadline = performance.now() + (waitForAppearance ? 2_000 : 0);
  for (;;) {
    const subject = await read();
    if (subject !== null) return subject;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error('CLICK: 未找到在指定范围内同时符合条件的可见点击对象');
    await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining)));
  }
}

/** Playwright may lose its reply after the application received a physical click. */
export class UnconfirmedClickError extends UnconfirmedActionError {
  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`点击结果未确认，请先核查软件当前状态，勿自动重发。原始原因：${detail}`, { cause });
  }
}

function samePoint(a: ClickPoint, b: ClickPoint): boolean {
  return a.x === b.x && a.y === b.y && a.offsetX === b.offsetX && a.offsetY === b.offsetY;
}

/** A toolbar can move its own button or expose a different child under the cursor.
 * Recheck the original subject without sending input until its position settles.
 */
export async function hoverOwnedPoint(read: () => Promise<ClickPoint>, move: (p: ClickPoint) => Promise<void>): Promise<ClickPoint> {
  const initial = await read();
  await move(initial);
  let point = await read();
  if (samePoint(initial, point)) return point;

  let stableSince = performance.now();
  const deadline = stableSince + 800;
  while (performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 30));
    const sample = await read();
    const now = performance.now();
    if (now >= deadline) break;
    if (!samePoint(point, sample)) {
      point = sample;
      stableSince = now;
    } else if (now - stableSince >= 90) {
      await move(sample);
      const final = await read();
      if (samePoint(sample, final)) return final;
      break;
    }
  }
  throw new Error('CLICK: 鼠标移入后无法确认目标上的点击位置');
}
