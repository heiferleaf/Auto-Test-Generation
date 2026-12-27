import { measureFrameViewport } from './frame-screenshot';
import { GUEST_FRAME_SOURCE } from './guest-document';
import type { CssBox, ViewportSize } from './viewport-image';

export type GuestViewport = {
  root: boolean;
  whole: boolean;
  viewport: ViewportSize;
  clip: CssBox;
  offsets: number[];
};

// Some peers expose only the shell's context for an opaque guest. Do not return
// the shell as the active document, even when context selection found only one world.
export const GUEST_VIEWPORT_SOURCE = `(async () => {
  try {
    if ((${GUEST_FRAME_SOURCE}) !== window.frameElement) throw new Error('内嵌页面已变化');
  } catch (error) {
    throw new Error('CDP_SCREENSHOT_WEBVIEW_UNSUPPORTED: 无法确认内嵌文档。' + error.message);
  }
  const doc = document.scrollingElement || document.documentElement;
  const whole = doc.scrollWidth <= innerWidth && doc.scrollHeight <= innerHeight;
  if (window === window.top) {
    const viewport = { width: innerWidth, height: innerHeight };
    return { root: true, whole, viewport, clip: { x: 0, y: 0, ...viewport }, offsets: [scrollX, scrollY] };
  }
  // The same browser visibility checks apply whether the root surface is a Page or a guest.
  const result = await (${measureFrameViewport.toString()})(
    { doc: document, controller: null }, { fullPage: false, element: null });
  return { root: false, whole, ...result };
})()`;

export function projectElement(surface: GuestViewport, local: ViewportSize, box: CssBox): CssBox {
  const { clip } = surface;
  if (local.width !== clip.width || local.height !== clip.height) {
    throw new Error('CDP_SCREENSHOT_ELEMENT: 测量元素时视口已变化');
  }
  return { ...box, x: clip.x + box.x, y: clip.y + box.y };
}
