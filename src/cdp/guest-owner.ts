import { beforeRead, cancellableRead, UnansweredObservation } from '../util/observation';
import type { Page } from 'playwright';
import { MODAL_SCOPE_SOURCE } from './modal-scope';
import { GUEST_NAVIGATION } from './guest-document';
import { REQUIRE_VISIBLE_FRAME_HOSTS } from './frame-hit-point';
import { OPEN_ROOT_READER } from './dom-access';
import type { TargetEntry } from './targets';

// Electron gives the guest a separate renderer. Its own layout boxes can remain
// visible after the embedding element was hidden or blocked by a host dialog.
const navigationId = GUEST_NAVIGATION;
type Probe = { done: Promise<void>; expired: boolean };
const pending = new WeakMap<Page, Probe>();
const unavailable = '内嵌页面的宿主不可见或无法确认，未执行操作';

function inspectHost(id: string): string {
  return `(async () => {
    const roots = [document], views = [];
    const openRootOf = ${OPEN_ROOT_READER};
    for (const root of roots) {
      for (const node of root.querySelectorAll('*')) {
        const shadow = openRootOf(node);
        if (shadow) roots.push(shadow);
        if (node.localName === 'webview' && typeof node.executeJavaScript === 'function') views.push(node);
      }
    }
    // Only read the browser's current navigation identity. A title or URL can
    // be shared by multiple tabs, and indexes can change while awaiting the guest.
    const ids = await Promise.all(views.map(view =>
      view.executeJavaScript(${JSON.stringify(navigationId)}).catch(() => null)));
    const owners = views.filter((_, index) => ids[index] === ${JSON.stringify(id)});
    if (owners.length !== 1) return false;
    const owner = owners[0];
    const box = owner.getBoundingClientRect();
    if (!owner.isConnected || !owner.clientWidth || !owner.clientHeight || !box.width || !box.height ||
        !owner.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    for (let node = owner; node; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
      if (node.matches('[hidden], [inert], [aria-hidden="true" i]')) return false;
    }
    (${MODAL_SCOPE_SOURCE})(document).require(owner);
    return true;
  })()`;
}

// Simultaneous readers may need different guests. Queue just the host checks,
// never reuse a previous visibility result and never pile up calls to a stalled host.
async function verifyOwner(host: Page, id: string): Promise<void> {
  let own: Probe | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (own) own.expired = true;
      reject(new UnansweredObservation(unavailable));
    }, 3000);
  });
  try {
    for (let prior = pending.get(host); prior; prior = pending.get(host)) {
      if (prior.expired) throw new UnansweredObservation(unavailable);
      await cancellableRead(() => Promise.race([prior.done, deadline]));
    }
    beforeRead();
    const scan = host.evaluate<boolean>(inspectHost(id));
    const release = () => { pending.delete(host); };
    own = { done: scan.then(release, release), expired: false };
    pending.set(host, own);
    if (!await cancellableRead(() => Promise.race([scan, deadline]))) throw new Error(unavailable);
  } finally { clearTimeout(timer); }
}

export type GuestScope = { bind(source: string): string; verify(): Promise<void> };

/** Confirm this exact guest and recheck navigation in the same turn as the operation. */
export async function guestScope(
  entry: TargetEntry, read: (source: string) => Promise<unknown> = source => entry.target.evaluate(source),
): Promise<GuestScope | undefined> {
  const host = entry.guestHost;
  if (host === undefined) return;
  if (!host || host.isClosed()) throw new Error(unavailable);
  beforeRead();
  const id = await read(navigationId);
  if (typeof id !== 'string' || !id) throw new Error(unavailable);
  beforeRead();
  await verifyOwner(host, id);
  beforeRead();
  const bind = (source: string) => `(() => {
    if (${navigationId} !== ${JSON.stringify(id)}) throw new Error('内嵌页面已变化，未执行操作');
    return ${source};
  })()`;
  return { bind, verify: () => verifyOwner(host, id) };
}

/** Direct frame access is still possible when the parent hides or blocks the frame. */
export function bindFrameOperation(source: string): string {
  return `(() => {
    const owner = window.frameElement;
    if (!owner) throw new Error('内嵌页面的宿主不可见，未执行操作');
    ${REQUIRE_VISIBLE_FRAME_HOSTS}
    (${MODAL_SCOPE_SOURCE})(owner.ownerDocument).require(owner);
    return ${source};
  })()`;
}

export async function bindGuestOperation(entry: TargetEntry, source: string): Promise<string> {
  if (entry.frame) return bindFrameOperation(source);
  return (await guestScope(entry))?.bind(source) ?? source;
}
