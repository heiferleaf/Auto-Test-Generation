import type { Frame, JSHandle, Locator } from 'playwright';
import { cropViewport, type CssBox } from './viewport-image.js';

type Capture = { doc: Document; controller: AbortController | null };
type Measurement = {
  fullPage: boolean;
  element: Element | null;
  localOnly?: boolean;
  embedded?: { host: Node; innerWidth: number; innerHeight: number };
};

// This function runs in the bound Frame. Walk its same-origin embedders from the inside out.
export async function measureFrameViewport({ doc, controller }: Capture, { fullPage, element, localOnly, embedded }: Measurement) {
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
    const entry = await new Promise<IntersectionObserverEntry & { isVisible?: boolean }>((resolve, reject) => {
      const error = new Error('FRAME_SCREENSHOT: 等待内嵌页可见性超时');
      if (signal?.aborted) throw error;
      if (signal) signal.onabort = () => reject(error);
      else timeout = window.setTimeout(() => reject(error), 1500);
      observer = new parent.IntersectionObserver(([result]) => resolve(result),
        { trackVisibility: true, delay: 100 } as IntersectionObserverInit);
      observer.observe(host);
    }).finally(() => {
      if (signal) signal.onabort = null;
      clearTimeout(timeout);
      observer?.disconnect();
    });
    if (!entry.isVisible) throw new Error('FRAME_SCREENSHOT: 指定范围不可见、被遮挡或存在不可核对的变换');

    const box = host.getBoundingClientRect();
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
  return { clip: { x, y, width, height }, offsets, elementBox,
    viewport: { width: child.innerWidth, height: child.innerHeight } };
}

/** Return the bound frame's visible content in its local CSS-pixel coordinates. */
export async function captureFrameViewport(
  frame: Frame, fullPage = false, subject?: Pick<Locator, 'evaluateHandle'>, timeoutMs?: number, isolated = false,
): Promise<Buffer> {
  const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
  const remaining = () => {
    if (deadline === undefined) return undefined;
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) throw new Error('FRAME_SCREENSHOT: 内嵌页配图超时');
    return ms;
  };
  const capture = await frame.evaluateHandle(bounded => ({
    doc: document, controller: bounded ? new AbortController() : null,
  }), deadline !== undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let elementHandle, owner: Awaited<ReturnType<Frame['frameElement']>> | undefined;
  let parent: JSHandle<Capture> | undefined;
  try {
    // Both IntersectionObserver and page timers can pause. Abort the actual observation
    // from the driver so its cleanup finishes before the highlight is released.
    if (deadline !== undefined) timer = setTimeout(() => {
      void capture.evaluate(({ controller }) => controller?.abort()).catch(() => undefined);
      void parent?.evaluate(({ controller }) => controller?.abort()).catch(() => undefined);
    }, remaining());
    if (isolated) {
      owner = await frame.frameElement();
      parent = await owner.evaluateHandle((host, bounded) => {
        if (!host.ownerDocument || !host.isConnected) throw new Error('FRAME_SCREENSHOT: 宿主已脱离');
        return { doc: host.ownerDocument, controller: bounded ? new AbortController() : null };
      }, deadline !== undefined);
      remaining();
    }
    elementHandle = await subject?.evaluateHandle(el => el);
    const options = { fullPage, element: elementHandle ?? null, localOnly: isolated };
    const measure = async () => {
      // Across a process boundary the child measures its own content and the parent
      // measures the corresponding iframe. Keep both original handles until capture ends.
      const local = await capture.evaluate(measureFrameViewport, options);
      if (!owner || !parent) return local;
      if (await owner.contentFrame() !== frame) throw new Error('FRAME_SCREENSHOT: 隔离页面已更换');
      remaining();
      const outer = await parent.evaluate(measureFrameViewport, {
        fullPage: false, element: null,
        embedded: { host: owner, innerWidth: local.clip.width, innerHeight: local.clip.height },
      });
      return { ...outer, elementBox: local.elementBox, offsets: [...local.offsets, ...outer.offsets] };
    };
    const before = await measure();
    const png = await frame.page().screenshot({ clip: before.clip, scale: 'css', caret: 'initial', timeout: remaining() });
    const after = await measure();
    remaining();
    if (JSON.stringify(before) !== JSON.stringify(after) ||
        png.readUInt32BE(16) !== before.clip.width || png.readUInt32BE(20) !== before.clip.height) {
      throw new Error('FRAME_SCREENSHOT: 截图期间位置、滚动或视口尺寸已改变');
    }
    return before.elementBox ? cropViewport(png, before.clip, before.elementBox) : png;
  } finally {
    clearTimeout(timer);
    await Promise.allSettled([capture.dispose(), elementHandle?.dispose(), parent?.dispose(), owner?.dispose()]);
  }
}
