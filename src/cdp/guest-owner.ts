import type { Page } from 'playwright';
import { MODAL_SCOPE_SOURCE } from './modal-scope';
import type { TargetEntry } from './targets';

// Electron gives the guest a separate renderer. Its own layout boxes can remain
// visible after the embedding element was hidden or blocked by a host dialog.
const navigationId = 'window.navigation?.currentEntry?.id';
type Probe = { done: Promise<void>; expired: boolean };
const pending = new WeakMap<Page, Probe>();
const unavailable = '无法确认内嵌页面的可见宿主，未执行操作';

function inspectHost(id: string): string {
  return `(async () => {
    const roots = [document], views = [];
    for (const root of roots) {
      for (const node of root.querySelectorAll('*')) {
        if (node.shadowRoot) roots.push(node.shadowRoot);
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
      reject(new Error(unavailable));
    }, 3000);
  });
  try {
    for (let prior = pending.get(host); prior; prior = pending.get(host)) {
      if (prior.expired) throw new Error(unavailable);
      await Promise.race([prior.done, deadline]);
    }
    const scan = host.evaluate<boolean>(inspectHost(id));
    const release = () => { pending.delete(host); };
    own = { done: scan.then(release, release), expired: false };
    pending.set(host, own);
    if (!await Promise.race([scan, deadline])) throw new Error(unavailable);
  } finally { clearTimeout(timer); }
}

/** Confirm this exact guest and recheck navigation in the same turn as the operation. */
export async function bindGuestOperation(entry: TargetEntry, source: string): Promise<string> {
  const host = entry.guestHost;
  if (host === undefined) return source;
  if (!host || host.isClosed()) throw new Error(unavailable);
  const id = await entry.target.evaluate<unknown>(navigationId);
  if (typeof id !== 'string' || !id) throw new Error(unavailable);
  await verifyOwner(host, id);
  return `(() => {
    if (${navigationId} !== ${JSON.stringify(id)}) throw new Error('内嵌页面已变化，未执行操作');
    return ${source};
  })()`;
}
