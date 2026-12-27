// A Playwright handle belongs to one renderer context. Only the browser-side
// callback receives its value, including when the handle is nested in an argument.
type HandleRead = string | ((value: unknown, arg?: unknown) => unknown);
type FrameRead = string | ((arg?: unknown) => unknown);
export type FrameTransport = (request: string, deliver: () => unknown) => unknown;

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
