import { beforeRead, UnansweredObservation } from '../util/observation';
import { randomUUID } from 'node:crypto';
import type { Frame, JSHandle, Page } from 'playwright';
import type { TargetEntry } from './targets';
import { PlaywrightFrameTarget } from './webview-session';

/** The browser exposes frameElement only across an accessible parent boundary.
 * A URL comparison would incorrectly accept sandboxed frames or reject srcdoc.
 */
type ObservedDocument = { title: string; identity: string; recordingToken?: string };
type Observation = ObservedDocument | null | undefined; // observed, inaccessible, or no reliable response

// One private handle per parent realm. Old documents are weak keys. Nothing is installed in
// the application's globals or DOM and an anchor change keeps the same Document object.
type DocumentMap = JSHandle<WeakMap<Document, string>>;
const registries = new WeakMap<Frame, Promise<DocumentMap>>();
function documentMap(parent: Frame): Promise<DocumentMap> {
  const existing = registries.get(parent);
  if (existing) return existing;
  const pending = parent.evaluateHandle(() => new WeakMap<Document, string>());
  registries.set(parent, pending);
  void pending.catch(() => { if (registries.get(parent) === pending) registries.delete(parent); });
  return pending;
}

async function readDocument(frame: Frame, signal: AbortSignal, retry = true): Promise<Observation> {
  const parent = frame.parentFrame();
  if (!parent) return null;
  let registry: Promise<DocumentMap> | undefined;
  try {
    // A native guest may leave an empty Frame even after removal. Its host knows immediately
    // whether there is a readable document, without waiting for a guest renderer to respond.
    const owner = await frame.frameElement();
    const release = () => { void owner.dispose().catch(() => undefined); };
    if (signal.aborted) { release(); return; }
    signal.addEventListener('abort', release, { once: true });
    beforeRead();
    registry = documentMap(parent);
    const documents = await registry;
    if (signal.aborted) return;
    beforeRead();
    return await owner.evaluate((element, { documents, next }) => {
      const doc = (element as HTMLIFrameElement).contentDocument;
      let current: Window | null = doc?.defaultView ?? null;
      if (!doc || !current || current === current.top) return null;
      while (current !== current.top) {
        const parentView: Window | null = current.frameElement?.ownerDocument.defaultView ?? null;
        if (!parentView || parentView !== current.parent) return null;
        current = parentView;
      }
      const identity = documents.get(doc) ?? next;
      documents.set(doc, identity);
      const recordingToken = Object.getOwnPropertyDescriptor(doc.defaultView!, '__atgFrameToken')?.value;
      return { title: doc.title, identity, recordingToken };
    }, { documents, next: randomUUID() });
  } catch {
    // Reloading a parent keeps its Frame but destroys its execution realm. Refresh only
    // a dead registry. A single detached child must not invalidate the IDs of its siblings.
    try { beforeRead(); } catch { return; }
    if (registry && retry && !signal.aborted && !frame.isDetached()) {
      const alive = await registry.then(map => map.evaluate(() => true)).catch(() => false);
      if (!alive && !signal.aborted) {
        if (registries.get(parent) === registry) registries.delete(parent);
        return readDocument(frame, signal, false);
      }
    }
    // A navigation or a lost reply does not prove the frame is cross-origin.
    return;
  }
}

// Release even when the remote evaluation never returns. Late handles are released on arrival.
// Keep at most one outstanding read per Frame. Its expired result cannot repopulate a later list.
const probing = new WeakMap<Frame, Promise<Observation>>();
function observe(frame: Frame): Promise<Observation> {
  const signal = beforeRead();
  const pending = probing.get(frame);
  if (pending) return pending;
  const result = new Promise<Observation>(resolve => {
    const controller = new AbortController();
    const stop = () => {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', stop);
      controller.abort();
      resolve(undefined);
    };
    signal?.addEventListener('abort', stop, { once: true });
    const deadline = setTimeout(stop, 1000);
    void readDocument(frame, controller.signal).then(doc => {
      signal?.removeEventListener('abort', stop);
      clearTimeout(deadline);
      controller.abort();
      probing.delete(frame);
      resolve(doc);
    });
  });
  probing.set(frame, result);
  return result;
}

/** A Frame object can outlive the document it contained during discovery. */
export async function assertEmbeddedAccess(frame: Frame, identity?: string): Promise<ObservedDocument> {
  const doc = frame.isDetached() ? null : await observe(frame);
  if (!doc || frame.isDetached() || (identity !== undefined && doc.identity !== identity)) {
    const Failure = doc === undefined ? UnansweredObservation : Error;
    throw new Failure('CDP_TARGET_UNAVAILABLE: 子页面已更换或无法确认同源归属，请重新读取界面列表');
  }
  return doc;
}

/** Discovery and recording share the identity of a still accessible Frame. */
export function embeddedFrameEntry(frame: Frame, title: string, identity?: string, prior?: TargetEntry): TargetEntry {
  const existing = prior?.info.id.startsWith('frame-') && prior.frameDocument === identity ? prior : undefined;
  const id = existing?.info.id ?? 'frame-' + randomUUID();
  return {
    info: { id, type: 'webview', title: title || frame.name() || 'iframe', isMain: false },
    target: existing?.target ?? new PlaywrightFrameTarget(id, frame, async () => { await assertEmbeddedAccess(frame, identity); }),
    page: frame.page(), frame, frameDocument: identity,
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
  const documents = await Promise.all(candidates.map(observe));
  const entries: TargetEntry[] = [];
  for (const [index, frame] of candidates.entries()) {
    const page = frame.page();
    const doc = documents[index];
    if (frame.isDetached() || page.isClosed()) continue;
    if (doc === undefined && requireComplete) throw new Error('点选前未能确认子页面是否可用，请重新点选');
    if (doc == null) continue;
    const entry = embeddedFrameEntry(frame, doc.title, doc.identity, prior.get(frame));
    if (!nativeIds.has(entry.info.id)) entries.push(entry);
  }
  return entries;
}
