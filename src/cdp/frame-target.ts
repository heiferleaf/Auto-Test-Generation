import type { Frame, JSHandle, Page } from 'playwright';
import type { FrameTarget } from '../types/step';
import { beforeRead, cancellableRead, delay, UnansweredObservation } from '../util/observation';
import { embeddedFrameEntry } from './embedded-frames';
import { RENDERED_TEXT_SOURCE } from './rendered-text';
import type { TargetEntry } from './targets';

/** Inspect the visible child documents in one renderer turn. A title, frame index or
 * staggered observations from different renderers cannot establish uniqueness. */
function findFrameSource(line: string, fromChild = false): string {
  return `(() => {
    const marker = ${JSON.stringify(line)};
    let found = null;
    function matches(document) {
      // The text reader needs the child's realm for native getters, slots and ranges.
      const view = document.defaultView;
      const { HTMLElement, HTMLSlotElement, Node, Element } = view;
      const getComputedStyle = view.getComputedStyle.bind(view);
      ${RENDERED_TEXT_SOURCE}
      return renderedTextOf(document.body, true).split(/\\r\\n?|\\n|\\u2028|\\u2029/).some(row => row.trim() === marker);
    }
    function visible(owner) {
      if (!owner.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      const rect = owner.getBoundingClientRect();
      if (!owner.clientWidth || !owner.clientHeight || rect.width <= 0 || rect.height <= 0) return false;
      for (let node = owner; node; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
        if (node.hasAttribute('hidden') || node.hasAttribute('inert') || node.getAttribute('aria-hidden')?.toLowerCase() === 'true') return false;
      }
      return true;
    }
    const roots = [${fromChild ? 'window.top.document' : 'document'}];
    while (roots.length) {
      const root = roots.pop();
      for (const node of root.querySelectorAll('*')) {
        if (node.shadowRoot) roots.push(node.shadowRoot);
        if (node.localName !== 'iframe') continue;
        const child = node.contentDocument;
        if (!child?.body || !child.defaultView?.innerWidth || !child.defaultView.innerHeight || !visible(node)) continue;
        if (matches(child)) {
          if (found) throw new Error('CDP_FRAME_AMBIGUOUS: 多个可见子页包含同一业务标识');
          found = child;
        }
        roots.push(child);
      }
    }
    return found;
  })()`;
}

/** Reuse the exact playback decision inside the click handler, before a page can switch records. */
export function frameMatchSource(line: string): string {
  return `${findFrameSource(line.trim(), true)} === document`;
}

/** A list can switch records and switch back between two CDP replies.
 * Verify the unique visible business line in the same JS turn as the read. */
export function bindFrameRead(entry: TargetEntry, source: string): string {
  if (!entry.frameText) return source;
  return `(() => {
    if (!(${frameMatchSource(entry.frameText)})) {
      throw new Error('CDP_FRAME_CHANGED: 读取时的详情子页与原业务标识不符');
    }
    return (${source});
  })()`;
}

// Retain the original Document in the host execution context. A Playwright Frame
// survives a navigation, but a replacement document must not inherit its permission.
type Binding = { entry: TargetEntry; document: JSHandle<Document | null> };
const changed = () => new Error('CDP_FRAME_CHANGED: 原详情子页已移除、重建或业务标识已变化');

// At most one unresolved scan per host. If a renderer stops replying, later runs
// must not accumulate requests or borrow an answer from a previous deadline.
const probing = new WeakSet<Page>();

async function probe(page: Page, source: string, line: string, deadline: number, prior?: Binding): Promise<Binding | null> {
  if (probing.has(page)) throw new UnansweredObservation('CDP_FRAME_BUSY: 上一次详情页读取尚未返回');
  const expired = new UnansweredObservation('CDP_FRAME_TIMEOUT: 等待详情子页业务标识超时');
  const owned = new Set<JSHandle>();
  let closed = false;
  function retain<T extends JSHandle>(handle: T): T {
    if (closed) {
      void handle.dispose().catch(() => undefined);
      throw expired;
    }
    owned.add(handle);
    beforeRead();
    return handle;
  }

  async function inspect(): Promise<Binding | null> {
    const doc = retain(await page.evaluateHandle<Document | null>(source));
    if (prior) {
      if (prior.entry.frame?.isDetached() ||
          !await doc.evaluate((current, original) => !!current && current === original, prior.document)) {
        throw changed();
      }
      return prior;
    }
    const handle = retain(await doc.evaluateHandle(current => current?.defaultView?.frameElement ?? null));
    const owner = handle.asElement();
    if (!owner) return null;
    const frame = await owner.contentFrame();
    beforeRead();
    if (closed || !frame || frame.isDetached() || frame.page() !== page ||
        !await owner.evaluate((el, original) => (el as HTMLIFrameElement).contentDocument === original, doc)) {
      throw changed();
    }
    return { entry: { ...embeddedFrameEntry(frame, line), frameText: line }, document: doc };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(expired), deadline - performance.now());
  });
  try {
    const match = await cancellableRead(() => {
      probing.add(page);
      return Promise.race([inspect().finally(() => probing.delete(page)), limit]);
    });
    if (performance.now() >= deadline) throw expired;
    if (match) owned.delete(match.document); // Only the run owns a successful binding.
    return match;
  } finally {
    closed = true;
    clearTimeout(timer);
    for (const handle of owned) void handle.dispose().catch(() => undefined);
    owned.clear();
  }
}

async function locate(page: Page, line: string, timeout: number, prior?: Binding): Promise<Binding> {
  const deadline = performance.now() + timeout;
  const source = findFrameSource(line);
  while (performance.now() < deadline) {
    const match = await probe(page, source, line, deadline, prior);
    if (match) return match;
    await delay(Math.min(100, Math.max(0, deadline - performance.now())), beforeRead());
  }
  throw new Error('CDP_FRAME_TIMEOUT: 等待详情子页业务标识超时');
}

/** One resolver per run. A failed preview cannot restart its search during dispatch. */
export function frameResolver(host?: TargetEntry) {
  const bound = new Map<string, Binding>();
  const failures = new Map<string, Error>();
  return {
    async resolveFrame(ref: FrameTarget): Promise<TargetEntry> {
      const page = host?.page;
      if (!page || page.isClosed()) throw new Error('CDP_DEFAULT_TARGET_UNAVAILABLE: 无法确认详情页的唯一主界面');
      const line = ref.frameText.trim();
      const failure = failures.get(line);
      if (failure) throw failure;
      const prior = bound.get(line);
      try {
        const binding = await locate(page, line, prior ? 5000 : ref.timeoutMs ?? 5000, prior);
        bound.set(line, binding);
        return binding.entry;
      } catch (error) {
        const reason = error instanceof Error ? error : new Error(String(error));
        failures.set(line, reason);
        throw reason;
      }
    },
    releaseFrames() {
      for (const binding of bound.values()) void binding.document.dispose().catch(() => undefined);
      bound.clear();
      failures.clear();
    },
  };
}
