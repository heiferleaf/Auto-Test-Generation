// A Playwright handle belongs to one renderer context. Only the browser-side
// callback receives its value, including when the handle is nested in an argument.
type HandleRead = string | ((value: unknown, arg?: unknown) => unknown);
type FrameRead = string | ((arg?: unknown) => unknown);
export type FrameTransport = (request: string, deliver: () => unknown) => unknown;

// Opt-in layout for flat, untransformed jsdom fixtures. The test owns each control's
// rectangle in its own document. An iframe's content viewport starts at its borderless origin.
export function layoutFlatDocument(doc: Document, viewport: DOMRect, box: (node: HTMLElement) => DOMRect | undefined) {
  const view = doc.defaultView!;
  const style = doc.createElement('style');
  style.textContent = `
    * { transform: none; translate: none; rotate: none; scale: none; perspective: none; zoom: 1; opacity: 1; }
    html, body, iframe { margin: 0; border: 0; padding: 0; }
  `;
  doc.head.append(style);
  if (typeof view.DOMMatrixReadOnly !== 'function') {
    // Never silently project a scaled, rotated or skewed document onto an identity matrix.
    class IdentityMatrix {
      readonly is2D = true;
      readonly isIdentity = true;
      readonly a = 1; readonly b = 0; readonly c = 0; readonly d = 1; readonly e = 0; readonly f = 0;
      constructor(transform?: string) {
        if (transform && transform !== 'none' && transform.replace(/\s/g, '') !== 'matrix(1,0,0,1,0,0)') {
          throw new Error('This fixture has no transformed boxes');
        }
      }
    }
    Object.defineProperty(view, 'DOMMatrixReadOnly', { value: IdentityMatrix });
  }
  Object.defineProperties(view, { innerWidth: { value: viewport.width }, innerHeight: { value: viewport.height } });
  for (const frame of doc.querySelectorAll('iframe')) {
    const bounds = box(frame);
    if (bounds) Object.assign(frame.style, { width: bounds.width + 'px', height: bounds.height + 'px' });
  }
  function bounds(node: HTMLElement) {
    if (!node.isConnected || node.closest('[hidden]') || node.style.display === 'none') return new view.DOMRect();
    if (node === doc.body || node === doc.documentElement) return viewport;
    const fixed = box(node);
    if (fixed) return fixed;
    const css = node.style;
    if (css.position === 'fixed' || css.position === 'absolute') {
      const values = [css.left, css.top, css.width, css.height].map(parseFloat);
      if (values.every(Number.isFinite)) return new view.DOMRect(...values);
    }
    return new view.DOMRect();
  }
  Object.defineProperties(view.HTMLElement.prototype, {
    getBoundingClientRect: { value(this: HTMLElement) { return bounds(this); } },
    getClientRects: { value(this: HTMLElement) {
      const rect = bounds(this);
      return rect.width > 0 && rect.height > 0 ? [rect] : [];
    } },
    ...Object.fromEntries(['clientWidth', 'clientHeight', 'offsetWidth', 'offsetHeight'].map(key => [key, {
      get(this: HTMLElement) { return bounds(this)[key.endsWith('Width') ? 'width' : 'height']; },
    }])),
  });
  view.Element.prototype.checkVisibility = function () {
    return this.getClientRects().length > 0 && view.getComputedStyle(this).visibility !== 'hidden';
  };
  doc.elementsFromPoint = (x, y) => {
    const inside = (rect: DOMRect) => x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
    if (!inside(viewport)) return [];
    return [...doc.querySelectorAll<HTMLElement>('html, body, body *')].reverse().filter(node => {
      if (!inside(bounds(node))) return false;
      const css = view.getComputedStyle(node);
      return css.display !== 'none' && css.visibility !== 'hidden' && css.pointerEvents !== 'none';
    }).sort((a, b) => (Number(b.style.zIndex) || 0) - (Number(a.style.zIndex) || 0));
  };
  doc.elementFromPoint = (x, y) => doc.elementsFromPoint(x, y)[0] ?? null;
}

class RendererHandle {
  constructor(
    readonly evaluate: (read: HandleRead, arg?: unknown) => Promise<unknown>,
    readonly dispose: () => Promise<void>,
    readonly asElement: () => RendererHandle | null,
    readonly contentFrame: () => Promise<unknown>,
    readonly evaluateHandle: (read: HandleRead, arg?: unknown) => Promise<RendererHandle>,
  ) {}
}

export function independentFrameRealm(
  context: Pick<typeof globalThis, 'eval'> | (() => Pick<typeof globalThis, 'eval'>),
  transport?: FrameTransport,
  contentFrame?: (element: HTMLIFrameElement) => unknown,
) {
  const current = typeof context === 'function' ? context : () => context;
  const values = new WeakMap<RendererHandle, { owner: ReturnType<typeof current>; value: unknown }>();
  const inWindow = (callback: (...args: never[]) => unknown) => current().eval('(' + callback.toString() + ')');
  // Compare the complete request as an opaque value. Remote object identities
  // are per connection, so only their position in the arguments is portable.
  function dispatch(method: string, read: string | ((...args: never[]) => unknown), arg: unknown, deliver: () => unknown) {
    if (!transport) return deliver();
    const request = JSON.stringify([method, typeof read, String(read), arg],
      (_, item) => item instanceof RendererHandle ? { handle: true } : item);
    return transport(request, deliver);
  }
  function execute(method: string, read: FrameRead, arg?: unknown) {
    return dispatch(method, read, arg, () =>
      typeof read === 'string' ? current().eval(read) : inWindow(read)(unwrap(arg)));
  }
  const parent = {
    async evaluate(read: FrameRead, arg?: unknown) {
      return execute('Frame.evaluate', read, arg);
    },
    async evaluateHandle(create: FrameRead, arg?: unknown) {
      const pending = execute('Frame.evaluateHandle', create, arg);
      const owner = current();
      return makeHandle(owner, await pending);
    },
  };

  function makeHandle(owner: ReturnType<typeof current>, value: unknown): RendererHandle {
    function invoke(method: string, read: HandleRead, arg?: unknown) {
      return dispatch(method, read, arg, () => {
        const subject = unwrap(handle);
        return typeof read === 'string' ? current().eval(read) : inWindow(read)(subject, unwrap(arg));
      });
    }
    const handle: RendererHandle = new RendererHandle(
      async (read, arg) => invoke('JSHandle.evaluate', read, arg),
      async () => { values.delete(handle); },
      () => (value as Node | null)?.nodeType ? handle : null,
      async () => contentFrame?.(unwrap(handle) as HTMLIFrameElement) ?? null,
      async (read, arg) => makeHandle(owner, await invoke('JSHandle.evaluateHandle', read, arg)),
    );
    values.set(handle, { owner, value });
    return handle;
  }

  function unwrap(value: unknown): unknown {
    if (value instanceof RendererHandle) {
      const bound = values.get(value);
      if (!bound) throw new Error('Disposed handle or different parent frame');
      if (bound.owner !== current()) throw new Error('Execution context was destroyed by navigation');
      return bound.value;
    }
    if (Array.isArray(value)) return value.map(unwrap);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unwrap(item)]));
    }
    return value;
  }

  function evaluate(element: HTMLIFrameElement, read: (element: HTMLIFrameElement, arg?: unknown) => unknown, arg?: unknown) {
    return dispatch('ElementHandle.evaluate', read, arg, () => inWindow(read)(element, unwrap(arg)));
  }

  return { parent, evaluate };
}
