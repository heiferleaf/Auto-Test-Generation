import { randomUUID } from 'node:crypto';
import type { Frame, Page } from 'playwright';
import type { TargetEntry } from './targets';
import { PlaywrightFrameTarget } from './webview-session';

/** The browser exposes frameElement only across an accessible parent boundary.
 * A URL comparison would incorrectly accept sandboxed frames or reject srcdoc.
 */
async function readEmbeddedTitle(frame: Frame): Promise<string | null> {
  try {
    return await frame.locator(':root').evaluate(root => {
      let current: Window | null = root.ownerDocument.defaultView;
      if (!current || current === current.top) return null;
      while (current !== current.top) {
        const parentView: Window | null = current.frameElement?.ownerDocument.defaultView ?? null;
        if (!parentView || parentView !== current.parent) return null;
        current = parentView;
      }
      return root.ownerDocument.title;
    }, undefined, { timeout: 1000 });
  } catch {
    // Navigation, detachment or an inaccessible document must not hide other targets.
    return null;
  }
}

// A locator timeout does not cover a renderer that stops replying during evaluation.
// Keep at most one outstanding read per Frame. Its expired result cannot repopulate a later list.
const probing = new WeakMap<Frame, Promise<string | null>>();
function embeddedTitle(frame: Frame): Promise<string | null> {
  const pending = probing.get(frame);
  if (pending) return pending;
  const result = new Promise<string | null>(resolve => {
    const deadline = setTimeout(() => resolve(null), 1000);
    void readEmbeddedTitle(frame).then(title => {
      clearTimeout(deadline);
      probing.delete(frame);
      resolve(title);
    });
  });
  probing.set(frame, result);
  return result;
}

/** A Frame object can outlive the document it contained during discovery. */
export async function assertEmbeddedAccess(frame: Frame): Promise<void> {
  if (frame.isDetached() || await embeddedTitle(frame) === null || frame.isDetached()) {
    throw new Error('CDP_TARGET_UNAVAILABLE: 无法确认子页面仍属于同源宿主，请重新读取界面列表');
  }
}

/** Supplement native discovery without manufacturing identities from frame order, name or URL. */
export async function discoverEmbeddedFrames(
  pages: Page[], previous: TargetEntry[], nativeIds: ReadonlyMap<string, number>,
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
    if (titles[index] === null || frame.isDetached() || page.isClosed()) continue;
    const priorEntry = prior.get(frame);
    const existing = priorEntry?.info.id.startsWith('frame-') ? priorEntry : undefined;
    const id = existing?.info.id ?? 'frame-' + randomUUID();
    if (nativeIds.has(id)) continue;
    const title = titles[index] || frame.name() || 'iframe';
    entries.push({
      info: { id, type: 'webview', title, isMain: false },
      target: existing?.target ?? new PlaywrightFrameTarget(id, frame, () => assertEmbeddedAccess(frame)), page, frame,
    });
  }
  return entries;
}
