// 录制监听注入脚本（M3）：注入到目标页面的 window，捕获用户交互。
// 主 page 与 webview 内层的注入脚本完全相同（都基于 DOM 事件 + window.__recBuf），
// 区别仅在于执行上下文（由 CdpTarget.evaluate 的 ctxId 决定）。抽到常量避免重复。
//
// 操作指令保留完整名称或可见文字。仅对非指令的辅助线索生成短摘要。
// 多层 DOM 定位（spec §2.2.1）：点击命中的往往是内层 span/i，需向上走到可交互祖先
// （button/a/input/有 role/有 data-testid），并补 css 祖先链，保证回放能定位到同一元素。
// TrustedHTML 兼容：仅用 createElement / 属性赋值，不碰 innerHTML。

import type { Locator } from '../types/step';
import { RECORDED_PATH_SOURCE } from '../cdp/recorded-path';
import type { PickAction } from '../types/pick';
import { EDITING_HOST_SOURCE } from '../cdp/editing-host';
import { REGION_EXPOSED_SOURCE } from '../cdp/region-hit';
import { MODAL_ANCESTORS } from '../cdp/modal-scope';
import { COMMAND_CAPTION_SOURCE, ELEMENT_NAME_SOURCE, elementOperationSource, requiresStructuralIdentity } from '../cdp/dom-query';
import { RENDERED_TEXT_SOURCE } from '../cdp/rendered-text';
import { CLICK_HANDLER_SOURCE, SUBMISSION_OWNER_SOURCE, DECLARED_CONTROL_SOURCE } from '../cdp/click-handler';

/** 无障碍/帮助文案不能当 locator.name：过长、或像屏幕阅读器说明。不是某款 App 的词表。 */
export function isNonActionableName(name?: string | null): boolean {
  if (!name) return false;
  const t = name.trim();
  if (t.length > 80) return true;
  if (/screen reader|not accessible|to enable|press .+\+|use .+ to /i.test(t)) return true;
  // 「发送 (Ctrl+Enter)」要留；超长且夹带快捷键的才当帮助文案。
  if (/\b(shift|ctrl|control|alt|meta)\s*\+\s*\S+/i.test(t) && t.length > 24) return true;
  return false;
}

/** 多行 aria-label 只取首行，并去掉末尾快捷键括号，得到可点的短名。 */
export function actionableName(name?: string | null): string | undefined {
  if (!name) return undefined;
  const line = name.split(/\r?\n/)[0].trim();
  const stripped = line.replace(/\s*\((?:Ctrl|Control|Shift|Alt|Cmd|Meta|⌘)[^)]*\)\s*$/i, '').trim();
  const candidate = stripped || line;
  if (!candidate || isNonActionableName(candidate)) return undefined;
  return candidate;
}

/**
 * 装饰角色不能当点击/填充目标：Playwright getByRole('presentation') 无意义且会失败。
 * generic 另议（有 name 时可能是自制控件）；这里只钉死 presentation / none。
 */
export function isNonActionableRole(role?: string | null): boolean {
  const r = (role || '').toLowerCase();
  return r === 'presentation' || r === 'none';
}

/** 录制/点选结果落库前去掉帮助文案 name，避免旧注入会话把 overlay 写进步骤。 */
export function sanitizeLocator(loc?: Locator): Locator | undefined {
  if (!loc) return loc;
  const out: Locator = { ...loc };
  // Exact clues identify the recorded object. Abbreviating a caption or
  // stripping its parenthesized suffix can redirect the step after a refresh.
  const clean = (value?: string) => out.textExact && value?.trim() ? value : actionableName(value);
  const cleaned = clean(out.name);
  if (cleaned) out.name = cleaned;
  else delete out.name;
  const cleanedText = clean(out.text);
  if (cleanedText) out.text = cleanedText;
  else delete out.text;
  // 回放不得走 getByRole('presentation')：有 css/testId 时丢掉装饰 role，让解析走 css。
  if (isNonActionableRole(out.role)) delete out.role;
  return out;
}

export const REC_INSTALL_FLAG = '__recInstalled';
export const REC_BUF = '__recBuf';
export const PICK_FLAG = '__pickInstalled';
export const PICK_RESULT = '__pickResult';

/**
 * Playwright `page.evaluate(string)` / `frame.evaluate(string)` 把参数当**表达式**，
 * 不是脚本。RECORD_INJECT / PICK_INJECT 是两段 IIFE 语句，直接塞进去会 SyntaxError，
 * 错误再被 injectRecorderIntoTargets 的 catch 吃掉，表现为「点了没步骤」。
 * 用间接 eval 当脚本执行，才能既装上监听，又保住 RECORD_DRAIN 的返回值。
 */
export function asPlaywrightExpression(source: string): string {
  return `(() => (0, eval)(${JSON.stringify(source)}))()`;
}

/**
 * 定位辅助（录制与点选共用，spec §2.2.1）：在页面上下文定义
 * `window.__atgInteractive`（判断可交互祖先）与 `window.__atgCssPath`（祖先链 css）。
 * 幂等：多次注入只定义一次。抽成共享片段，避免录制/点选两份 cssPath 漂移。
 */
const ATG_LOCATOR_HELPERS = `(() => {
  ${CLICK_HANDLER_SOURCE}
  ${DECLARED_CONTROL_SOURCE}
  ${ELEMENT_NAME_SOURCE}
  ${RENDERED_TEXT_SOURCE}
  ${COMMAND_CAPTION_SOURCE}
  // 每次注入都覆盖：旧会话若把任意 role（含 presentation）当成可交互，必须被新规则换掉。
  window.__atgActionable = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (attrOf(el, 'aria-hidden') === 'true') return false;
    if (attrOf(el, 'inert') !== null) return false;
    try {
      const r = el.getBoundingClientRect();
      if (r && (r.width === 0 || r.height === 0)) return false;
    } catch (_) {}
    return true;
  };
  window.__atgFillable = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const t = (el.tagName || '').toUpperCase();
    if (t === 'INPUT') return !/^(button|submit|reset|image|checkbox|radio|file|range|color|hidden)$/i.test(el.type || 'text');
    if (t === 'TEXTAREA') return true;
    if (el.isContentEditable) return true;
    const ce = attrOf(el, 'contenteditable');
    if (ce === '' || ce === 'true') return true;
    const role = (attrOf(el, 'role') || '').toLowerCase();
    return role === 'textbox' || role === 'searchbox' || role === 'combobox';
  };
  window.__atgInteractive = (el, includeClickHandler = true) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'A' || el.isContentEditable || declaresControl(el)) return true;
    const role = (Element.prototype.getAttribute.call(el, 'role') || '').toLowerCase();
    if (role === 'presentation' || role === 'none' || role === 'generic') return false;
    if (focusIndexOf(el) >= 0) return true;
    return includeClickHandler && hasClickHandler(el) && window.__atgActionable(el);
  };
  ${RECORDED_PATH_SOURCE}
  // 由 ev.target 向上取最近的可交互祖先；装饰 role / 0 尺寸 overlay 继续往上。找不到则 null（调用方丢弃该步）。
  window.__atgResolve = (el) => {
    // Slots and shadow hosts can own the action reached by a composed pointer event.
    const parentOf = node => node.assignedSlot || node.parentElement || node.getRootNode().host;
    let node = el;
    let crossedLabel = false;
    while (node && node.nodeType === 1 && !window.__atgInteractive(node)) {
      if (node.localName === 'label') crossedLabel = true;
      node = parentOf(node);
    }
    if (!node || node.nodeType !== 1) return null;
    // A label prevents disclosure activation. Its associated control receives its own click, including implicit labels.
    if (crossedLabel && isDisclosureSummary(node)) return null;
    if (!window.__atgActionable(node)) {
      let up = parentOf(node);
      while (up && up.nodeType === 1) {
        if (window.__atgInteractive(up) && window.__atgActionable(up)) return up;
        up = parentOf(up);
      }
    }
    return node;
  };
  window.__atgIsHelpName = (s) => {
    if (!s || typeof s !== 'string') return false;
    const t = s.trim();
    if (t.length > 80) return true;
    if (/screen reader|not accessible|to enable|press .+\\+|use .+ to /i.test(t)) return true;
    if (/\\b(shift|ctrl|control|alt|meta)\\s*\\+\\s*\\S+/i.test(t) && t.length > 24) return true;
    return false;
  };
  window.__atgLocatorHelpers = true;
  // 可访问名的「向下取」：label 挂在子元素而不是自身是通病（菜单项、图标按钮都常见）。
  // 只向上找会取到祖先的名字，于是同一菜单下多个条目录出来重名，看着像「只捕到一次」。
  // 顺序按 WAI-ARIA accname：自身 aria-label/name > 子树（直接子元素）可见文本 > 自身 title。
  // 只取值、不改 locator 指向的元素，避免把 locator 变深。
  window.__atgNameFromBelow = (node) => {
    if (!node || node.nodeType !== 1) return undefined;
    const clean = (s) => {
      if (!s) return undefined;
      const t = String(s).split(/\\r?\\n/)[0].trim().replace(/\\s*\\((?:Ctrl|Control|Shift|Alt|Cmd|Meta)[^)]*\\)\\s*$/i, '').trim();
      if (!t || window.__atgIsHelpName(t)) return undefined;
      return t;
    };
    const own = clean(attrOf(node, 'aria-label') || attrOf(node, 'name') || attrOf(node, 'data-testid'));
    if (own) return own;
    const ownTitle = clean(attrOf(node, 'title'));
    // 可填充节点不向下取文本：输入框里的文本是数据不是名字，跟着内容取名会让
    // 同一框的连续输入拿不到同一个 locator，宿主侧的连续 fill 合并因此失效。
    // 菜单项/图标按钮等不可填充节点仍要向下取，那才是 label 挂错位置的主战场。
    if (!window.__atgFillable(node)) {
      const kids = node.children || [];
      for (let i = 0; i < kids.length; i++) {
        const k = kids[i];
        if (attrOf(k, 'aria-hidden') === 'true') continue;
        let t = '';
        try { t = (k.innerText || k.textContent || '').trim(); } catch (_) { t = (k.textContent || '').trim(); }
        // 确定性：多个子元素时取第一个非空可见文本。
        const kid = clean(t) || clean(attrOf(k, 'aria-label') || attrOf(k, 'title'));
        if (kid) return kid.slice(0, 40);
      }
    }
    return ownTitle;
  };
  window.__atgEncodeLocator = (node, inheritName, scopeAction = false) => {
    if (!node) return {};
    // Playback checks the user-visible label, not the form key or the editable draft.
    // A textarea can have initial text in the DOM even after its value has changed.
    if (node.localName === 'textarea'
        || (node.localName === 'input' && (window.__atgFillable(node) || node.type === 'file'))) {
      const label = nameOf(node, undefined, { text: '' });
      const role = attrOf(node, 'role');
      return {
        ...(role && !/^(presentation|none)$/i.test(role) ? { role } : {}),
        css: window.__atgCssPath(node, true) || undefined,
        testId: attrOf(node, 'data-testid') || undefined,
        ...(label?.trim() && !window.__atgIsHelpName(label) ? { name: label, textExact: true } : {}),
      };
    }
    if (node.localName === 'select') {
      return {
        name: nameOf(node)?.trim() || undefined,
        testId: attrOf(node, 'data-testid') || undefined,
        css: window.__atgCssPath(node, scopeAction) || undefined,
      };
    }
    // A labelled toolbar or tablist describes the group. A native button owns its own action.
    const inputButton = hasInputButtonCaption(node);
    const nativeButton = scopeAction && inheritName && (node.localName === 'button' || inputButton);
    // An indexed input can be a submit button one day and a text field the next. Preserve action identity.
    const roleAttr = attrOf(node, 'role') || (nativeButton && inputButton ? 'button' : undefined);
    const roleLc = (roleAttr || '').toLowerCase();
    const fillable = window.__atgFillable(node);
    const path = window.__atgCssPath(node, scopeAction);
    const css = path && nativeButton ? commandPath(node, path) : path || undefined;
    const testId = attrOf(node, 'data-testid') || undefined;
    // A command's own label takes precedence over abbreviated text from
    // its children. Tab order does not determine the identity of a button.
    const explicit = Element.prototype.matches.call(node, '[aria-labelledby],[aria-label],[title]');
    const focusable = Number.isInteger(focusIndexOf(node));
    // An onclick card can keep the same id after its action changes. Record
    // the complete caption even when it has no role, focus index or label.
    const handlerCaption = scopeAction && hasHandlerCaption(node);
    if (scopeAction && !fillable && roleLc !== 'presentation' && roleLc !== 'none'
        && (explicit || nativeButton || handlerCaption || roleLc === 'button'
          || (focusable && (!roleOf(node) || roleLc === 'generic' || actionRoles.has(roleLc))))) {
      const label = nameOf(node);
      const caption = handlerCaption ? handlerText(node) : textOf(node).trim();
      // Names can be inherited from descendants. Check the visible verb independently
      // of how that name was computed, even when they happen to be identical today.
      const visibleTitle = nativeButton && !inputButton ? renderedTextOf(node) : '';
      if (label || caption) return {
        ...(roleAttr && roleLc !== 'generic' ? { role: roleAttr } : {}),
        css, testId,
        ...(label ? { name: label } : { text: caption }),
        ...(visibleTitle ? { text: visibleTitle } : {}),
        textExact: true,
      };
    }
    let named = inheritName && !nativeButton ? window.__atgNameFromBelow(node) : undefined;
    let cur = node, depth = 0;
    while (!named && cur && cur.nodeType === 1 && depth < 8) {
      if (attrOf(cur, 'aria-hidden') === 'true' || attrOf(cur, 'inert') !== null) {
        cur = cur.parentElement; depth++; continue;
      }
      const cand = nativeButton ? nameOf(node) :
        attrOf(cur, 'aria-label') || attrOf(cur, 'name') || (inheritName ? attrOf(cur, 'data-testid') : undefined);
      if (cand && !window.__atgIsHelpName(cand.split(/\\r?\\n/)[0].trim())) {
        named = cand.split(/\\r?\\n/)[0].trim().replace(/\\s*\\((?:Ctrl|Control|Shift|Alt|Cmd|Meta)[^)]*\\)\\s*$/i, '').trim() || cand.split(/\\r?\\n/)[0].trim();
        break;
      }
      if (!inheritName || nativeButton) break;
      cur = cur.parentElement; depth++;
    }
    const name = named || (!inheritName || fillable || nativeButton ? undefined : ((node.textContent || '').trim().slice(0, 40) || undefined));
    const loc = {
      role: (roleLc === 'presentation' || roleLc === 'none') ? undefined : roleAttr,
      name, testId, css,
    };
    if (!inheritName && !name && !loc.testId && !fillable) {
      const caption = scopeAction ? (node.innerText || node.textContent) : node.textContent;
      const text = (caption || '').trim().slice(0, 40);
      if (text) loc.text = text;
    }
    return loc;
  };
  // 动作录制解析可执行祖先；条件点选保留实际观察对象，只共用编码。
  window.__atgLocOf = (el) => window.__atgEncodeLocator(window.__atgResolve(el), true, true);
  window.__atgObservationOf = (el) => window.__atgActionable(el) ? window.__atgEncodeLocator(el, false) : {};
  window.__atgClickLocator = node => window.__atgEncodeLocator(node, window.__atgInteractive(node, false), true);
  window.__atgPickedAction = (el, action) => {
    if (action === 'click') {
      const owner = window.__atgResolve(el);
      if (owner && window.__atgActionable(owner)) return window.__atgClickLocator(owner);
    }
    if (!window.__atgActionable(el)) return {};
    if (action === 'fill' || action === 'selectFile' || action === 'select') {
      const field = el.closest('label')?.control || el;
      return window.__atgEncodeLocator(field, false, true);
    }
    return window.__atgEncodeLocator(el, false, true);
  };
})()`;

/** Leave headroom for the existing 200ms poll, including background timer coalescing. */
export const RECORD_LEASE_MS = 3500;

// Only a normal stop may flush the last edit. On expiry, discard it without reading the field.
const stopRecorder = (discard: boolean) => `(() => {
  if (window.__atgCheckExit) {
    window.removeEventListener('beforeunload', window.__atgCheckExit);
    window.__atgInvalidateExit = undefined;
    window.__atgCheckExit = undefined;
  }
  window.__atgMoveRecording = undefined;
  if (window.__atgLeaveRecording) {
    window.removeEventListener('pagehide', window.__atgLeaveRecording);
    window.__atgLeaveRecording = undefined;
  }
  const owner = window.__atgRecordingOwner;
  ${discard ? '' : 'if (owner && !window.__atgRecorderActive?.()) return false;'}
  if (owner) {
    // A new frame may already be listening before Node has published its handle. Keep the
    // host's grant intact until its descendants have checked it and flushed their tails.
    for (let i = 0; i < window.frames.length; i++) {
      let child;
      try {
        child = window.frames[i];
        if (child.__atgRecordingOwner !== owner) continue;
      } catch (_) { continue; } // Cross-origin children cannot belong to this recorder.
      try { child.${discard ? '__atgDiscardRecording' : '__atgLeaveRecording'}?.(); }
      catch (_) { window.__atgRecordingIncomplete ||= true; }
    }
  }
  ${discard ? 'window.__recBuf = [];' : 'try { window.__atgFlushFill?.(); } catch (_) {}'}
  window.__recActive = false;
  window.__atgStoppedOwner = ${discard ? 'undefined' : 'owner'};
  window.__atgRecordingOwner = undefined;
  window.__atgRecordingHost = undefined;
  window.__atgRecordingUntil = undefined;
  window.__atgWatchRecorder?.(false);
  window.__atgIntent = null;
  window.__atgLabelClick = null;
  if (window.__atgIdleTimer) clearTimeout(window.__atgIdleTimer);
  window.__atgIdleTimer = null;
  window.__atgPendingFill = null;
  window.__atgTextFillSeen = null;
  window.__atgFillTokens = null;
  window.__atgActiveEdit = undefined;
  window.__atgPasswordFields = null;
  window.__atgRecordedFillClick = null;
  window.__atgFillPointerField = null;
  // A navigated document can be stopped before its fresh grant arrives.
  if (window.__atgRecordingIncomplete === 'missing-submitter') return 'missing-submitter';
  return !!window.${REC_INSTALL_FLAG} && !window.__atgRecordingIncomplete &&
    (!owner || window.__atgUnsent === window.__recBuf?.length);
})()`;
export const REC_ACTIVE_OFF = stopRecorder(false);

/** 在目标上下文内执行的注入脚本（字符串形式，供 CdpTarget.evaluate 使用）。 */
export const RECORD_INJECT = ATG_LOCATOR_HELPERS + `;(() => {
  ${SUBMISSION_OWNER_SOURCE}
  window.${REC_BUF} = window.${REC_BUF} || [];
  window.__atgUnsent ??= window.${REC_BUF}.length;
  if (window.__atgIdleTimer) { try { clearTimeout(window.__atgIdleTimer); } catch (_) {} window.__atgIdleTimer = null; }
  window.__atgDiscardRecording = () => ${stopRecorder(true)};
  // Standalone use does not have a controller. Managed documents already have an owner and deadline.
  if (!window.__atgRecordingOwner && window.__recActive === undefined) window.__atgRecordingUntil = Infinity;
  const active = window.__atgRecorderActive = () => {
    if (window.__recActive === false) return false;
    const owner = window.__atgRecordingOwner;
    const host = window.__atgRecordingHost || window;
    try {
      if (host.__atgRecordingOwner === owner && Date.now() < host.__atgRecordingUntil) return true;
    } catch (_) { /* A navigation can make the previous host inaccessible. */ }
    // Expiry discards undelivered edits. An empty buffer after that is not a successful stop.
    window.__atgRecordingIncomplete = true;
    window.__atgDiscardRecording();
    return false;
  };
  window.__atgCollectChildren = () => {
    const owner = window.__atgRecordingOwner;
    if (!owner || !active()) return;
    for (let i = 0; i < window.frames.length; i++) {
      let child;
      try {
        child = window.frames[i];
        if (child.__atgRecordingOwner !== owner) continue;
      } catch (_) { continue; } // Cross-origin children are not part of this recording.
      child.__atgMoveRecording?.();
    }
  };
  const locOf = (el) => window.__atgLocOf(el);
  // A roleless handler's caption is visible text. An ancestor's label would describe another object.
  const clickLocator = window.__atgClickLocator;
  const sameLocator = (a, b) => (a.name||null) === (b.name||null) && (a.testId||null) === (b.testId||null) && (a.css||null) === (b.css||null);
  const isFillable = (el) => window.__atgFillable(el);
  const fillableOf = (el) => {
    let node = el;
    while (node && node.nodeType === 1 && !isFillable(node)) node = node.parentElement;
    return (node && node.nodeType === 1) ? node : null;
  };
  const focusedFillable = () => {
    let node = document.activeElement;
    // An open shadow host is only the outer focus marker; ownership belongs to its inner field.
    while (node && node.shadowRoot && node.shadowRoot.activeElement) node = node.shadowRoot.activeElement;
    return fillableOf(node);
  };
  const isPlainTextControl = (el) => el && (el.tagName === 'TEXTAREA' ||
    (el.tagName === 'INPUT' && /^(text|search|tel|url|email)$/.test(el.type)));
  if (!window.__atgPasswordFields && window.__recActive !== false) window.__atgPasswordFields = new WeakSet();
  const isPassword = node => {
    if (node?.tagName !== 'INPUT') return false;
    // A "show password" button changes the same input to text while it still holds the secret.
    if (node.type === 'password') {
      window.__atgPasswordFields?.add(node);
      return true;
    }
    return window.__atgPasswordFields?.has(node) === true;
  };
  // Disable the value-reading focus listener left by older recorder versions in a live renderer.
  window.__atgFillSeen = null;
  window.__atgBaselineInitialText = () => {
    if (!active()) return;
    // Native text controls can commit pre-recording edits when a later click moves focus.
    const field = focusedFillable();
    if (!isPassword(field) && isPlainTextControl(field)) window.__atgTextFillSeen?.set(field, field.value);
  };
  const fillValue = (node) => {
    if (isPassword(node)) return undefined;
    // EditContext owns the text. Whitespace and an explicit clear must survive recording.
    const editText = node.editContext?.text;
    if (typeof editText === 'string') return editText;
    const tag = (node.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA') return node.value ?? '';
    return node.value ?? (typeof node.innerText === 'string' ? node.innerText : (node.textContent || ''));
  };
  // 「漏了要响」的底座：页面内统计。真正的危害不是有漏的，而是漏了没声——
  // 用户录完才发现步骤没新增，Agent 录制路径更是根本没人盯列表。
  // 只统计不提示（不在录制过程中打断用户），由宿主侧在录制结束时报覆盖率结论。
  const stats = () => {
    if (!window.__atgStats || typeof window.__atgStats !== 'object') {
      window.__atgStats = { intents: 0, emitted: 0, dropped: 0, recovered: 0, reasons: {} };
    }
    return window.__atgStats;
  };
  const drop = (reason) => {
    const s = stats();
    s.dropped += 1;
    s.reasons[reason] = (s.reasons[reason] || 0) + 1;
  };
  // EditContext 的 textupdate / textformatupdate 由 EditContext 对象派发、不冒泡到 document，
  // 绑在 document 上接不到；必须绑在实例上。焦点不变时 focusin 不会再触发，
  // 所以另外在轮询与 fill 事件里补绑（见 __atgPollFill / __atgOnEvent）。
  const boundEditors = window.__atgBoundEditors || (window.__atgBoundEditors = new WeakMap());
  const bindEditContext = (el) => {
    const ec = el?.editContext;
    if (!ec || typeof ec.addEventListener !== 'function' || boundEditors.get(el) === ec) return false;
    const onUpdate = () => {
      if (active() && el.isConnected && el.editContext === ec) window.__atgEmitFill(el);
    };
    ec.addEventListener('textupdate', onUpdate);
    ec.addEventListener('textformatupdate', onUpdate);
    boundEditors.set(el, ec);
    return true;
  };
  window.__atgBindEditContext = bindEditContext;
  if (!window.__atgTextFillSeen && window.__recActive !== false) window.__atgTextFillSeen = new WeakMap();
  if (!window.__atgFillTokens && window.__recActive !== false) window.__atgFillTokens = new WeakMap();
  // Page time origins differ. Compare absolute capture times instead of CDP reply times.
  const capturedAt = () => performance.timeOrigin + performance.now();
  const stamp = (event, time = capturedAt()) =>
    Object.defineProperty(event, '__atgCapturedAt', { value: time });
  const enqueue = event => {
    window.${REC_BUF}.push(event);
    window.__atgUnsent++;
    const host = window.__atgRecordingHost || window;
    // A toolbar action can keep an editor in another document focused. Only a new
    // action ends the shared edit. A delayed flush of an older fill must not end it.
    if (event.type !== 'fill') host.__atgActiveEdit = undefined;
    host.__atgInvalidateExit?.();
    stats().emitted += 1;
  };
  const flushFill = () => {
    if (!active()) return;
    if (window.__atgIdleTimer) { clearTimeout(window.__atgIdleTimer); window.__atgIdleTimer = null; }
    const fill = window.__atgPendingFill;
    if (!fill) return;
    window.__atgPendingFill = null;
    if (!fill.passwordEdit && typeof fill.val !== 'string') return;
    const event = fill.passwordEdit ? { type: 'fill', locator: fill.loc, passwordEdit: true }
      : { type: 'fill', locator: fill.loc, params: { value: fill.val } };
    stamp(event, fill.time);
    Object.defineProperty(event, '__atgFillToken', { value: fill.token });
    // Slow typing can flush multiple times while the field remains focused. Keep only
    // its current value, but preserve the previous edit across a switch to another window.
    const buf = window.${REC_BUF};
    const previous = buf[buf.length - 1];
    if (previous?.type === 'fill' && !previous.__atgClosed && previous.__atgFillToken === fill.token
        && previous.locator && sameLocator(previous.locator, fill.loc)) {
      buf[buf.length - 1] = event;
      return;
    }
    enqueue(event);
  };
  window.__atgFlushFill = flushFill;
  const queueFill = (node, fill) => {
    // Keep nodes local to their document. Only consecutive edits of the same node
    // across the whole host tree share a token, even within one polling interval.
    const host = window.__atgRecordingHost || window;
    const tokens = window.__atgFillTokens;
    let token = tokens.get(node);
    if (!token || token !== host.__atgActiveEdit) {
      token = crypto.getRandomValues(new Uint32Array(4)).join('-');
      tokens.set(node, token);
      host.__atgActiveEdit = token;
    }
    fill.token = token;
    fill.time = capturedAt();
    const pendingFill = window.__atgPendingFill;
    if (pendingFill && (pendingFill.token !== fill.token || !sameLocator(pendingFill.loc, fill.loc))) flushFill();
    if (!active()) return;
    window.__atgPendingFill = fill;
    host.__atgInvalidateExit?.();
    if (window.__atgIdleTimer) clearTimeout(window.__atgIdleTimer);
    window.__atgIdleTimer = setTimeout(flushFill, 400);
  };
  const emitFill = (el, observeOnly = false) => {
    if (!active()) return;
    const node = fillableOf(el);
    if (!node) return;
    const raw = fillValue(node);
    if (raw === undefined) return;
    const seen = window.__atgTextFillSeen;
    if (seen) {
      const prev = seen.get(node);
      seen.set(node, raw);
      if (observeOnly && (prev === undefined || raw === prev)) return;
      // An initial empty notification has no observable edit. Preserve clears from a known value.
      if (raw === '' && prev === undefined) return;
    }
    queueFill(node, { loc: locOf(node), val: raw });
  };
  window.__atgEmitFill = emitFill;
  const recordClickFillCause = (event) => {
    const field = focusedFillable() || window.__atgFillPointerField;
    window.__atgFillPointerField = null;
    window.__atgRecordedFillClick = window.__recActive && field ? { event, field } : null;
  };
  const baselineClickFill = (el) => {
    const cause = window.__atgRecordedFillClick;
    // NONE means the outer click has finished; later editor notifications remain independent edits.
    if (!window.__recActive || !cause || cause.event.eventPhase === 0) return false;
    const node = fillableOf(el);
    if (node !== cause.field) return false;
    if (!isPassword(node)) window.__atgTextFillSeen?.set(node, fillValue(node));
    return true;
  };
  const submitClicks = window.__atgSubmitClicks || (window.__atgSubmitClicks = new WeakMap());
  window.__atgOnEvent = (ev) => {
    if (!active()) return;
    try {
      if (window.${PICK_FLAG} && ev.type === 'click') return;
      let el = ev.target;
      if (typeof ev.composedPath === 'function') {
        const inner = ev.composedPath()[0];
        if (inner instanceof Element) el = inner;
      }
      if (!(el instanceof Element)) { drop('notElement'); return; }
      // Retain the action before a new overlay can redirect the corresponding click to an ancestor.
      if (ev.type === 'mousedown') {
        const node = window.__atgResolve(el);
        window.__atgIntent = node ? { t: Date.now(), node, loc: clickLocator(node) } : null;
        if (node) stats().intents += 1;
        return;
      }
      if (ev.type === 'click') {
        const cause = window.__atgLabelClick;
        // Chromium forwards the original pointer click to the label's control with the same timestamp.
        if (cause && ev.isTrusted && el === cause.control && ev.timeStamp === cause.event.timeStamp && !cause.event.defaultPrevented) {
          window.__atgLabelClick = null;
          return;
        }
      }
      if (ev.type === 'submit') {
        flushFill();
        // The native submit is a consequence of the recorded click, even if its buffer was drained.
        if (submitClicks.has(el)) return;
        const submitter = (ev.submitter instanceof Element) ? ev.submitter : null;
        if (!submitter) {
          // The form can disappear synchronously in its submit handler. Report the
          // omission to the current recording's host before the child is removed.
          const host = window.__atgRecordingHost || window;
          if (host.__atgRecordingOwner === window.__atgRecordingOwner) {
            host.__atgRecordingIncomplete = 'missing-submitter';
            host.__atgInvalidateExit?.('missing-submitter');
          }
          drop('noNode');
          return;
        }
        const node = window.__atgResolve(submitter) || submitter;
        if (!node) { drop('noNode'); return; }
        const loc = clickLocator(node);
        const role = (loc.role || '').toLowerCase();
        if (role === 'presentation' || role === 'none') { drop('presentation'); return; }
        enqueue(stamp({ type: 'click', locator: loc }));
        recordClickFillCause(ev);
        return;
      }
      if (el.tagName === 'SELECT' && (ev.type === 'input' || ev.type === 'change')) {
        if (ev.type === 'change') {
          flushFill();
          enqueue(stamp({ type: 'select', locator: locOf(el), params: { value: el.value } }));
        }
        return;
      }
      const isFill = ev.type === 'input' || ev.type === 'change' || ev.type === 'compositionend' || ev.type === 'beforeinput';
      if (isFill) {
        if (isPassword(el)) {
          // Native input confirms an edit. A change on blur can belong to a previous recording.
          if (ev.type === 'input' && ev.isTrusted) {
            window.__atgRecordedFillClick = null;
            queueFill(el, { loc: locOf(el), passwordEdit: true });
          }
          return;
        }
        bindEditContext(fillableOf(el));
        // A synchronous notification from this click's own field is its effect, not a second action.
        if (ev.isTrusted === false && (ev.type === 'input' || ev.type === 'change' || ev.type === 'beforeinput') && baselineClickFill(el)) return;
        window.__atgRecordedFillClick = null;
        // A native blur can commit a value already observed before recording or during input.
        const knownTextCommit = ev.type === 'change' && ev.isTrusted && isPlainTextControl(el) && window.__atgTextFillSeen?.has(el);
        emitFill(el, ev.type === 'beforeinput' || knownTextCommit);
        return;
      }
      flushFill();
      let node = window.__atgResolve(el);
      const intent = window.__atgIntent;
      window.__atgIntent = null;
      // A disjoint click cannot belong to this press, even if it arrives within the time window.
      const recovered = intent && Date.now() - intent.t < 1000 && intent.node?.isConnected &&
        node !== intent.node && (node || el).contains(intent.node);
      if (recovered) {
        node = intent.node;
        stats().recovered += 1;
      }
      if (!node) { drop('noNode'); return; }
      const loc = recovered ? intent.loc : clickLocator(node);
      const role = (loc.role || '').toLowerCase();
      if (role === 'presentation' || role === 'none') { drop('presentation'); return; }
      if (role === 'generic' && !loc.name && !loc.testId) { drop('generic'); return; }
      enqueue(stamp({ type: ev.type, locator: loc }));
      if (ev.type === 'click') {
        // A handler inside a label receives the original click. Replaying that
        // click also activates the associated control and its form, exactly once.
        const control = ev.isTrusted && forwardedLabelControl(el);
        if (control) window.__atgLabelClick = { event: ev, control };
        recordClickFillCause(ev);
        const submitter = submissionOwner(control || node);
        const form = submitter ? submitProperty(submitter, 'form') : node.form || node.closest?.('form');
        if (form) {
          const activation = {};
          submitClicks.set(form, activation);
          setTimeout(() => { if (submitClicks.get(form) === activation) submitClicks.delete(form); }, 0);
        }
      }
    } catch (_) {}
  };
  window.__atgPollFill = () => {
    try {
      if (!active() || !window.__recActive) return;
      const ae = focusedFillable();
      if (!ae) return;
      bindEditContext(ae);
      const raw = fillValue(ae);
      if (raw === undefined) return;
      const seen = window.__atgTextFillSeen;
      if (seen) {
        const prev = seen.get(ae);
        if (prev === undefined) { seen.set(ae, raw); return; }
        if (raw === prev) return;
        seen.set(ae, raw);
      }
      emitFill(ae);
    } catch (_) {}
  };
  // Snapshot the editing field before a pointer moves focus to the clicked control.
  // These delegates can be updated even in a renderer with an older recorder installed.
  window.__atgTrackFillIntent = (ev) => {
    if (!active()) return;
    window.__atgLabelClick = null;
    window.__atgRecordedFillClick = null;
    window.__atgIntent = null;
    window.__atgFillPointerField = (ev.type === 'pointerdown' || ev.type === 'mousedown')
      ? focusedFillable() : null;
  };
  window.__atgBaselineFocusedFill = (ev) => {
    try {
      if (!active()) return;
      const el = typeof ev.composedPath === 'function' ? (ev.composedPath()[0] || ev.target) : ev.target;
      if (!(el instanceof Element) || baselineClickFill(el) || !isFillable(el) || isPassword(el)) return;
      const seen = window.__atgTextFillSeen;
      if (seen && !seen.has(el)) seen.set(el, fillValue(el));
    } catch (_) {}
  };
  if (window.__atgBindRecorderDocument) {
    window.__atgBindRecorderDocument();
    window.${REC_INSTALL_FLAG} = true;
    return;
  }
  const onIntent = (ev) => window.__atgTrackFillIntent(ev);
  const onBaselineFocus = (ev) => window.__atgBaselineFocusedFill(ev);
  const bindFillIntent = () => {
    ['keydown', 'pointerdown', 'mousedown', 'pointercancel', 'compositionstart'].forEach(type => {
      document.addEventListener(type, onIntent, true);
    });
    window.__atgFillIntentBound = true;
  };
  const bindFillFocus = () => {
    document.addEventListener('focusin', onBaselineFocus, true);
    window.__atgFillFocusBound = true;
  };
  // Older recorders own anonymous action listeners, but may predate click/focus attribution.
  if (window.${REC_INSTALL_FLAG}) {
    if (!window.__atgFillIntentBound) bindFillIntent();
    if (!window.__atgFillFocusBound) bindFillFocus();
    return;
  }
  window.${REC_INSTALL_FLAG} = true;
  const TYPES = ['mousedown','click','input','change','submit','compositionend','beforeinput'];
  const bound = typeof WeakSet === 'function' ? new WeakSet() : null;
  // A composed event reaches document and its ShadowRoot. Deduplicate event identity, never content.
  const handledEvents = new WeakSet();
  const onEv = (ev) => {
    if (!active()) return;
    if (handledEvents.has(ev)) return;
    handledEvents.add(ev);
    try { window.__atgOnEvent(ev); } catch (_) {}
  };
  const bindRoot = (root, rescan) => {
    if (bound?.has(root)) {
      // An existing open root can contain new nested hosts after a pause.
      if (!rescan) return;
    } else {
      bound?.add(root);
      TYPES.forEach((t) => root.addEventListener(t, onEv, true));
    }
    try {
      root.querySelectorAll('*').forEach((n) => {
        if (n.shadowRoot) bindRoot(n.shadowRoot, rescan);
      });
    } catch (_) {}
  };
  const onKeyDown = (ev) => {
    try {
      if (!active()) return;
      if (window.${PICK_FLAG}) return;
      const key = ev.key || '';
      if (key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta') return;
      let el = ev.target;
      if (typeof ev.composedPath === 'function') {
        const inner = ev.composedPath()[0];
        if (inner instanceof Element) el = inner;
      }
      if (!(el instanceof Element)) return;
      if (!isFillable(el) && !fillableOf(el)) return;
      window.__atgEmitFill(el, true);
    } catch (_) {}
  };
  const onFocusOut = () => {
    try {
      window.__atgFlushFill();
      const last = window.${REC_BUF}.at(-1);
      if (last?.type === 'fill') Object.defineProperty(last, '__atgClosed', { value: true });
    } catch (_) {}
  };
  const onFocusIn = (ev) => {
    try {
      if (!active()) return;
      const el = typeof ev.composedPath === 'function' ? (ev.composedPath()[0] || ev.target) : ev.target;
      if (!(el instanceof Element)) return;
      window.__atgBindEditContext(el);
    } catch (_) {}
  };
  // document.open() clears listeners but retains the Window and Document. Reuse the same
  // callbacks so ordinary root replacements, which retain listeners, cannot double-record.
  let documentRoot;
  const bindDocument = () => {
    if (documentRoot === document.documentElement) return;
    documentRoot = document.documentElement;
    if (window.__atgLeaveRecording) window.addEventListener('pagehide', window.__atgLeaveRecording, { once: true });
    if (window.__atgCheckExit) window.addEventListener('beforeunload', window.__atgCheckExit);
    bindFillIntent();
    bindFillFocus();
    TYPES.forEach(type => document.addEventListener(type, onEv, true));
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('focusin', onFocusIn, true);
  };
  window.__atgBindRecorderDocument = bindDocument;
  const refreshRoots = (rescan) => {
    // A queued mutation can outlive a renderer that is being closed.
    if (typeof document === 'undefined' || !active()) return;
    bindDocument();
    // An iframe has its own Element constructor, focus and event buffer. Its recorder runs there.
    document.querySelectorAll('*').forEach((n) => {
      if (n.shadowRoot) bindRoot(n.shadowRoot, rescan);
    });
  };
  // Keep delegated listeners across recordings, but observe the surviving Document only while capturing.
  const observer = new MutationObserver(() => refreshRoots(false));
  let pollTimer;
  window.__atgWatchRecorder = (enable) => {
    if (!enable) {
      observer.disconnect();
      clearInterval(pollTimer);
      pollTimer = undefined;
      return;
    }
    if (pollTimer !== undefined || !active()) return;
    refreshRoots(true);
    observer.observe(document, { childList: true, subtree: true });
    pollTimer = setInterval(() => {
      try { if (typeof window.__atgPollFill === 'function') window.__atgPollFill(); } catch (_) {}
    }, 200);
  };
  if (window.__recActive !== false) window.__atgWatchRecorder(true);
})()`;

/** Internal capture times preserve the order across documents. Public interactions omit them. */
const recordDrain = (timed: boolean, cutoff?: number) => `(() => {
  window.__atgCollectChildren?.();
  try { window.__atgFlushFill?.(); } catch (_) {}
  // A new document can replace the stopped one between deactivation and this read.
  // Only the recorder initializes this buffer. Its absence is not an empty receipt.
  const events = window.${REC_BUF};
  if (!Array.isArray(events)) return null;
  // The undelivered count is independent of optional diagnostic statistics. An
  // emptied or replaced buffer must not acknowledge actions that were never read.
  if ((window.__atgRecordingOwner || window.__atgStoppedOwner) && window.__atgUnsent !== events.length) return null;
  window.${REC_BUF} = [];
  return events.flatMap(event => {
    if (!event || typeof event !== 'object') return [null];
    ${cutoff === undefined ? '' : `if (event.__atgCapturedAt >= ${cutoff}) {
      window.${REC_BUF}.push(event);
      return [];
    }`}
    window.__atgUnsent--;
    // Lost attribution must never turn a child action into a host action.
    if (window.__atgForwardedFrames?.get(event) !== event.__atgFrameToken) return [null];
    const result = entry => ${timed ? '[{ ...entry, capturedAt: event.__atgCapturedAt, __atgFillToken: event.__atgFillToken }]' : '[entry]'};
    if (event.type === 'fill') {
      // Only an observed password edit may become a valueless public event.
      if (event.passwordEdit === true) return result({ type: 'fill', locator: event.locator, params: {},
        ...(Object.hasOwn(event, '__atgFrameToken') ? { __atgFrameToken: event.__atgFrameToken } : {}) });
      // Preserve an invalid-entry signal without returning the damaged field contents.
      if (typeof event.params?.value !== 'string') return [null];
    }
    // Decorative clicks are rejected before enqueue. Dropping one here would
    // acknowledge a damaged queued entry without reporting the missing step.
    return result(event);
  });
})()`;
export const RECORD_DRAIN = recordDrain(false);
/** All active windows use the same high-water mark. The final drain has no cutoff. */
export const timedRecordDrain = (cutoff?: number) => recordDrain(true, cutoff);

/**
 * 取回注入层统计（对账用）。统计**不进 Script JSON** —— Script JSON 是平台唯一不变式，
 * 覆盖率只作为录制结束时的结论文本。未注入过脚本时返回 null，宿主据此区分
 * 「注入了但一条都没捕到」与「根本没注入」（后者是成片丢失，必须在结论里点名）。
 */
export const REC_STATS_DRAIN = `(() => { try { if (typeof window.__atgFlushFill === 'function') window.__atgFlushFill(); } catch (_) {} const s = window.__atgStats; if (!s || typeof s !== 'object') return null; const reasons = {}; const r = s.reasons || {}; for (const k in r) { if (Object.prototype.hasOwnProperty.call(r, k)) reasons[k] = Number(r[k]) || 0; } return { intents: Number(s.intents) || 0, emitted: Number(s.emitted) || 0, dropped: Number(s.dropped) || 0, recovered: Number(s.recovered) || 0, reasons }; })()`;

// ───────────────────────── 嵌入式点选录制（spec §2.3）─────────────────────────
// 点选子模式：waitUntil/assert/选择组条件共用。注入一次性 click 监听，命中后把完整
// locator（含祖先链 css，与 §2.2.1 同源）写入 window.__pickResult，由 adapter 轮询取回。
// 一次性：命中即解绑；cancelPick 设标志位让监听器忽略后续点击。
export function pickInjection(guard?: string, action?: PickAction): string {
  const check = guard ? `
    let accepted = false;
    try { accepted = (${guard}); } catch { /* Missing or ambiguous frame. */ }
    if (!accepted) {
      window.${PICK_RESULT} = 'wrong-frame';
      return;
    }` : '';
  return ATG_LOCATOR_HELPERS + `;(() => {
  if (window.${PICK_FLAG}) return;
  window.${PICK_RESULT} = null;
  window.${PICK_FLAG} = true;
  // Reaching a target with the pointer is part of picking, not a scripted hover.
  const events = [
    'pointerover', 'pointerenter', 'pointermove', 'mouseover', 'mouseenter', 'mousemove',
    'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click',
  ];
  const cancel = () => {
    window.${PICK_FLAG} = false;
    window.${PICK_RESULT} = null;
    events.forEach(type => document.removeEventListener(type, handler, true));
    window.__atgPickCancel = undefined;
  };
  const handler = (ev) => {
    if (!window.${PICK_FLAG}) return;
    // Background windows can throttle timers. Never suppress an ordinary click on an expired lease.
    if (Date.now() >= window.__atgPickLease?.until) { cancel(); return; }
    // 配置条件的手势不得激活目标业务；完整 click 后才发布命中并释放本轮监听。
    ev.preventDefault();
    ev.stopImmediatePropagation();
    // Chromium may deliver pointerover/enter again after click. Keep suppressing
    // this gesture until the driver consumes its first result or cancels.
    if (ev.type !== 'click' || window.${PICK_RESULT}) return;
    ${check}
    let el = typeof ev.composedPath === 'function' ? ev.composedPath()[0] : ev.target;
    if (el && el.nodeType === 3) el = el.parentElement;
    if (!(el instanceof Element)) return;
    const locator = ${action ? `window.__atgPickedAction(el, ${JSON.stringify(action)})` : 'window.__atgObservationOf(el)'};
    if (!locator || !Object.values(locator).some(value => value !== undefined && value !== null && value !== '')) return;
    window.${PICK_RESULT} = locator;
  };
  window.__atgPickCancel = cancel;
  events.forEach(type => document.addEventListener(type, handler, true));
})()`;
}

export const PICK_INJECT = pickInjection();

export const PICK_DRAIN = `(() => {
  const picked = window.${PICK_RESULT} || null;
  if (picked) window.__atgPickCancel?.();
  return picked;
})()`;

export const PICK_STOP = `(() => { if (typeof window.__atgPickCancel === 'function') window.__atgPickCancel(); window.${PICK_FLAG} = false; window.${PICK_RESULT} = null; })()`;

/** 开始录制后才轮询当前可填节点；未录制时打字不得灌进 __recBuf。每次开录重置 fill 基线，避免把已有文档当一次填充。 */
export const REC_ACTIVE_ON = `(() => {
  window.__atgRecordingIncomplete = false;
  window.__atgForwardedFrames = new WeakMap();
  window.__atgUnsent = 0;
  window.__recActive = true;
  // Standalone injection has no controller. Adapter-managed captures always carry an owner.
  if (!window.__atgRecordingOwner) window.__atgRecordingUntil = Infinity;
  if (window.__atgRecorderActive && !window.__atgRecorderActive()) return false;
  window.__atgStats = { intents: 0, emitted: 0, dropped: 0, recovered: 0, reasons: {} };
  window.__atgIntent = null;
  window.__atgLabelClick = null;
  window.__atgRecordedFillClick = null;
  window.__atgFillPointerField = null;
  window.__atgTextFillSeen = new WeakMap();
  window.__atgFillTokens = new WeakMap();
  window.__atgActiveEdit = undefined;
  window.__atgPasswordFields = new WeakSet();
  window.__atgWatchRecorder?.(true);
  window.__atgBaselineInitialText?.();
  return true;
})()`;

/** 高亮绘制结果：画没画上、为什么没画上，宿主侧必须拿得到（原来只回一个裸 false）。 */
export type HighlightPaintResult = {
  ok: boolean;
  /** 命中路径：role+name / role / name / text / css / testId / xpath。 */
  via?: string;
  /** 失败原因：no-locator / no-match / ambiguous / detached。宿主侧另有 layer-mismatch / evaluate-failed。 */
  reason?: string;
  /** 命中多个候选，已按「面积最小、层级最深」择优。 */
  multiple?: boolean;
  detail?: string;
};

/** 候选选择器：宿主侧算好、注入页内直接按序尝试，避免两处各自演化出一套查找逻辑。 */
export type LocatorSelector = { selector: string; useXpath: boolean; via: string };

function cssEscapeSelector(s: string): string {
  return s.replace(/["\\]/g, '\\$&');
}

/**
 * Locator → 候选选择器。顺序即高亮查找优先级：语义（role+name / role）→ css → testId → xpath。
 *
 * 纯 name / text 没有可靠的选择器形式（包含匹配会命中祖先），交给注入脚本里的排序兜底。
 *
 * 执行路径仍以 targets.ts 的 locatorToSelector 为唯一权威——不动它，避免扰动执行行为；
 * 本列表覆盖它能发出的全部形式，从而保证「执行选得中 ⇒ 高亮画得出」。
 * 这正是用户反馈的「执行没问题但就是没高亮」的成因：旧 findEl 不认 role、不支持 xpath。
 */
export function locatorSelectors(loc: Locator | null | undefined): LocatorSelector[] {
  const l = loc ?? {};
  const out: LocatorSelector[] = [];
  const exact = l.textExact ?? false;
  const nameSel = (n: string) =>
    (exact ? `[aria-label="${cssEscapeSelector(n)}"]` : `[aria-label*="${cssEscapeSelector(n)}"]`);
  const role = l.role && !isNonActionableRole(l.role) ? l.role : undefined;
  if (role && l.name) {
    out.push({ selector: `[role="${cssEscapeSelector(role)}"]${nameSel(l.name)}`, useXpath: false, via: 'role+name' });
  }
  if (l.css) out.push({ selector: l.css, useXpath: false, via: 'css' });
  if (l.testId) out.push({ selector: `[data-testid="${cssEscapeSelector(l.testId)}"]`, useXpath: false, via: 'testId' });
  if (l.xpath) out.push({ selector: l.xpath, useXpath: true, via: 'xpath' });
  // 光有 role 最不具体（同一屏往往有同 role 的多个元素），放最后，且命中多个时会择优。
  if (role) out.push({ selector: `[role="${cssEscapeSelector(role)}"]`, useXpath: false, via: 'role' });
  return out;
}

/**
 * CDP / WS 边界兜底：evaluate 回来的可能是 null、旧会话的裸 false、或字段不全的对象。
 * 统一成 HighlightPaintResult，让宿主侧不必区分「没画上」和「回不来」。
 */
export function normalizeHighlightResult(raw: unknown): HighlightPaintResult {
  if (raw && typeof raw === 'object') {
    const r = raw as Partial<HighlightPaintResult>;
    if (r.ok === true) {
      const out: HighlightPaintResult = { ok: true };
      if (r.via) out.via = r.via;
      if (r.multiple) out.multiple = true;
      return out;
    }
    if (typeof r.reason === 'string') {
      const out: HighlightPaintResult = { ok: false, reason: r.reason };
      if (r.detail) out.detail = r.detail;
      return out;
    }
  }
  // 旧注入会话只回一个裸 false：没画上，且原因不明 —— 也要报，不能当成成功。
  return {
    ok: false,
    reason: 'unknown',
    detail: raw === false ? '注入脚本返回 false（未升级的旧会话，查不到失败原因）' : undefined,
  };
}

/** 拍摄前在靶机 DOM 上画定位框，随后截图，高亮成为 PNG 像素。舞台缩放不再需要坐标映射。 */
export const HIGHLIGHT_CLEAR = `(() => {
  // Keep a direct frame reference: an open shadow tree may contain the modal itself.
  const state = window.__atgHighlightHit;
  state?.outline?.cancel();
  const n = state?.frame;
  if (n && n.getAttribute('data-atg-highlight') === 'true') n.remove();
  // Clear only the marker we placed, including a hit inside nested ShadowRoots.
  const hit = state?.marked;
  if (hit?.getAttribute('data-atg-hl-hit') === '1') hit.removeAttribute('data-atg-hl-hit');
  window.__atgHighlightHit = null;
  return true;
})()`;

const FRAME_COVERS = `(frame, rect) => {
  if (!frame?.isConnected) return false;
  const box = frame.getBoundingClientRect();
  const style = getComputedStyle(frame);
  return style.visibility === 'visible' && Number(style.opacity) > 0 && box.width > 0 && box.height > 0
    && ['left', 'top', 'right', 'bottom'].every(edge => Math.abs(box[edge] - rect[edge]) <= 1);
}`;

/** Recheck after capture, before clearing. A layout shift can move a still-valid control out of the frame. */
export const HIGHLIGHT_ALIGNED = `(() => {
  const state = window.__atgHighlightHit;
  if (!(${REGION_EXPOSED_SOURCE})(state?.region)) return false;
  const rect = state.region.getBoundingClientRect();
  if (state.outline) {
    const style = getComputedStyle(state.region);
    return state.outline.playState === 'running' && style.outlineStyle === 'solid'
      && style.outlineColor === 'rgb(59, 130, 246)' && parseFloat(style.outlineWidth) >= 1
      && ['left', 'top', 'right', 'bottom'].every(key => Math.abs(rect[key] - state.rect[key]) <= 1);
  }
  return (${FRAME_COVERS})(state.frame, rect);
})()`;

// Inserting/removing a DOM overlay can make Chromium re-send pointerenter to
// the stationary pointer after a pick. A bounded, static outline neither inserts
// a node nor overwrites the control's own style. Its owner cancels it after capture.
const DRAFT_OUTLINE = `
    const region = visual.region || el;
    if (typeof region.animate === 'function' && document.documentElement.matches(':hover')) {
      const style = { outline: '2px solid #3b82f6', outlineOffset: '-2px' };
      const outline = region.animate([style, style], { duration: 10000 });
      window.__atgHighlightHit = { outline, region, rect: r };
      return true;
    }
`;

function paintRegionSource(confirmFrame = false, draft = false): string {
  return `
    if (!visual.visible) return false;
    const r = visual.rect;
    if (![r.left, r.top, r.width, r.height].every(Number.isFinite)) return false;
    if (r.right <= 0 || r.bottom <= 0 || r.left >= window.innerWidth || r.top >= window.innerHeight) return false;
    if (!(${REGION_EXPOSED_SOURCE})(visual.region || el)) return false;
    ${draft ? DRAFT_OUTLINE : ''}
    const d = document.createElement('div');
    // The name is optional. Alignment and removal both use the owned node reference.
    if (!document.getElementById('__atgHl')) d.id = '__atgHl';
    d.setAttribute('data-atg-highlight', 'true');
    d.style.position = 'fixed';
    d.style.left = r.left + 'px';
    d.style.top = r.top + 'px';
    d.style.width = r.width + 'px';
    d.style.height = r.height + 'px';
    d.style.boxSizing = 'border-box';
    d.style.border = '2px solid #3b82f6';
    d.style.background = 'rgba(59,130,246,0.2)';
    // Keep the outline local to the target even in tightly packed toolbars.
    d.style.boxShadow = '0 0 0 2px rgba(59,130,246,0.55)';
    d.style.borderRadius = '4px';
    d.style.pointerEvents = 'none';
    d.style.zIndex = '2147483646';
    ${confirmFrame ? `
      // A root overlay is behind a modal's top layer. Keep this frame inside that visible dialog.
      ${MODAL_ANCESTORS}
      const modal = owner(el);
      (modal || document.documentElement).appendChild(d);
      if (!(${FRAME_COVERS})(d, r)) {
        d.remove(); return false;
      }
    ` : 'document.documentElement.appendChild(d);'}
    window.__atgHighlightHit = { frame: d, region: visual.region || el };
    return true;
  `;
}

/** Evaluate on the exact Playwright recipient chosen by click dispatch, without resolving a second locator. */
export const CLICK_HIGHLIGHT_PAINT = `(el) => {
  ${HIGHLIGHT_CLEAR};
  try {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    const visual = { visible: true, rect: el.getBoundingClientRect() };
    ${paintRegionSource(true)}
  } catch (_) { return false; }
}`;

/** Share the action resolver, including exact CSS captions, native input actions and open roots. */
/** Only the live adapter calls pin/check. Their receiver is a document handle, never the page's window. */
export function highlightPaintSource(loc: Locator | undefined | null,
  mode: 'ordinary' | 'strict' | 'pin' | 'check' = 'ordinary', editing = false): string {
  const locator = loc ?? {};
  const strict = requiresStructuralIdentity(locator);
  const selectors = locatorSelectors(locator);
  const via = locator.xpath ? 'xpath' : locator.css ? 'css' : locator.testId ? 'testId' :
    selectors[0]?.via ?? (locator.name ? 'name' : 'text');
  const paint = elementOperationSource(locator, `
    if (!el || el.nodeType !== 1) return { ok: false, reason: 'no-match' };
    let multiple = false;
    if (!loc.css && !loc.xpath) {
      // Exact captions beat substrings. An ancestor containing the same caption can only
      // yield to its own descendant. Never mark the first of two independent controls.
      // Hidden copies kept in the DOM cannot own the frame. Editor hosts can borrow their visual owner.
      const visibleForFrame = visibilityForPass();
      const matches = roots.flatMap(root => [...root.querySelectorAll('*')].filter(node =>
        matchesIdentity(node) && (visibleForFrame(node) || editContextVisualOwnerOf(node))));
      if (!matches.length) return { ok: false, reason: 'not-visible' };
      const exact = matches.filter(node =>
        (!loc.name || (useFormName ? node.getAttribute('name') : nameOf(node)) === loc.name) &&
        (!loc.text || textOf(node).trim() === loc.text));
      const candidates = exact.length ? exact : matches;
      el = candidates[0];
      multiple = candidates.length > 1;
      if (multiple) {
        let area = Infinity;
        for (const node of candidates) {
          const box = node.getBoundingClientRect();
          // An ancestor without layout may inherit all child text but cannot own a visible frame.
          if (!(box.width > 0 && box.height > 0)) continue;
          const size = box.width * box.height;
          if (size < area || (size === area && el.contains(node))) {
            area = size;
            el = node;
          }
        }
        if (!candidates.every(node => node.contains(el) || el.contains(node))) {
          return { ok: false, reason: 'ambiguous' };
        }
      }
    }
    if (!el?.isConnected) return { ok: false, reason: 'detached' };
    ${editing ? `
      const field = ${EDITING_HOST_SOURCE}(el, 0);
      if (!field || !field.host.isConnected) return { ok: false, reason: 'no-match' };
      el = field.host;
    ` : ''}
    ${mode === 'check' ? `return el === evidence.subject${editing
      ? ' && field.context === evidence.context && field.owner === evidence.owner' : ''};` : ''}
    const visual = visualStateOf(el);
    const painted = (() => { ${paintRegionSource(mode !== 'ordinary', mode === 'strict')} })();
    if (!painted) return { ok: false, reason: 'not-visible' };
    ${mode === 'pin' ? `evidence.subject = el;${editing
      ? ' evidence.context = field.context; evidence.owner = field.owner;' : ''}` : ''}
    if (!window.__atgHighlightHit.outline && !el.hasAttribute('data-atg-hl-hit')) {
      el.setAttribute('data-atg-hl-hit', '1');
      window.__atgHighlightHit.marked = el;
    }
    return { ok: true, via: ${JSON.stringify(via)}, ...(multiple ? { multiple: true } : {}) };
  `, {
    requireUnique: !!(locator.css || locator.xpath),
    scopedExactText: true,
    strictIdentity: strict,
    intersectXPath: strict && !!locator.xpath,
  });
  if (mode === 'check') return `evidence => evidence.subject?.isConnected === true && (${paint}) === true`;
  return `${mode === 'pin' ? 'evidence => ' : ''}(() => {
    ${HIGHLIGHT_CLEAR};
    try {
      return window.__atgHighlight = (${paint});
    } catch (error) {
      const message = String(error);
      const reason = message.includes('LOCATOR_EMPTY') ? 'no-locator' :
        message.includes('LOCATOR_AMBIGUOUS') ? 'ambiguous' : 'evaluate-failed';
      return window.__atgHighlight = { ok: false, reason };
    }
  })()`;
}
