import { setTimeout as delay } from 'node:timers/promises';
import type { Locator } from 'playwright';

/**
 * Read the pinned element and its same-origin frame chain in one renderer call.
 * Leave scrolling to Playwright if any viewport or scroll container may clip it.
 */
function clickGeometry(element: Element) {
  const boxes: number[] = [];
  let subject: Element | null = element;
  let { left, right, top, bottom } = element.getBoundingClientRect();
  let inView = true;
  while (subject) {
    const view: (Window & typeof globalThis) | null = subject.ownerDocument.defaultView;
    if (!view || !subject.isConnected) return null;
    const rect = subject.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    // A frame taller than the viewport can contain a fully visible control.
    // Project only the control into each parent, including the frame's content offset.
    if (subject !== element) {
      if (!(subject instanceof view.HTMLElement) || !subject.offsetWidth || !subject.offsetHeight) return null;
      const css = view.getComputedStyle(subject);
      const sx = rect.width / subject.offsetWidth, sy = rect.height / subject.offsetHeight;
      const x = rect.left + (subject.clientLeft + parseFloat(css.paddingLeft)) * sx;
      const y = rect.top + (subject.clientTop + parseFloat(css.paddingTop)) * sy;
      left = x + left * sx;
      right = x + right * sx;
      top = y + top * sy;
      bottom = y + bottom * sy;
    }
    if (left < 0 || top < 0 || right > view.innerWidth || bottom > view.innerHeight) inView = false;
    let checkClip = false;
    for (let node: Element | null = subject; node;) {
      const style = view.getComputedStyle(node);
      if (style.opacity === '0' || style.visibility !== 'visible' || style.display === 'none') return null;
      if (node !== subject && (style.overflowX !== 'visible' || style.overflowY !== 'visible')) {
        checkClip = true;
      }
      node = node.assignedSlot ?? node.parentElement ?? (node.getRootNode() as ShadowRoot).host;
    }
    if (checkClip && inView) {
      // A fixed child can escape a scroll container and transforms change its scale.
      // Ask the browser about clipping in viewport coordinates. The final hit test
      // separately rejects overlaid controls and picks the actual receiving point.
      const root = subject.getRootNode() as Document | ShadowRoot;
      const x = (left + right) / 2, y = (top + bottom) / 2;
      const dx = Math.min(1, x - left), dy = Math.min(1, y - top);
      for (const [px, py] of [[left + dx, y], [right - dx, y], [x, top + dy], [x, bottom - dy]]) {
        if (!root.elementsFromPoint(px, py).includes(subject)) {
          inView = false;
          break;
        }
      }
    }
    boxes.push(left, top, right, bottom);
    if (view === view.top) return { boxes, inView };
    subject = view.frameElement;
    // An origin boundary needs the regular scroll path and separate frame hit tests.
    if (!subject) return { boxes, inView: false };
  }
  return null;
}

/** Background renderers can answer hit tests while requestAnimationFrame is suspended. */
export async function prepareClickGeometry(element: Pick<Locator, 'evaluate' | 'scrollIntoViewIfNeeded'>): Promise<void> {
  const stable = async (before: NonNullable<ReturnType<typeof clickGeometry>>, requireInView: boolean) => {
    // Use the driver's clock. The page's timers may be suspended along with its animation frames.
    await delay(32);
    const after = await element.evaluate(clickGeometry);
    return after && (!requireInView || after.inView) && before.boxes.length === after.boxes.length &&
      before.boxes.every((value, index) => value === after.boxes[index]);
  };
  const before = await element.evaluate(clickGeometry);
  if (before?.inView && await stable(before, true)) return;
  await element.scrollIntoViewIfNeeded({ timeout: 4000 });
  // Scrolling may leave a large control partially visible. The subsequent hit test
  // picks the exposed point, but it still needs a stationary target and frame chain.
  const scrolled = await element.evaluate(clickGeometry);
  if (!scrolled) throw new Error('CLICK: 滚动后无法确认目标可见');
  if (!await stable(scrolled, false)) throw new Error('CLICK: 滚动后目标位置不稳定');
}
