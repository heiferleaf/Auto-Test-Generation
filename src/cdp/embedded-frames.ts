import { randomUUID } from 'node:crypto';
import type { Frame, Page } from 'playwright';
import type { TargetEntry } from './targets';
import { PlaywrightFrameTarget } from './webview-session';

/** The browser exposes frameElement only across an accessible parent boundary.
 * A URL comparison would incorrectly accept sandboxed frames or reject srcdoc.
 */
type EmbeddedTitle = string | null | undefined; // title, confirmed inaccessible, or no reliable response
async function readEmbeddedTitle(frame: Frame, signal: AbortSignal): Promise<EmbeddedTitle> {
  try {
    // A native guest may leave an empty Frame even after removal. Its host knows immediately
    // whether there is a readable document, without waiting for a guest renderer to respond.
    const owner = await frame.frameElement();
    const release = () => { void owner.dispose().catch(() => undefined); };
    if (signal.aborted) { release(); return; }
    signal.addEventListener('abort', release, { once: true });
    return await owner.evaluate(element => {
      const doc = (element as HTMLIFrameElement).contentDocument;
      let current: Window | null = doc?.defaultView ?? null;
      if (!doc || !current || current === current.top) return null;
      while (current !== current.top) {
        const parentView: Window | null = current.frameElement?.ownerDocument.defaultView ?? null;
        if (!parentView || parentView !== current.parent) return null;
        current = parentView;
      }
      return doc.title;
    });
  } catch {
    // A navigation or a lost reply does not prove the frame is cross-origin.
    return;
  }
}

// Release even when the remote evaluation never returns. Late handles are released on arrival.
// Keep at most one outstanding read per Frame. Its expired result cannot repopulate a later list.
const probing = new WeakMap<Frame, Promise<EmbeddedTitle>>();
function embeddedTitle(frame: Frame): Promise<EmbeddedTitle> {
  const pending = probing.get(frame);
  if (pending) return pending;
  const result = new Promise<EmbeddedTitle>(resolve => {
    const controller = new AbortController();
    const deadline = setTimeout(() => {
      controller.abort();
      resolve(undefined);
    }, 1000);
    void readEmbeddedTitle(frame, controller.signal).then(title => {
      clearTimeout(deadline);
      controller.abort();
      probing.delete(frame);
      resolve(title);
    });
  });
  probing.set(frame, result);
  return result;
}

/** A Frame object can outlive the document it contained during discovery. */
export async function assertEmbeddedAccess(frame: Frame): Promise<void> {
  if (frame.isDetached() || await embeddedTitle(frame) == null || frame.isDetached()) {
    throw new Error('CDP_TARGET_UNAVAILABLE: 无法确认子页面仍属于同源宿主，请重新读取界面列表');
  }
}

/** Discovery and recording share the identity of a still accessible Frame. */
export function embeddedFrameEntry(frame: Frame, title: string, prior?: TargetEntry): TargetEntry {
  const existing = prior?.info.id.startsWith('frame-') ? prior : undefined;
  const id = existing?.info.id ?? 'frame-' + randomUUID();
  return {
    info: { id, type: 'webview', title: title || frame.name() || 'iframe', isMain: false },
    target: existing?.target ?? new PlaywrightFrameTarget(id, frame, () => assertEmbeddedAccess(frame)),
    page: frame.page(), frame,
  };
}

/** Supplement native discovery without manufacturing identities from frame order, name or URL. */
export async function discoverEmbeddedFrames(
  pages: Page[], previous: TargetEntry[], nativeIds: ReadonlyMap<string, number>, requireComplete = false,
): Promise<TargetEntry[]> {
  const candidates = pages.flatMap(page => {
    if (page.isClosed() || !page.frames) return [];
    const main = page.mainFrame();
    return page.frames().filter(frame => frame !== main && !frame.isDetached());
  });
  if (!candidates.length) return [];
  const prior = new Map(previous.flatMap(entry => entry.frame ? [[entry.frame, entry] as const] : []));
  const titles = await Promise.all(candidates.map(embeddedTitle));
  const entries: TargetEntry[] = [];
  for (const [index, frame] of candidates.entries()) {
    const page = frame.page();
    const title = titles[index];
    if (frame.isDetached() || page.isClosed()) continue;
    if (title === undefined && requireComplete) throw new Error('点选前未能确认子页面是否可用，请重新点选');
    if (title == null) continue;
    const entry = embeddedFrameEntry(frame, title, prior.get(frame));
    if (!nativeIds.has(entry.info.id)) entries.push(entry);
  }
  return entries;
}
