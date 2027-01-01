import { DEEP_HIT_SOURCE, parentPoint } from './frame-hit-point';
import { CLICK_SUBJECT_SOURCE } from './click-handler';

/** Check a resolved region, never the entire snapshot. A label or icon inside
 * the region counts for visibility. Click dispatch additionally verifies that
 * the point does not belong to a different action inside the region. */
export const REGION_EXPOSED_SOURCE = `(region, allowOffscreen = false) => {
  if (!region?.isConnected) return false;
  const doc = region.ownerDocument, view = doc.defaultView;
  const box = region.getBoundingClientRect();
  const left = Math.max(0, box.left), right = Math.min(view.innerWidth, box.right);
  const top = Math.max(0, box.top), bottom = Math.min(view.innerHeight, box.bottom);
  if (right <= left || bottom <= top) return allowOffscreen;
  if (typeof doc.elementFromPoint !== 'function') return true;
  const hitAt = ${DEEP_HIT_SOURCE};
  const parent = node => node.assignedSlot || node.parentElement || node.getRootNode().host;
  const editor = region.isContentEditable || region.editContext || Element.prototype.matches.call(region, '[role="code" i]');
  const independent = editor && (() => {
    ${CLICK_SUBJECT_SOURCE}
    return node => !node.editContext && (independentAction(node) ||
      Element.prototype.matches.call(node, '[data-action],[contenteditable="false" i]'));
  })();
  const belongs = hit => {
    for (let node = hit; node; node = parent(node)) {
      if (node === region) return true;
      if (Element.prototype.matches.call(node, 'dialog,[role="dialog" i],[role="alertdialog" i]')) return false;
      if (independent && independent(node)) return false;
    }
    // A decorative child can delegate every pointer event to its own button.
    for (let node = region; node && view.getComputedStyle(node).pointerEvents === 'none'; node = parent(node)) {
      if (hit && parent(node) === hit) return true;
    }
    return false;
  };
  const toParent = ${parentPoint.toString()};
  const samples = (a, b) => [(a + b) / 2, a + 1, b - 1];
  for (const y of samples(top, bottom)) for (const x of samples(left, right)) {
    if (x < left || x >= right || y < top || y >= bottom || !belongs(hitAt(doc, x, y))) continue;
    let point = { x, y };
    try {
      for (let host = view.frameElement; host; host = host.ownerDocument.defaultView.frameElement) {
        point = toParent(host, point);
      }
      return true;
    } catch { /* Another point may be exposed in the parent viewport. */ }
  }
  if (!allowOffscreen) return false;
  // Focusing a field can reveal it in a scrollport or on the enclosing page.
  // Only a completely clipped box qualifies. A single offscreen sample must
  // not excuse a panel intercepting the rest of the field.
  let bounds = box;
  for (let item = region; item; ) {
    const win = item.ownerDocument.defaultView;
    if (bounds.bottom <= 0 || bounds.top >= win.innerHeight || bounds.right <= 0 || bounds.left >= win.innerWidth) return true;
    for (let node = parent(item); node; node = parent(node)) {
      const style = win.getComputedStyle(node);
      const scrollX = /^(auto|scroll)$/.test(style.overflowX);
      const scrollY = /^(auto|scroll)$/.test(style.overflowY);
      if (!scrollX && !scrollY) continue;
      const port = node.getBoundingClientRect();
      if ((scrollY && (bounds.bottom <= port.top || bounds.top >= port.bottom)) ||
          (scrollX && (bounds.right <= port.left || bounds.left >= port.right))) {
        // Fixed and out-of-flow descendants can escape their logical scrollport.
        // An intercepted element remains in the hit stack, a clipped one does not.
        const root = item.getRootNode();
        const x = (Math.max(0, bounds.left) + Math.min(win.innerWidth, bounds.right)) / 2;
        const y = (Math.max(0, bounds.top) + Math.min(win.innerHeight, bounds.bottom)) / 2;
        return !root.elementsFromPoint(x, y).includes(item);
      }
    }
    item = win.frameElement;
    if (!item) break;
    // The host can be partly visible while its input lies entirely offscreen.
    const a = toParent(item, { x: bounds.left, y: bounds.top }, true);
    const b = toParent(item, { x: bounds.right, y: bounds.bottom }, true);
    bounds = { left: a.x, top: a.y, right: b.x, bottom: b.y };
  }
  return false;
}`;

export const REQUIRE_EXPOSED_SOURCE = `(region, action) => {
  if (!(${REGION_EXPOSED_SOURCE})(region, true)) {
    throw new Error(action + ': 目标被遮挡或无法命中，请先确认前景界面');
  }
}`;
