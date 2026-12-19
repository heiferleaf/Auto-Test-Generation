import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle } from 'playwright';
import type { Locator } from '../types/step';
import { elementOperationSource } from './dom-query';
import { MODAL_SCOPE_SOURCE } from './modal-scope';
import { DRAFT_READBACK } from './draft-readback';

type DraftStatus = 'applied' | 'declined' | 'pending';
type DraftEdit = { status(): DraftStatus; release(): void };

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
      if (lostFocus || !focused() || !allowsEdit() || !event.composedPath().includes(el)) {
        // An editor may advance focus after accepting the edit. Suppress the trailing Delete
        // release on the next field without reclassifying the completed edit as misdirected.
        if (event.type !== 'keyup' || !beforeInput) misdirected = true;
        event.preventDefault();
        event.stopImmediatePropagation();
      } else if (event.type === 'beforeinput') beforeInput = event;
    };
    const options = { capture: true, signal: listeners.signal };
    for (const type of ['beforeinput', 'keydown', 'keyup']) win.addEventListener(type, guard, options);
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
export async function fillPinnedField(editor: ElementHandle<HTMLElement>, value: string, verifySelection?: () => Promise<void>): Promise<void> {
  const prepare = `el => {
    const value = ${JSON.stringify(value)};
    const win = el.ownerDocument.defaultView;
    const scope = (${MODAL_SCOPE_SOURCE});
    const focused = () => el.isConnected && el.getRootNode().activeElement === el;
    scope(el.ownerDocument).require(el);
    if (el.matches(':disabled') || el.readOnly) throw new Error('FILL: 目标不可编辑或为只读');
    el.focus();
    scope(el.ownerDocument).require(el);
    if (!focused()) throw new Error('FILL: 焦点或编辑对象已变化');
    // Never let Playwright wait for a different record to unlock the same input.
    if (el.matches(':disabled') || el.readOnly || !el.getClientRects().length) {
      throw new Error('FILL: 聚焦后目标不再可编辑，未填入');
    }
    ${TRUSTED_EDIT_GUARD}
    return () => {
      win.clearTimeout(timer);
      listeners.abort();
      if (misdirected || (lostFocus && !receivedInput)) {
        scope(el.ownerDocument).require(el);
        throw new Error('FILL: 焦点或编辑对象已变化，未重试');
      }
    };
  }`;
  const finish = await editor.evaluateHandle((node, source) => (0, eval)(source)(node) as () => void, prepare);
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
  const prepare = `pinned => ${elementOperationSource(identity, `
    if (!el || el !== pinned || !el.isContentEditable || el.parentElement?.isContentEditable || el.editContext) {
      throw new Error('FILL: 已观察的编辑对象已变化');
    }
    for (let node = el; node; node = node.parentElement || node.getRootNode().host) {
      if (node.matches('[aria-readonly="true" i],[aria-disabled="true" i],:disabled,[inert]')) {
        throw new Error('FILL: 目标不可编辑或为只读');
      }
    }
    const value = ${JSON.stringify(value)};
    const win = el.ownerDocument.defaultView;
    const focused = () => el.isConnected && el.getRootNode().activeElement === el;
    const scope = (${MODAL_SCOPE_SOURCE});
    el.focus();
    scope(el.ownerDocument).require(el);
    if (!focused()) throw new Error('FILL: 焦点或编辑对象已变化');
    if (!el.isContentEditable || el.matches('[aria-readonly="true" i],[aria-disabled="true" i]') || !el.getClientRects().length) {
      throw new Error('FILL: 聚焦后目标不再可编辑，未填入');
    }
    ${DRAFT_READBACK}
    const hadValue = matches();

    ${TRUSTED_EDIT_GUARD}
    return {
      release: () => { win.clearTimeout(timer); listeners.abort(); },
      status: () => {
        if (misdirected || !el.isConnected || (lostFocus && !beforeInput && !receivedInput)) {
          throw new Error('FILL: 焦点或编辑对象已变化，未重试');
        }
        const declined = beforeInput?.defaultPrevented;
        if (matches() && (!declined || !hadValue || receivedInput)) return 'applied';
        return declined ? 'declined' : 'pending';
      },
    };
  `, { modalScope: true, requireUnique: true, visibleSemanticOnly: true, includeEditContextOwner: true })}`;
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
