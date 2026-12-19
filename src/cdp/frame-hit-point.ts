import type { Frame } from 'playwright';

type Point = { x: number; y: number };

/** Map a child viewport point into its parent and check which element receives the pointer there. */
function parentPoint(host: Element, point: Point): Point {
  if (!(host instanceof HTMLElement) || !host.isConnected) throw new Error('CLICK: 内嵌页已脱离');
  const box = host.getBoundingClientRect();
  if (!box.width || !box.height || !host.offsetWidth || !host.offsetHeight) throw new Error('CLICK: 内嵌页未显示');
  for (let ancestor: Element | null = host; ancestor; ancestor = ancestor.assignedSlot || ancestor.parentElement || (ancestor.getRootNode() as ShadowRoot).host) {
    const css = getComputedStyle(ancestor);
    if (css.opacity === '0') throw new Error('CLICK: 内嵌页已不可见');
    const transform = new DOMMatrixReadOnly(css.transform === 'none' ? undefined : css.transform);
    if (!transform.is2D || transform.b || transform.c || transform.a <= 0 || transform.d <= 0 ||
        css.perspective !== 'none' || css.rotate !== 'none' || (css.scale !== 'none' && css.scale.split(/\s+/).some(n => Number(n) <= 0))) {
      throw new Error('CLICK: 无法核对当前变换下的内嵌页点击位置');
    }
  }
  const style = getComputedStyle(host);
  const x = box.left + (host.clientLeft + parseFloat(style.paddingLeft) + point.x) * box.width / host.offsetWidth;
  const y = box.top + (host.clientTop + parseFloat(style.paddingTop) + point.y) * box.height / host.offsetHeight;
  let hit = host.ownerDocument.elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  if (hit !== host) throw new Error('CLICK: 内嵌页的点击位置被其他对象覆盖');
  return { x, y };
}

/** Each owner is read in its own renderer, including cross-origin frames. */
export async function topLevelHitPoint(frame: Frame, point: Point): Promise<Point> {
  for (let child = frame, parent = child.parentFrame(); parent; child = parent, parent = child.parentFrame()) {
    const host = await child.frameElement();
    try { point = await host.evaluate(parentPoint, point); }
    finally { await host.dispose(); }
  }
  return point;
}
