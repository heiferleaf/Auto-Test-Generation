import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle, JSHandle } from 'playwright';
import type { Locator } from '../types/step';
import { DISCLOSURE_SUMMARY_SOURCE } from './click-handler';
import { cssCandidatesSource, ELEMENT_NAME_SOURCE, elementOperationSource, visibleSubjectSource } from './dom-query';
import { MODAL_SCOPE_SOURCE } from './modal-scope';
import { DRAFT_READBACK } from './draft-readback';

type DraftStatus = 'applied' | 'declined' | 'pending';
type DraftEdit = { status(): DraftStatus; release(): void };
type FieldSelection = {
  identity: Locator;
  subject: JSHandle<{ subject?: Element; hostOf?: (node: Element) => Element | undefined }>;
};

// beforeinput must be cancelled synchronously. A second Playwright query cannot run until after
// Chromium has written. Reuse the same subject matcher and the original label/descendant resolver.
function fieldSelectionSource(identity: Locator): string {
  const loc = { ...identity, role: identity.role || undefined, name: identity.name || undefined };
  return `
    ${DISCLOSURE_SUMMARY_SOURCE}
    ${ELEMENT_NAME_SOURCE}
    const identity = ${JSON.stringify(loc)};
    const css = ${cssCandidatesSource(true)};
    const candidates = () => {
      const nodes = identity.css ? css(identity.css) : null;
      if (!identity.xpath) return nodes || css('[data-testid]');
      const path = identity.xpath.replace(/^xpath=/, '');
      const result = document.evaluate(path, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      const filter = nodes && new Set(nodes);
      return Array.from({ length: result.snapshotLength }, (_, i) => result.snapshotItem(i))
        .filter(node => node.nodeType === 1 && (!filter || filter.has(node)));
    };
    const select = (${visibleSubjectSource(loc, 'FILL')});
    const originalRole = roleOf(el), originalName = nameOf(el) || el.placeholder;
    const sameSelection = () => {
      if (roleOf(el) !== originalRole || (nameOf(el) || el.placeholder) !== originalName) return false;
      if (state.subject) {
        return select(candidates(), el) === state.subject && state.hostOf(state.subject) === el;
      }
      if (!identity.css && !identity.xpath) {
        // Native fields may gain a visible namesake during focus or beforeinput. A draft's
        // own text is mutable, so only compare stable field identity before the edit.
        if (!field || (!identity.name && !identity.role)) return true;
        const keys = css('input, textarea, [role], [contenteditable]');
        const modal = scope(document);
        const alternate = node => {
          if (node === el || !modal.allows(node) || roleOf(node) !== originalRole) return false;
          if (!identity.name) return visible(node);
          const name = nameOf(node) || node.placeholder || '';
          return (identity.textExact ? name === identity.name : name.toLowerCase().includes(identity.name.toLowerCase())) && visible(node);
        };
        if (keys.some(alternate)) {
          throw new Error('FILL: 聚焦后出现多个匹配的输入框，定位已变化');
        }
        return true;
      }
      // Bare paths may name several fragments in one editor. Count each editing host once.
      const modal = scope(document);
      const hosts = new Set();
      for (const node of candidates()) {
        const host = state.hostOf(node);
        if (host && modal.allows(node) && modal.allows(host) && visible(host)) hosts.add(host);
      }
      return hosts.size === 1 && hosts.has(el);
    };
  `;
}

const FOCUS_EDITOR = String.raw`
    const doc = el.ownerDocument;
    const win = doc.defaultView;
    const scope = (${MODAL_SCOPE_SOURCE});
    const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
    const originalType = el.type;
    const originalForm = field && el.form;
    const originalFieldName = el.getAttribute('name');
    const originalId = el.getAttribute('data-testid');
    const visible = node => {
      const box = node.getBoundingClientRect();
      if (!box.width || !box.height || node.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return false;
      for (let parent = node; parent; parent = parent.assignedSlot || parent.parentElement || parent.getRootNode().host) {
        if (parent.matches('[aria-hidden="true" i],[inert],[hidden]')) return false;
      }
      return true;
    };
    const editable = () => {
      if (!el.isConnected || el.ownerDocument !== doc || el.editContext || !visible(el)) return false;
      for (let frame = win.frameElement; frame; frame = frame.ownerDocument.defaultView?.frameElement) {
        if (!visible(frame)) return false;
      }
      if (field && (el.form !== originalForm || el.getAttribute('name') !== originalFieldName)) return false;
      if (field ? el.matches(':disabled') || el.readOnly || el.type !== originalType
          : !el.isContentEditable || el.parentElement?.isContentEditable) return false;
      for (let node = el; node; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
        if (node.matches('[aria-readonly="true" i],[aria-disabled="true" i],:disabled')) return false;
      }
      return true;
    };
    const focused = () => el.getRootNode().activeElement === el;
    let selectionError;
    const stillSelected = () => {
      try { return editable() && el.getAttribute('data-testid') === originalId && sameSelection(); }
      catch (error) {
        // Cancel synchronously, then report the actual ambiguity once the browser releases the event.
        selectionError ??= error;
        return false;
      }
    };
    scope(doc).require(el);
    if (!editable()) throw new Error('FILL: 目标不可编辑或为只读');
    el.focus();
    scope(doc).require(el);
    // The focus check can report why a recipient changed. Event listeners must instead veto synchronously.
    if (!focused() || !editable() || el.getAttribute('data-testid') !== originalId || !sameSelection()) {
      throw new Error('FILL: 聚焦后焦点或编辑对象已变化，未填入');
    }
`;

// The same browser input path serves rich drafts and native fields. Guard only this pending edit.
const TRUSTED_EDIT_GUARD = String.raw`
    // A parent page may block a subframe without changing focus inside the child.
    const allowsEdit = () => scope(el.ownerDocument).allows(el);
    const listeners = new AbortController();
    let lostFocus = false, misdirected = false, receivedInput = false, beforeInput;
    const guard = event => {
      if (!event.isTrusted) return;
      if (event.type === 'beforeinput') {
        if (value === '' ? !event.inputType.startsWith('delete') : event.data !== value) return;
      } else if (value !== '' || event.key !== 'Delete') return;
      // Controlled editors can cancel the default action and render a new draft in this very
      // callback. Its former text may have been its name. Check the result on the pinned host.
      if (!field && event === beforeInput && event.defaultPrevented) return;
      const released = event.type === 'keyup' && beforeInput;
      if (lostFocus || !focused() || !allowsEdit() || !event.composedPath().includes(el) || (!released && !stillSelected())) {
        // An editor may advance focus after accepting the edit. Suppress the trailing Delete
        // release on the next field without reclassifying the completed edit as misdirected.
        if (event.type !== 'keyup' || !beforeInput) misdirected = true;
        event.preventDefault();
        event.stopImmediatePropagation();
      } else if (event.type === 'beforeinput') beforeInput = event;
    };
    const options = { capture: true, signal: listeners.signal };
    for (const type of ['beforeinput', 'keydown', 'keyup']) win.addEventListener(type, guard, options);
    // Delegated handlers can reassign a focused control. If the editor stops propagation,
    // check it at that boundary while Chromium can still cancel the default edit.
    const stopped = event => { if (event.cancelBubble) guard(event); };
    const bubble = { signal: listeners.signal };
    for (const type of ['beforeinput', 'keydown']) {
      // Delegation often stops at the form or a component root. Check that boundary too.
      for (let node = el; node; node = node.assignedSlot || node.parentNode || node.host) {
        node.addEventListener(type, stopped, bubble);
      }
      win.addEventListener(type, guard, bubble);
    }
    win.addEventListener('input', event => {
      if (event.isTrusted && event.composedPath().includes(el)) receivedInput = true;
    }, options);
    win.addEventListener('blur', event => {
      if (event.composedPath().includes(el)) {
        lostFocus = true;
        if (beforeInput?.eventPhase) {
          beforeInput.preventDefault();
          misdirected = true;
        }
      }
    }, options);
    // A disconnected driver cannot release the renderer handle. Limit the lifetime of the input guard.
    const timer = win.setTimeout(() => listeners.abort(), 5000);
  `;

/** Pin the resolved control through focus and beforeinput. A focus handler can open a dialog. */
export async function fillPinnedField(
  editor: ElementHandle<HTMLElement>, value: string, verifySelection: (() => Promise<void>) | undefined, selection: FieldSelection,
): Promise<void> {
  const prepare = `(el, state) => {
    const value = ${JSON.stringify(value)};
    ${fieldSelectionSource(selection.identity)}
    ${FOCUS_EDITOR}
    ${TRUSTED_EDIT_GUARD}
    return () => {
      win.clearTimeout(timer);
      listeners.abort();
      if (misdirected || (lostFocus && !receivedInput)) {
        scope(el.ownerDocument).require(el);
        if (selectionError) throw selectionError;
        throw new Error('FILL: 焦点或编辑对象已变化，未重试');
      }
    };
  }`;
  const finish = await editor.evaluateHandle((node, { source, state }) => (0, eval)(source)(node, state) as () => void,
    { source: prepare, state: selection.subject });
  try {
    try {
      await verifySelection?.();
      await editor.fill(value, { timeout: 1500 });
    } finally { await finish.evaluate(release => release()); }
  } finally { await finish.dispose().catch(() => undefined); }
}

/** Leave selection and beforeinput to the browser so an editor can apply the edit to its own model. */
export async function fillPinnedDraft(
  editor: ElementHandle<HTMLElement | SVGElement>, identity: Locator, value: string, verifyTarget?: () => Promise<void>,
): Promise<void> {
  const lookup = elementOperationSource(identity, 'return el;', {
    modalScope: true, requireUnique: true, visibleSemanticOnly: true, includeEditContextOwner: true,
  });
  const prepare = `el => {
    const sameSelection = () => ${lookup} === el;
    if (!sameSelection() || !el.isContentEditable) throw new Error('FILL: 已观察的编辑对象已变化');
    const value = ${JSON.stringify(value)};
    ${FOCUS_EDITOR}
    ${DRAFT_READBACK}
    const hadValue = matches();

    ${TRUSTED_EDIT_GUARD}
    return {
      release: () => { win.clearTimeout(timer); listeners.abort(); },
      status: () => {
        if (misdirected || !el.isConnected || (lostFocus && !beforeInput && !receivedInput)) {
          if (selectionError) throw selectionError;
          throw new Error('FILL: 焦点或编辑对象已变化，未重试');
        }
        const declined = beforeInput?.defaultPrevented;
        if (matches() && (!declined || !hadValue || receivedInput)) return 'applied';
        return declined ? 'declined' : 'pending';
      },
    };
  }`;
  const observation = await editor.evaluateHandle((node, source) => (0, eval)(source)(node) as DraftEdit, prepare);
  try {
    try {
      if (verifyTarget) await verifyTarget();
      await editor.fill(value, { timeout: 1500 });
    } finally {
      await observation.evaluate(edit => edit.release()).catch(() => undefined);
    }
    // Controlled editors can take over beforeinput and render on a later turn. Poll only the
    // original host after dispatch; a background renderer need not produce animation frames.
    const deadline = performance.now() + 1500;
    let status = await observation.evaluate(edit => edit.status());
    while (status !== 'applied') {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error(status === 'declined'
        ? 'FILL: 应用未采用请求的编辑结果，未重试' : 'FILL: 输入已派发，草稿内容与期望不符，未重试');
      await delay(Math.min(75, remaining));
      status = await observation.evaluate(edit => edit.status());
    }
  } finally {
    await observation.dispose().catch(() => undefined);
  }
}
