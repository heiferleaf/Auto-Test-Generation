import type { ElementHandle } from 'playwright';
import type { VisualRect } from './contracts';

type OriginalControl = {
  subject: ElementHandle<Element>;
  measure<T>(geometry: string): Promise<T>;
};

/** Hit testing skips painted layers with pointer-events:none. Observe the actual
 * picture instead. Cancel from Node even if the page no longer delivers timers. */
async function visibleArea(subject: ElementHandle<Element>, signal: AbortSignal) {
  const capture = await subject.evaluateHandle(el => ({ el, controller: new AbortController() }));
  const cancel = () => {
    void capture.evaluate(({ controller }) => controller.abort()).catch(() => undefined);
  };
  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });
    return await capture.evaluate(({ el, controller }) => {
      if (!el.isConnected || controller.signal.aborted || !('isVisible' in IntersectionObserverEntry.prototype)) return;
      let observer: IntersectionObserver | undefined;
      return new Promise<{ x: number; y: number; width: number; height: number } | undefined>(resolve => {
        controller.signal.onabort = () => resolve(undefined);
        observer = new IntersectionObserver(([sample]) => {
          if (!(sample as IntersectionObserverEntry & { isVisible?: boolean }).isVisible || sample.intersectionRatio !== 1) {
            resolve(undefined);
            return;
          }
          const { x, y, width, height } = sample.boundingClientRect;
          resolve({ x, y, width, height });
        }, { trackVisibility: true, delay: 100 } as IntersectionObserverInit);
        observer.observe(el);
      }).finally(() => {
        controller.signal.onabort = null;
        observer?.disconnect();
      });
    });
  } finally {
    signal.removeEventListener('abort', cancel);
    await capture.dispose().catch(() => undefined);
  }
}

/** Recheck the original query, disabled state and position after the asynchronous observation. */
export async function readDisabledRect(pin: OriginalControl, signal: AbortSignal): Promise<VisualRect | undefined> {
  const visible = await visibleArea(pin.subject, signal);
  if (!visible || signal.aborted) return;
  const rect = await pin.measure<VisualRect | undefined>(`el => {
    let disabled = Element.prototype.matches.call(el, ':disabled');
    for (let node = el; !disabled && node; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
      disabled = Element.prototype.matches.call(node, '[aria-disabled="true" i]');
    }
    const { x, y, width, height, right, bottom } = el.getBoundingClientRect();
    if (!disabled || width <= 0 || height <= 0 || x < 0 || y < 0 || right > innerWidth || bottom > innerHeight) return;
    return { x, y, width, height, visible: true, inViewport: true,
      viewportWidth: innerWidth, viewportHeight: innerHeight, devicePixelRatio };
  }`);
  if (rect && rect.x === visible.x && rect.y === visible.y && rect.width === visible.width && rect.height === visible.height) return rect;
}
