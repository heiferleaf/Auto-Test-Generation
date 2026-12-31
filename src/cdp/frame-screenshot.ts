import type { Frame, JSHandle, Locator, Page } from 'playwright';
import { beforeRead, cancellableRead } from '../util/observation';
import { cropViewport, type CssBox } from './viewport-image.js';

type Capture = { doc: Document; controller: AbortController | null; layers?: Element[] };
type Measurement = {
  fullPage: boolean;
  element: Element | null;
  localOnly?: boolean;
  embedded?: { host: Node; innerWidth: number; innerHeight: number };
};

// This function runs in the bound Frame. Walk its same-origin embedders from the inside out.
export async function measureFrameViewport(capture: Capture, { fullPage, element, localOnly, embedded }: Measurement) {
  const { doc, controller } = capture;
  const layers: Element[] = [];
  const view = doc.defaultView;
  if (!view || view.document !== doc || (!embedded && view === view.top)) throw new Error('FRAME_SCREENSHOT: 缺少已绑定的子页面');
  let child: Window = view;
  const width = embedded?.innerWidth ?? child.innerWidth, height = embedded?.innerHeight ?? child.innerHeight;
  const scrolling = doc.scrollingElement;
  if (!width || !height) throw new Error('FRAME_SCREENSHOT: 内嵌视口为空');
  if (fullPage && !element && scrolling && (scrolling.scrollWidth > width || scrolling.scrollHeight > height)) {
    throw new Error('FRAME_SCREENSHOT: 完整文档超出内嵌视口，无法在不滚动时采集');
  }
  if (element && (element.ownerDocument !== doc || !element.isConnected)) {
    throw new Error('FRAME_SCREENSHOT: 截图元素已脱离选定的内嵌页');
  }

  let x = 0, y = 0;
  let layoutWidth = width, layoutHeight = height;
  let elementBox: CssBox | null = null;
  const offsets: number[] = [];
  const items: { node: Element; child?: Pick<Window, 'innerWidth' | 'innerHeight'> }[] = [];
  if (element) items.push({ node: element });
  if (embedded) {
    if (!(embedded.host instanceof view.Element) || !embedded.host.isConnected ||
        embedded.host.ownerDocument !== doc) throw new Error('FRAME_SCREENSHOT: 宿主已更换');
    items.push({ node: embedded.host, child: embedded });
  }
  while (!localOnly && child !== child.top) {
    offsets.push(child.scrollX, child.scrollY);
    const host: Element | null = child.frameElement;
    const parent = host?.ownerDocument.defaultView;
    if (!host?.isConnected || !parent) throw new Error('FRAME_SCREENSHOT: 内嵌页已脱离或跨源，无法核对其位置');
    items.push({ node: host, child });
    child = parent;
  }
  offsets.push(child.scrollX, child.scrollY);
  if ((child.visualViewport?.scale ?? 1) !== 1) {
    throw new Error('FRAME_SCREENSHOT: 当前视觉视口缩放无法精确截取');
  }
  for (const { node: host, child: embeddedView } of items) {
    const parent = host.ownerDocument.defaultView!;
    if (!parent.IntersectionObserverEntry || !('isVisible' in parent.IntersectionObserverEntry.prototype)) {
      throw new Error('FRAME_SCREENSHOT: 当前浏览器无法确认内嵌页是否被遮挡');
    }
    // Chromium's visibility tracking also detects painted overlays which ignore pointer events.
    const signal = controller?.signal;
    let observer: IntersectionObserver | undefined;
    let timeout: number | undefined;
    // A non-painting tool layer can make an iframe fail Chromium's conservative
    // visibility test. Observe only exact-size containers, never arbitrary ancestors.
    const observed = [host];
    if (embeddedView && host.localName === 'iframe') {
      const rect = host.getBoundingClientRect();
      for (let p = host.parentElement; p && p.localName === 'div' && observed.length < 12; p = p.parentElement) {
        const r = p.getBoundingClientRect();
        if (rect.x !== r.x || rect.y !== r.y || rect.width !== r.width || rect.height !== r.height) break;
        observed.push(p);
      }
    }
    type Sample = IntersectionObserverEntry & { isVisible?: boolean };
    const samples = await new Promise<Map<Element, Sample>>((resolve, reject) => {
      const error = new Error('FRAME_SCREENSHOT: 等待内嵌页可见性超时');
      if (signal?.aborted) throw error;
      if (signal) signal.onabort = () => reject(error);
      else timeout = window.setTimeout(() => reject(error), 1500);
      const entries = new Map<Element, Sample>();
      observer = new parent.IntersectionObserver(results => {
        for (const result of results) entries.set(result.target, result);
        if (entries.size === observed.length) resolve(entries);
      }, { trackVisibility: true, delay: 100 } as IntersectionObserverInit);
      for (const node of observed) observer.observe(node);
    }).finally(() => {
      if (signal) signal.onabort = null;
      clearTimeout(timeout);
      observer?.disconnect();
    });
    const entry = samples.get(host)!;
    const box = host.getBoundingClientRect();
    if (!entry.isVisible) {
      const blocked = new Error('FRAME_SCREENSHOT: 指定范围不可见、被遮挡或存在不可核对的变换');
      const witness = observed.find(n => samples.get(n)?.isVisible === true);
      if (!witness || !witness.contains(host) || entry.intersectionRatio !== 1 ||
          !embedded || embeddedView !== embedded) throw blocked;
      // The browser proves visibility *outside* the witness. Inside, allow
      // only simple, empty boxes or subtrees that cannot contribute pixels.
      // Do not hide a toolbar or assume pointer-events:none means transparent.
      const stack = [witness];
      let budget = 128;
      while (stack.length) {
        const node = stack.pop()!;
        const layer = parent.getComputedStyle(node);
        const onPath = node.contains(host);
        if (!onPath && (layer.display === 'none' || layer.opacity === '0')) continue;
        if (node !== host && (node.localName !== 'div' || node.shadowRoot || node.hasAttribute('popover'))) throw blocked;
        if (onPath) {
          const rect = node.getBoundingClientRect();
          const sample = samples.get(node);
          if (!sample || sample.intersectionRatio !== 1 ||
              [rect, sample.boundingClientRect].some(b => b.x !== box.x || b.y !== box.y ||
                b.width !== box.width || b.height !== box.height) ||
              layer.opacity !== '1' || layer.visibility !== 'visible' || layer.transform !== 'none' ||
              layer.translate !== 'none' || layer.scale !== 'none' || layer.rotate !== 'none') throw blocked;
        }
        if (layer.filter !== 'none' || layer.backdropFilter !== 'none' || layer.mixBlendMode !== 'normal' ||
            layer.maskImage !== 'none' || layer.clipPath !== 'none' || node.getAnimations().length) throw blocked;
        if (node === host) continue;
        if ((layer.content !== 'normal' && layer.content !== 'none') ||
            layer.backgroundColor !== 'rgba(0, 0, 0, 0)' || layer.backgroundImage !== 'none' ||
            layer.boxShadow !== 'none' || layer.borderImageSource !== 'none' ||
            (layer.outlineStyle !== 'none' && layer.outlineWidth !== '0px') ||
            [layer.borderTopWidth, layer.borderRightWidth, layer.borderBottomWidth, layer.borderLeftWidth].some(w => w !== '0px') ||
            [layer.overflowX, layer.overflowY].some(v => !['visible', 'hidden', 'clip'].includes(v)) ||
            !['block', 'inline', 'flex', 'inline-flex', 'grid', 'inline-grid'].includes(layer.display) ||
            ['::before', '::after'].some(p => parent.getComputedStyle(node, p).content !== 'none')) throw blocked;
        // A null shadowRoot does not rule out closed shadow trees. Only the
        // native protocol can confirm these particular nodes are ordinary boxes.
        layers.push(node);
        if ((budget -= node.childNodes.length) < 0) throw blocked;
        for (const childNode of node.childNodes) {
          if (childNode.nodeType === 1) stack.push(childNode as Element);
          else if (childNode.nodeType === 3) {
            // Preserved spaces and NBSP can paint text decorations. Admit
            // formatting whitespace only when layout produced no text boxes.
            const range = node.ownerDocument.createRange();
            range.selectNodeContents(childNode);
            if (range.getClientRects().length) throw blocked;
          }
        }
      }
    }
    const visible = entry.intersectionRect;
    if (!embeddedView) {
      if (!host.isConnected || host.ownerDocument !== doc || !box.width || !box.height ||
          box.x < 0 || box.y < 0 || box.right > width || box.bottom > height || entry.intersectionRatio < 1) {
        throw new Error('FRAME_SCREENSHOT: 截图元素未完整显示在选定内嵌页中');
      }
      elementBox = { x: box.x, y: box.y, width: box.width, height: box.height };
      continue;
    }
    for (let el: Element | null = host; el; el = el.parentElement || (el.getRootNode() as ShadowRoot).host) {
      const css = parent.getComputedStyle(el);
      const rounded = [css.borderTopLeftRadius, css.borderTopRightRadius, css.borderBottomLeftRadius, css.borderBottomRightRadius]
        .some(radius => parseFloat(radius) > 0);
      if (css.clipPath !== 'none' || css.maskImage !== 'none' ||
          (rounded && (el === host || css.overflowX !== 'visible' || css.overflowY !== 'visible'))) {
        throw new Error('FRAME_SCREENSHOT: 无法确认裁剪或圆角范围内的完整矩形');
      }
    }
    const css = parent.getComputedStyle(host);
    const left = parseFloat(css.borderLeftWidth) + parseFloat(css.paddingLeft);
    const right = parseFloat(css.borderRightWidth) + parseFloat(css.paddingRight);
    const top = parseFloat(css.borderTopWidth) + parseFloat(css.paddingTop);
    const bottom = parseFloat(css.borderBottomWidth) + parseFloat(css.paddingBottom);
    // Chromium reports integral inner dimensions even when layout places the frame on a subpixel.
    const contentWidth = box.width - left - right, contentHeight = box.height - top - bottom;
    if (Math.round(contentWidth) !== embeddedView.innerWidth || Math.round(contentHeight) !== embeddedView.innerHeight) {
      throw new Error('FRAME_SCREENSHOT: 内嵌内容尺寸与实际视口不一致');
    }
    if (embeddedView === view || embeddedView === embedded) {
      layoutWidth = contentWidth;
      layoutHeight = contentHeight;
    }
    x += box.left + left;
    y += box.top + top;
    if (entry.intersectionRatio < 1 &&
        (Math.round(x) < Math.round(visible.left) || Math.round(y) < Math.round(visible.top) ||
         Math.round(x + layoutWidth) > Math.round(visible.right) || Math.round(y + layoutHeight) > Math.round(visible.bottom))) {
      throw new Error('FRAME_SCREENSHOT: 内嵌视口被裁切或超出可见范围');
    }
  }
  if (capture.layers) capture.layers = layers;
  return { clip: { x, y, width, height }, offsets, elementBox, layerCount: layers.length,
    viewport: { width: child.innerWidth, height: child.innerHeight } };
}

type FrameViewport = Awaited<ReturnType<typeof measureFrameViewport>>;

/** Raised only before pixels are read. Never retry a changed or failed capture. */
export class FrameLayerInspectionRequired extends Error {
  constructor() { super('FRAME_SCREENSHOT: 需要核实宿主浮层是否遮挡内页'); }
}

/** Both the enumerated and the protocol-bound frame use the same clipping and stability checks. */
export async function captureMeasuredViewport(page: Page, measure: () => Promise<FrameViewport>,
  remaining: () => number | undefined, inspectLayers?: (count: number) => Promise<void>): Promise<Buffer> {
  beforeRead();
  const before = await measure();
  if (before.layerCount) {
    beforeRead();
    if (!inspectLayers) throw new FrameLayerInspectionRequired();
    await inspectLayers(before.layerCount);
  }
  beforeRead();
  const png = await page.screenshot({ clip: before.clip, scale: 'css', caret: 'initial', timeout: remaining() });
  beforeRead();
  const after = await measure();
  beforeRead();
  remaining();
  if (JSON.stringify(before) !== JSON.stringify(after) ||
      png.readUInt32BE(16) !== before.clip.width || png.readUInt32BE(20) !== before.clip.height) {
    throw new Error('FRAME_SCREENSHOT: 截图期间位置、滚动或视口尺寸已改变');
  }
  if (after.layerCount) await inspectLayers!(after.layerCount);
  beforeRead();
  remaining();
  return before.elementBox ? cropViewport(png, before.clip, before.elementBox) : png;
}

/** Return the bound frame's visible content in its local CSS-pixel coordinates. */
export async function captureFrameViewport(
  frame: Frame, fullPage = false, subject?: Pick<Locator, 'evaluateHandle'>, timeoutMs?: number, isolated = false,
): Promise<Buffer> {
  const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
  const remaining = () => {
    beforeRead();
    if (deadline === undefined) return undefined;
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) throw new Error('FRAME_SCREENSHOT: 内嵌页配图超时');
    return ms;
  };
  const signal = beforeRead();
  const bounded = !!signal || deadline !== undefined;
  const capture = await frame.evaluateHandle(bounded => ({
    doc: document, controller: bounded ? new AbortController() : null,
  }), bounded);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let elementHandle, owner: Awaited<ReturnType<Frame['frameElement']>> | undefined;
  let parent: JSHandle<Capture> | undefined;
  // Page timers and IntersectionObserver can both stall. Cancel only the original
  // handles, even if this frame has since navigated to a different document.
  const abort = () => {
    void capture.evaluate(({ controller }) => controller?.abort()).catch(() => undefined);
    void parent?.evaluate(({ controller }) => controller?.abort()).catch(() => undefined);
  };
  try {
    beforeRead();
    signal?.addEventListener('abort', abort, { once: true });
    if (deadline !== undefined) timer = setTimeout(abort, remaining());
    if (isolated) {
      owner = await frame.frameElement();
      remaining();
      parent = await owner.evaluateHandle((host, bounded) => {
        if (!host.ownerDocument || !host.isConnected) throw new Error('FRAME_SCREENSHOT: 宿主已脱离');
        return { doc: host.ownerDocument, controller: bounded ? new AbortController() : null };
      }, bounded);
      remaining();
    }
    elementHandle = await subject?.evaluateHandle(el => el);
    const options = { fullPage, element: elementHandle ?? null, localOnly: isolated };
    const measure = async () => {
      // Across a process boundary the child measures its own content and the parent
      // measures the corresponding iframe. Keep both original handles until capture ends.
      const local = await capture.evaluate(measureFrameViewport, options);
      if (!owner || !parent) return local;
      remaining();
      if (await owner.contentFrame() !== frame) throw new Error('FRAME_SCREENSHOT: 隔离页面已更换');
      remaining();
      const outer = await parent.evaluate(measureFrameViewport, {
        fullPage: false, element: null,
        embedded: { host: owner, innerWidth: local.clip.width, innerHeight: local.clip.height },
      });
      return { ...outer, elementBox: local.elementBox, offsets: [...local.offsets, ...outer.offsets] };
    };
    return await cancellableRead(() => captureMeasuredViewport(frame.page(), measure, remaining));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    await Promise.allSettled([capture.dispose(), elementHandle?.dispose(), parent?.dispose(), owner?.dispose()]);
  }
}
