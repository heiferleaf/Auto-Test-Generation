import type { Frame } from 'playwright';

type Point = { x: number; y: number };

/** A hidden form control can be valid, but a hidden owner cannot authorize an action in its document. */
export const REQUIRE_VISIBLE_FRAME_HOSTS = `
  for (let frame = window.frameElement; frame; frame = frame.ownerDocument.defaultView?.frameElement) {
    const bounds = frame.getBoundingClientRect();
    const check = frame.ownerDocument.defaultView?.Element.prototype.checkVisibility;
    if (!bounds.width || !bounds.height || check?.call(frame, { checkOpacity: true, checkVisibilityCSS: true }) === false) {
      throw new Error('内嵌页面的宿主不可见，未执行操作');
    }
    for (let node = frame; node; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
      if (node.matches('[hidden],[aria-hidden="true" i],[inert]')) throw new Error('内嵌页面的宿主已隐藏');
      if (!check) {
        const style = node.ownerDocument.defaultView.getComputedStyle(node);
        if (style.display === 'none' || style.opacity === '0' || (node === frame && style.visibility !== 'visible')) {
          throw new Error('内嵌页面的宿主不可见，未执行操作');
        }
      }
    }
  }
`;

/** Map a child viewport point into its parent and check which element receives the pointer there. */
export function parentPoint(host: Element, point: Point, projectOnly = false): Point {
  const view = host.ownerDocument.defaultView;
  if (!view || !(host instanceof view.HTMLElement) || !host.isConnected) throw new Error('CLICK: 内嵌页已脱离');
  const box = host.getBoundingClientRect();
  if (!box.width || !box.height || !host.offsetWidth || !host.offsetHeight) throw new Error('CLICK: 内嵌页未显示');
  for (let ancestor: Element | null = host; ancestor; ancestor = ancestor.assignedSlot || ancestor.parentElement || (ancestor.getRootNode() as ShadowRoot).host) {
    const css = view.getComputedStyle(ancestor);
    if (css.opacity === '0') throw new Error('CLICK: 内嵌页已不可见');
    const transform = new DOMMatrixReadOnly(css.transform === 'none' ? undefined : css.transform);
    if (!transform.is2D || transform.b || transform.c || transform.a <= 0 || transform.d <= 0 ||
        css.perspective !== 'none' || css.rotate !== 'none' || (css.scale !== 'none' && css.scale.split(/\s+/).some(n => Number(n) <= 0))) {
      throw new Error('CLICK: 无法核对当前变换下的内嵌页点击位置');
    }
  }
  const style = view.getComputedStyle(host);
  const x = box.left + (host.clientLeft + parseFloat(style.paddingLeft) + point.x) * box.width / host.offsetWidth;
  const y = box.top + (host.clientTop + parseFloat(style.paddingTop) + point.y) * box.height / host.offsetHeight;
  if (projectOnly) return { x, y };
  let hit = host.ownerDocument.elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (hit !== host) throw new Error('CLICK: 内嵌页的点击位置被其他对象覆盖');
  return { x, y };
}

// The document reports a shadow host. Its root can identify the actual receiver.
export const DEEP_HIT_SOURCE = `(doc, x, y) => {
  let hit = doc.elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}`;

/** Each owner is read in its own renderer, including cross-origin frames. */
export async function topLevelHitPoint(frame: Frame, point: Point): Promise<Point> {
  for (let child = frame, parent = child.parentFrame(); parent; child = parent, parent = child.parentFrame()) {
    const host = await child.frameElement();
    try { point = await host.evaluate(parentPoint, point); }
    finally { await host.dispose(); }
  }
  return point;
}
