// A debugger target may expose several JavaScript worlds for the outer page
// and for each of its same-origin frames. World creation order is not UI identity.
import { parentPoint } from './frame-hit-point';
import { MODAL_SCOPE_SOURCE } from './modal-scope';

// Do not follow window.parent: an embedding host may expose a message proxy there.
const DOCUMENT_ROOT = `
  let root = window;
  for (let depth = 0; root.frameElement; depth++) {
    const owner = root.frameElement.ownerDocument.defaultView;
    if (!owner || owner === root || depth >= 32) throw new Error('无法确认内嵌页面归属');
    root = owner;
  }`;

/** Return the frame element owning the selected document, or null for the target itself.
 * An outer page with its own content is never silently replaced by an embedded page.
 */
export const GUEST_FRAME_SOURCE = `(() => {
  ${DOCUMENT_ROOT}
  const visible = e => {
    if (!e.isConnected || !e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    for (let node = e; node; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
      if (node.matches('[hidden],[inert],[aria-hidden="true" i]')) return false;
    }
    const box = e.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  const controls = 'a[href],button,input,textarea,select,summary,[role=button],[role=textbox],[contenteditable=true]';
  // The containing page and the child frames can both render their only controls in open roots.
  const hasContent = (doc, frames) => {
    if (!doc.documentElement) return false;
    const scopes = [doc.body || doc.documentElement];
    for (const scope of scopes) {
      const walk = doc.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      for (let node; (node = walk.nextNode());) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (node.shadowRoot) scopes.push(node.shadowRoot);
          if (node.matches('iframe,frame')) frames.push(node);
          else if (node.matches(controls) && visible(node)) return true;
        } else if (node.data.trim()) {
          const host = node.parentElement || node.getRootNode().host;
          if (host && !host.closest('script,style,noscript,template') && visible(host)) return true;
        }
      }
    }
    return false;
  };
  const pending = [root.document];
  let owner = null;
  const visited = new Set();
  for (const doc of pending) {
    if (visited.has(doc)) throw new Error('内嵌页面的归属已变化');
    visited.add(doc);
    const frames = [];
    if (hasContent(doc, frames)) {
      if (doc === root.document) return null;
      if (owner) throw new Error('内嵌页面有多个可见业务区域，无法唯一确认操作对象');
      owner = doc.defaultView.frameElement;
      continue;
    }
    if (doc === root.document && !frames.length) return null;
    for (const frame of frames) {
      if (!visible(frame)) continue;
      const child = frame.contentDocument;
      if (child) pending.push(child);
    }
  }
  if (!owner) throw new Error('内嵌页面还没有可见业务内容，请重新观察');
  return owner;
})()`;

// A page inside a webview has its own navigation entry. The outer entry is
// what the embedding Electron webview exposes to its owner.
export const GUEST_NAVIGATION = `(() => {
  ${DOCUMENT_ROOT}
  return root.navigation?.currentEntry?.id;
})()`;

/** Revalidate the original document inside the dispatch evaluation. */
export function requireGuestDocument(source: string): string {
  return `(() => {
    if ((${GUEST_FRAME_SOURCE}) !== window.frameElement) throw new Error('内嵌页面的可见内容已变化，请重新观察');
    return (${source});
  })()`;
}

/** CDP pointer coordinates are relative to the guest's viewport, not the child frame.
 * Recheck each parent hit as well: a mask may appear between hover and press.
 */
export const NESTED_GUEST_POINT = `function () {
  if ((${GUEST_FRAME_SOURCE}) !== window.frameElement) throw new Error('内嵌页面的归属已变化，未按下');
  let point = this();
  for (let frame = window.frameElement; frame; frame = frame.ownerDocument.defaultView.frameElement) {
    const doc = frame.ownerDocument;
    (${MODAL_SCOPE_SOURCE})(doc).require(frame);
    const mapped = (${parentPoint.toString()})(frame, point);
    point = { ...point, ...mapped };
  }
  return point;
}`;
