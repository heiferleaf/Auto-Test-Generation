import { MODAL_SCOPE_SOURCE } from './modal-scope';
import { REGION_EXPOSED_SOURCE } from './region-hit';
import { REQUIRE_VISIBLE_FRAME_HOSTS } from './frame-hit-point';
import { OPEN_ROOT_READER } from './dom-access';
import { INPUT_ACTION_TYPE, BUTTON_ACTION_TYPE } from './recorded-path';
import { CHECK_MENU_OWNER } from './menu-owner';
import { hasLongExactCaption, LONG_CAPTION_SUBJECT_SOURCE } from './long-caption';
import type { Locator } from '../types/step';
import { EDIT_CONTEXT_VISUAL_OWNER_SOURCE } from './edit-context-visual-owner';
import { TEXT_LIMIT } from './text-observation';
import { NATIVE_OBSERVATION_TEXT, RENDERED_TEXT_SOURCE } from './rendered-text';
import { CLICK_HANDLER_SOURCE, SUBMISSION_OWNER_SOURCE, CLICK_SUBJECT_SOURCE, DECLARED_CONTROL_SOURCE, DISCLOSURE_SUMMARY_SOURCE } from './click-handler';

/** Follow only the recorder's tag-and-index child paths when native CSS stops at a shadow host. */
export const RECORDED_SHADOW_PATH_SOURCE = `
  const recordedShadowPath = css => {
    const getRoot = ${OPEN_ROOT_READER};
    const parts = css.split(' > ');
    if (parts[0] !== 'html' || !parts.every(part => /^[a-z][a-z0-9_-]*(?::nth-of-type[(][0-9]+[)])?$/.test(part))) return [];
    let parents = [document.documentElement];
    for (const part of parts.slice(1)) {
      const next = [];
      for (const parent of parents) for (const scope of [parent, getRoot(parent)]) {
        if (!scope) continue;
        for (const child of scope.children) if (Element.prototype.matches.call(child, part)) next.push(child);
      }
      if (!next.length) return [];
      parents = next;
    }
    return parents;
  };
`;

// Discover open roots and collect optional observations in the same DOM walk.
function collectRootsSource(collectElement = '', scoped = false): string {
  return `
  const roots = [${scoped ? 'boundary' : 'document'}];
  const openRootOf = ${OPEN_ROOT_READER};
  const visitElement = (el, root) => {
    const shadow = openRootOf(el);
    if (shadow) roots.push(shadow);
    ${collectElement}
  };
  ${scoped ? 'visitElement(boundary, boundary);' : ''}
  for (const root of roots) {
    const items = root instanceof Element ? Element.prototype.querySelectorAll.call(root, '*') : root.querySelectorAll('*');
    for (const el of items) visitElement(el, root);
  }
  `;
}

// Only top-level descendant combinators may cross a host. Each remaining fragment is native CSS,
// including explicit combinators and the complete arguments of attribute and pseudo-class selectors.
const SHADOW_DESCENDANTS_SOURCE = String.raw`
  const descendantBranches = css => {
    const branches = [[]];
    let start = 0, depth = 0, gap = false, afterCombinator = true;
    // An escaped character (including a hex escape's optional space), comment or string is one token.
    const tokens = /\\(?:[\da-f]{1,6}(?:\r\n|[ \t\n\r\f])?|[\s\S])|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[\s\S]/gi;
    for (const { 0: token, index } of css.matchAll(tokens)) {
      if (token.startsWith('/*')) continue;
      if (depth === 0) {
        if (/^[ \t\n\r\f]$/.test(token)) { gap = !afterCombinator; continue; }
        afterCombinator = token === ',' || token === '>' || token === '+' || token === '~';
        if (token === ',' || (gap && !afterCombinator)) {
          branches.at(-1).push(css.slice(start, index));
          start = index;
          if (token === ',') { branches.push([]); start++; }
        }
        gap = false;
      }
      if (token === '[' || token === '(') depth++;
      if (token === ']' || token === ')') depth--;
    }
    branches.at(-1).push(css.slice(start));
    return branches.filter(branch => branch.length > 1);
  };
  const addShadowDescendants = (matches, branch) => {
    const getRoot = ${OPEN_ROOT_READER};
    // Roots are discovered parent first. A prefix ending at a host or one of its ancestors
    // scopes the entire open root, so only the longest such prefix needs to be carried in.
    const inherited = new Map();
    for (const root of roots) {
      const start = inherited.get(root) || 0;
      // Keep same-root relationships intact. In ".a .b > button", .b cannot also be its own .a.
      if (start) {
        const suffix = branch.slice(start).join('');
        for (const node of root.querySelectorAll(suffix)) matches.add(node);
      }
      const lengths = new Map();
      let prefix = '';
      for (let end = start; end < branch.length - 1; end++) {
        prefix += branch[end];
        const hits = root.querySelectorAll(prefix);
        if (!hits.length) break;
        for (const node of hits) lengths.set(node, end + 1);
      }
      if (!start && !lengths.size) continue;
      // Document order visits parents first. Share their scope instead of climbing from each candidate.
      for (const node of root.querySelectorAll('*')) {
        const length = Math.max(lengths.get(node) || start, lengths.get(node.parentElement) || start);
        lengths.set(node, length);
        const shadow = getRoot(node);
        if (shadow) inherited.set(shadow, length);
      }
    }
  };
`;

/** Search the same open roots and recorder paths for observation and native webview pointer dispatch. */
export function cssCandidatesSource(collectRoots: boolean): string {
  return `css => {
    ${collectRoots ? collectRootsSource() : ''}
    const direct = roots.flatMap(root => [...root.querySelectorAll(css)]);
    if (roots.length === 1) return direct;
    ${SHADOW_DESCENDANTS_SOURCE}
    const branches = descendantBranches(css);
    if (branches.length) {
      const matches = new Set(direct);
      for (const branch of branches) addShadowDescendants(matches, branch);
      return [...matches];
    }
    if (direct.length) return direct;
    ${RECORDED_SHADOW_PATH_SOURCE}
    return recordedShadowPath(css);
  }`;
}

// Recording and observation run in separate renderer calls and must agree on a button's own name.
const nameHelpers = (scoped = false) => String.raw`
  const contentRoot = ${OPEN_ROOT_READER};
  // A named field can shadow form.getAttribute. Custom elements may also
  // implement accessors that a read-only scan must not invoke.
  const attrOf = (node, key) => Element.prototype.getAttribute.call(node, key);
  const indexLabels = roots => {
    // Resolve each native label once instead of searching all labels for every control.
    const labelsByControl = new Map();
    const labelsIn = root => {
      if (!(root instanceof Element)) return root.querySelectorAll('label');
      const nested = Element.prototype.querySelectorAll.call(root, 'label');
      return root.localName === 'label' ? [root, ...nested] : nested;
    };
    for (const root of roots) for (const label of labelsIn(root)) {
      const control = label.control;
      if (!control) continue;
      if (!labelsByControl.has(control)) labelsByControl.set(control, []);
      labelsByControl.get(control).push(label);
    }
    return labelsByControl;
  };
  const hasInputButtonCaption = el => el.localName === 'input' && /^(button|submit|reset)$/.test(el.type);
  const roleOf = (el) => {
    const explicit = attrOf(el, 'role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a' && attrOf(el, 'href') !== null) return 'link';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return attrOf(el, 'multiple') !== null ? 'listbox' : 'combobox';
    if (tag === 'option') return 'option';
    if (tag === 'input') {
      const type = (el.type || 'text').toLowerCase();
      // The file chooser is a button in the Playwright role locator used by replay.
      if (['button', 'submit', 'reset', 'image', 'file'].includes(type)) return 'button';
      if (type === 'checkbox' || type === 'radio') return type;
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      if (type !== 'hidden') return 'textbox';
    }
    return undefined;
  };
  // Chromium includes even hidden options in a wrapping label's innerText.
  // Select identity must remain stable when its list or current choice changes.
  const labelText = (el, label) => {
    if (el.localName !== 'select') return textOf(label);
    if (label.closest('select, option, optgroup')) return '';
    return label.querySelector('select') ? contentName(label, { omitSelects: true }) : textOf(label);
  };
  const referencedName = el => {
    const labelled = attrOf(el, 'aria-labelledby');
    if (!labelled) return '';
    const scope = el.getRootNode();
    return labelled.split(/\s+/).map(id => {
      const label = scope.getElementById(id);
      ${scoped ? 'if (label && !withinBoundary(label)) return "";' : ''}
      return label ? labelText(el, label) : '';
    }).join(' ').trim();
  };
  // A button's contents contribute text alternatives: a decorative icon can have visible text,
  // and an image can contribute its name without painting any text. Keep visible text independent.
  const contentName = (control, { omitSelects, skip, painted } = {}) => {
    const parts = [];
    const collect = node => {
      ${scoped ? 'if (!withinBoundary(node)) return;' : ''}
      if (node.nodeType === Node.TEXT_NODE) { parts.push(node.data); return; }
      if (node.nodeType !== Node.ELEMENT_NODE || skip?.(node)) return;
      if (Element.prototype.matches.call(node, painted ? 'script,style' : '[aria-hidden="true"],[inert],script,style')) return;
      if (omitSelects && node.localName === 'select') return;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return;
      if (painted && style.opacity === '0') return;
      const spaced = style.display !== 'inline' || node.localName === 'br';
      if (spaced) parts.push(' ');
      const authored = !painted && (referencedName(node) || attrOf(node, 'aria-label')?.trim());
      if (authored) parts.push(authored);
      else if (!painted && node.localName === 'img') parts.push(attrOf(node, 'alt') ?? attrOf(node, 'title') ?? '');
      else if (!painted && node.localName === 'svg') parts.push(node.querySelector(':scope > title')?.textContent || '');
      else {
        const before = parts.length;
        let children = contentRoot(node)?.childNodes || node.childNodes;
        if (node.localName === 'slot' && node.assignedNodes().length) children = node.assignedNodes();
        for (const child of children) collect(child);
        if (!painted && parts.length === before) parts.push(attrOf(node, 'title') || '');
      }
      if (spaced) parts.push(' ');
    };
    for (const child of contentRoot(control)?.childNodes || control.childNodes) collect(child);
    return parts.join('').replace(/\s+/g, ' ').trim();
  };
  const nameOf = (el, labelsByControl, ownContent) => {
    const referenced = referencedName(el);
    if (referenced) return referenced;
    const label = attrOf(el, 'aria-label');
    const namedByContents = el.localName === 'button' || isDisclosureSummary(el);
    const inputButton = hasInputButtonCaption(el);
    if (label !== null && ((!namedByContents && !inputButton) || label.trim())) return label;
    const labels = labelsByControl ? labelsByControl.get(el) : el.labels;
    if (labels && labels.length) {
      const fromLabels = [...labels].map(label => labelText(el, label)).join(' ').trim();
      if (fromLabels || (!inputButton && el.localName !== 'select')) return fromLabels;
    }
    // An input action paints its explicit value as a caption. Editable fields can contain private data.
    if (inputButton && attrOf(el, 'value') !== null) return attrOf(el, 'value').replace(/\s+/g, ' ').trim();
    // Native buttons and disclosure captions take their names from contents before the fallback title.
    if (namedByContents) return contentName(el, ownContent) || attrOf(el, 'title') || '';
    const explicit = attrOf(el, 'alt') || attrOf(el, 'title');
    if (explicit) return explicit;
    // A select's option list is not its name. Retain the form key used by older recordings
    // only when the control has no label, title or other accessible name.
    if (el.localName === 'select') {
      const key = attrOf(el, 'name') || attrOf(el, 'data-testid');
      return key || '';
    }
    // Text on html/body/container ancestors is not their accessible name.
    return roleOf(el) ? (ownContent?.text ?? textOf(el)).trim() : '';
  };
`;

const NAME_HELPERS = nameHelpers();
export const ELEMENT_NAME_SOURCE = String.raw`
  const textOf = (el) => typeof el.innerText === 'string' ? el.innerText : (el.textContent || '');
  ${NAME_HELPERS}
`;

/** A child action may appear on hover. Its caption is not part of its parent's command. */
export const COMMAND_CAPTION_SOURCE = `
  const separateCommand = node => declaresControl(node) || hasClickHandler(node)
    || node.localName === 'label' || attrOf(node, 'data-action') !== null;
  const hasHandlerCaption = node => !roleOf(node) && hasClickHandler(node);
  const handlerText = node => renderedTextOf(node, false, undefined, false, separateCommand).trim();
`;

// Only a synchronous scan may share ancestor styles. A later focus, hover or scroll needs fresh state.
const VISIBILITY_SOURCE = String.raw`
  const visibleWithStyles = (el, cache, requireRenderedContent = false) => {
    const box = el.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    // Visibility may be restored below a hidden parent. Only cache ancestor-invariant
    // restrictions. Native visibility also accounts for folded details and their slots.
    if (requireRenderedContent) {
      const visibility = getComputedStyle(el).visibility;
      if (visibility === 'hidden' || visibility === 'collapse' || Element.prototype.checkVisibility?.call(el) === false) return false;
    }
    const visited = cache && [];
    let visible = true;
    for (let node = el; node; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
      const known = cache?.get(node);
      if (known !== undefined) { visible = known; break; }
      visited?.push(node);
      const hidden = requireRenderedContent ? attrOf(node, 'hidden') !== null : node.hidden;
      const ariaHidden = attrOf(node, 'aria-hidden');
      if (hidden || attrOf(node, 'inert') !== null || ariaHidden?.toLowerCase() === 'true') {
        visible = false;
        break;
      }
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden' ||
          (!requireRenderedContent && (style.visibility === 'hidden' || style.visibility === 'collapse'))) {
        visible = false;
        break;
      }
    }
    if (visited) for (const node of visited) cache.set(node, visible);
    return visible;
  };
  const visibleOf = el => visibleWithStyles(el);
  const visibilityForPass = (requireRenderedContent = false) => {
    const cache = new Map();
    return el => visibleWithStyles(el, cache, requireRenderedContent);
  };
`;

const readHelpers = (names: string) => String.raw`
  ${EDIT_CONTEXT_VISUAL_OWNER_SOURCE}
  ${names}
  const modal = (${MODAL_SCOPE_SOURCE})(document);
  // Native matching includes inherited fieldset state and the first legend exception.
  const disabledByContainer = new Map();
  const enabledOf = el => {
    if (!modal.allows(el) || Element.prototype.matches.call(el, ':disabled')) return false;
    // Native fieldset and legend exceptions are covered by :disabled above.
    // Inert and ARIA-disabled can also belong to an ancestor across a slot.
    const visited = [];
    let disabled = false;
    for (let node = el; node; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
      if (disabledByContainer.has(node)) { disabled = disabledByContainer.get(node); break; }
      visited.push(node);
      if (Element.prototype.matches.call(node, '[inert],[aria-disabled="true" i]')) { disabled = true; break; }
    }
    for (const node of visited) disabledByContainer.set(node, disabled);
    return !disabled;
  };
  ${VISIBILITY_SOURCE}
`;
const READ_HELPERS = readHelpers(ELEMENT_NAME_SOURCE);

/** CSS bounds the set of subjects when a script supplies their exact visible text. */
export function hasScopedExactText(locator: Locator): boolean {
  return !!locator?.css && !locator.xpath && locator.textExact === true && !!locator.text?.trim();
}

function isRecorderChildPath(parts: string[]): boolean {
  return parts.every((part, index) => {
    if (index === 0 && part.startsWith('#')) {
      // Each CSS escape stands for one identifier character. Unescaped combinators keep their meaning.
      const anchor = part.replace(/\\(?:[\da-f]{1,6} ?|[^\r\n\f])/gi, '_');
      return /^#[-\w\u0080-\u{10ffff}]+$/u.test(anchor);
    }
    return /^[a-z][a-z0-9_-]*(?::nth-of-type\([1-9]\d*\))?$/.test(part);
  });
}

/** A recorder-generated child path can retain its CSS match after two neighboring buttons swap. */
export function hasRecordedButtonPosition(loc: Locator): boolean {
  if (!loc?.css || loc.xpath) return false;
  if (loc.role && loc.role !== 'button') return false;
  if (loc.text && !(loc.textExact && loc.name && BUTTON_ACTION_TYPE.test(loc.css))) return false;
  // A recorded input action must retain its type even if an unusual selector cannot use sibling fallback.
  if (loc.role === 'button' && INPUT_ACTION_TYPE.test(loc.css)) return true;
  if (!loc.name?.trim() || !loc.css.includes(':nth-of-type(')) return false;
  const parts = loc.css.replace(BUTTON_ACTION_TYPE, '').split(' > ');
  return parts.length > 1 && (loc.role === 'button' || parts[parts.length - 1].split(':')[0] === 'button')
    && isRecorderChildPath(parts);
}

/** Relax just the nearest sibling index. All other structural constraints still identify the local operation area. */
function recordedButtonCandidatesSource(locator: Locator, visibleOnly: boolean): string {
  const css = locator.css!;
  const inputType = css.match(INPUT_ACTION_TYPE)?.[1];
  const buttonConstraint = css.match(BUTTON_ACTION_TYPE)?.[0];
  const path = css.replace(inputType ? INPUT_ACTION_TYPE : BUTTON_ACTION_TYPE, '');
  const parts = path.split(' > ');
  const indexed = isRecorderChildPath(parts) ? parts.map(part => part.includes(':nth-of-type(')).lastIndexOf(true) : -1;
  const areaPath = indexed > 0 && (locator.name || locator.testId) ? parts.slice(0, indexed).join(' > ') : '';
  if (indexed >= 0) parts[indexed] = parts[indexed].split(':')[0];
  return `() => {
    // Older recordings kept just the first line and dropped a trailing shortcut.
    const shortName = raw => {
      const line = (raw || '').split(/\\r?\\n/)[0].trim();
      return line.replace(/\\s*\\((?:Ctrl|Control|Shift|Alt|Cmd|Meta|⌘)[^)]*\\)\\s*$/i, '').trim() || line;
    };
    const matchesName = node => {
      if (!loc.name) return true;
      if (loc.textExact) return nameOf(node) === loc.name;
      const name = shortName(nameOf(node));
      if (!name) {
        // Old recordings could carry only a form key or the test id as their name.
        return shortName(attrOf(node, 'name')) === loc.name || (loc.testId && loc.name === loc.testId);
      }
      if (name === loc.name) return true;
      // A legacy contents-based name was capped at 40 characters. Never truncate an explicit label to match.
      if (attrOf(node, 'aria-labelledby') !== null || attrOf(node, 'aria-label') !== null || node.labels?.length) return false;
      return name.length > 40 && shortName(name.slice(0, 40)) === loc.name;
    };
    const matchesButton = node => roleOf(node) === 'button' && (!loc.testId || attrOf(node, 'data-testid') === loc.testId)
      && ${inputType ? `(node.localName === 'input' && node.type === ${JSON.stringify(inputType)})` : 'true'}
      ${buttonConstraint ? `&& Element.prototype.matches.call(node, ${JSON.stringify(buttonConstraint)})` : ''}
      ${locator.text ? '&& renderedTextOf(node) === loc.text' : ''}
      && matchesName(node);
    const positioned = cssCandidates(${JSON.stringify(path)}).filter(matchesButton);
    const visible = positioned.filter(visibleOf);
    if (visible.length) return visible;
    // A passive read can still identify a hidden control and report its actual visibility.
    const hiddenPosition = ${visibleOnly ? '[]' : 'positioned'};
    if (${!areaPath}) return hiddenPosition;
    const areas = cssCandidates(${JSON.stringify(areaPath)});
    if (areas.length > 1) throw new Error('LOCATOR_AMBIGUOUS: 无法唯一确认录制按钮所在区域');
    if (!areas.length) return hiddenPosition;
    const area = areas[0];
    // A wrapper may move within a toolbar. Do not cross a separate toolbar, form, or named group on the way there.
    const boundary = 'nav,section,aside,header,main,dialog,fieldset,form,[role="toolbar"],[role="group"],[role="navigation"],[role="dialog"],[aria-label],[aria-labelledby]';
    const inArea = node => {
      // A legacy child path may put the movable index on a shadow host.
      // Allow repositioning within the original component, never in a neighboring host.
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (parent === area) return true;
        if (Element.prototype.matches.call(parent, boundary)) return false;
      }
      return node.getRootNode().host === area;
    };
    const peers = cssCandidates(${JSON.stringify(parts.join(' > '))}).filter(node => inArea(node) && matchesButton(node) && visibleOf(node));
    return peers.length ? peers : hiddenPosition;
  }`;
}

export function hasExactClickSubject(locator: Locator): boolean {
  return hasScopedExactText(locator) || hasLongExactCaption(locator) || hasRecordedButtonPosition(locator);
}

/** Resolve once per inspection, using the same action subject for pointer hits and their picture. */
export function exactClickOperationSource(locator: Locator, operation: string, modalScope = true): string {
  if (!hasLongExactCaption(locator)) return elementOperationSource(locator, operation, { modalScope, scopedExactText: true, visibleButton: true });
  return `(() => {
    const loc = ${JSON.stringify(locator)};
    ${DISCLOSURE_SUMMARY_SOURCE}
    ${READ_HELPERS}
    ${RENDERED_TEXT_SOURCE}
    const limitToModal = ${modalScope};
    ${LONG_CAPTION_SUBJECT_SOURCE}
    const el = subject;
    ${operation}
  })()`;
}

/** Keep recorded-button recovery and exact captions, but require every other crop clue to agree. */
export function imageElementSource(locator: Locator, operation: string): string {
  if (hasExactClickSubject(locator)) return exactClickOperationSource(locator, operation, false);
  return elementOperationSource(locator, operation, {
    requireUnique: true, strictIdentity: true, visibleSemanticOnly: true, intersectXPath: true,
  });
}

function identityMatcherSource(exact: boolean, observation = false, renderedControl = false): string {
  return `
    let useFormName = false;
    const matchText = (actual, wanted) => loc.textExact ? actual === wanted : actual.includes(wanted);
    ${exact ? `
      const scopedCaption = (() => {
        ${CLICK_HANDLER_SOURCE}
        ${DECLARED_CONTROL_SOURCE}
        ${COMMAND_CAPTION_SOURCE}
        return node => hasHandlerCaption(node) ? handlerText(node) : renderedTextOf(node);
      })();
    ` : ''}
    ${observation ? 'const visibleRegion = visibilityForPass(true), readRegion = observationReader();' : ''}
    ${renderedControl ? 'const visibleControl = visibilityForPass(true), controlLabels = loc.name && indexLabels(roots);' : ''}
    const matchesIdentity = node => matchesClues(node, loc);
    const matchesClues = (node, loc) => {
      if (loc.testId !== undefined && attrOf(node, 'data-testid') !== loc.testId) return false;
      if (loc.role !== undefined && roleOf(node) !== loc.role) return false;
      if (loc.name !== undefined) {
        const name = nameOf(node${renderedControl ? ', controlLabels' : ''});
        if (useFormName && name) return false;
        if (!matchText(useFormName ? attrOf(node, 'name') || '' : name, loc.name)) return false;
      }
      ${renderedControl ? 'if (!visibleControl(node)) return false;' : ''}
      ${observation ? 'if (!visibleRegion(node)) return false;' : ''}
      if (loc.text !== undefined && !matchText(${observation ? 'readRegion(node)' : exact ? 'scopedCaption(node)' : 'textOf(node)'}, loc.text)) return false;
      return true;
    };
  `;
}

// A path can land on an icon inside the command. Use the same action boundaries as pointer hit testing.
const CHECK_PATH_COMMAND = `
  ${SUBMISSION_OWNER_SOURCE}
  ${RENDERED_TEXT_SOURCE}
  ${COMMAND_CAPTION_SOURCE}
  ${CHECK_MENU_OWNER}
  let command = subject;
  for (let node = subject; node; node = composedParent(node)) {
    if (independentAction(node) || attrOf(node, 'data-action') !== null) { command = node; break; }
  }
  // An input action paints its value even when an ARIA label supplies a different name.
  // Only button values are action metadata. Never sample an editable field's current contents.
  const button = command.localName === 'button' || hasInputButtonCaption(command);
  const labelControl = forwardedLabelControl(subject);
  const submitter = submissionOwner(labelControl || command);
  const form = submitter && submitProperty(submitter, 'form');
  // The base URL can change while the attribute and button stay the same.
  // Use the browser's resolved address, even when a named field shadows form.action.
  const submissionAddress = form && (attrOf(submitter, 'formaction') !== null
    ? submitProperty(submitter, 'formAction')
    : Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'action').get.call(form));
  const destination = key => attrOf(submitter, 'form' + key) ?? (form && attrOf(form, key));
  // Only an inherited target depends on the first base[target] in this document.
  const submissionTarget = () => {
    const target = destination('target');
    if (!form || target !== null) return target;
    const base = Document.prototype.querySelector.call(submitter.ownerDocument, 'base[target]');
    return base && attrOf(base, 'target');
  };
  // When an exact child caption identifies a row, adjacent metadata may disappear on hover.
  // Its caption and the owning command's explicit name, destination and identity must still agree.
  const fragment = context.exactCaption && command !== subject;
  // A newly revealed child action owns its caption and its hit area. The parent
  // command must keep both its own visible text and its accessible name.
  // A bare tab stop can still hold this command's caption. It is not
  // evidence of a separate action, even though it can receive focus.
  const text = fragment ? textOf(subject) : hasHandlerCaption(command)
    ? handlerText(command) : contentName(command, { skip: separateCommand, painted: true });
  const label = fragment ? [referencedName(command), attrOf(command, 'aria-label'),
    attrOf(command, 'title'), nameOf(subject)] : nameOf(command, undefined, { skip: separateCommand, text });
  const meaning = JSON.stringify([roleOf(command), label, text,
    attrOf(command, 'type'), attrOf(command, 'href'), attrOf(command, 'data-action'),
    button && attrOf(command, 'value'),
    submitter && [submitProperty(submitter, 'type'), attrOf(submitter, 'name'), attrOf(submitter, 'value'),
      submissionAddress, destination('method'), submissionTarget(), destination('enctype'),
      attrOf(submitter, 'formnovalidate') !== null || (form && attrOf(form, 'novalidate') !== null)]]);
  if (context.command && (context.command !== command || context.submitter !== submitter
      || context.form !== form || context.labelControl !== labelControl || context.meaning !== meaning)) {
    throw new Error('CLICK: 定位所指的操作对象或含义已变化');
  }
  Object.assign(context, { command, submitter, form, labelControl, meaning });
`;

/** Body shared by pointer operations that resolve a structural path in the renderer. */
export const VERIFY_COMMAND_SOURCE = `{
  const subject = el;
  if (context.node && context.node !== subject) throw new Error('CLICK: 定位所指的对象已变化');
  context.node = subject;
  ${CLICK_SUBJECT_SOURCE}
  ${CHECK_PATH_COMMAND}
}`;

/** Exact captions also need to preserve their action when a label changes under the pointer. */
export const COMMAND_GUARD = `(el, exactCaption) => {
  ${DISCLOSURE_SUMMARY_SOURCE}
  ${ELEMENT_NAME_SOURCE}
  ${VISIBILITY_SOURCE}
  const context = { exactCaption };
  const verify = () => {
    if (!el.isConnected || el.ownerDocument !== document) throw new Error('CLICK: 原点击对象已从页面移除');
    ${VERIFY_COMMAND_SOURCE}
  };
  verify();
  return verify;
}`;

/** Hover has no first-match fallback. Retain both the hit node and its owning command across pointer movement. */
export function hoverSubjectReader(locator: Locator): string {
  const lookup = elementOperationSource(locator, `
    if (!el) throw new Error(context.node ? 'HOVER: 悬停对象已变化或不可见' : 'HOVER: 未找到符合定位条件的可见对象');
    if (context.node && context.node !== el) throw new Error('HOVER: 悬停对象已变化');
    for (let frame = window.frameElement; frame; frame = frame.ownerDocument.defaultView?.frameElement) {
      if (!visibleCandidate(frame)) throw new Error('HOVER: 子页面宿主不可见');
    }
    ${VERIFY_COMMAND_SOURCE}
    return el;
  `, { modalScope: true, requireUnique: true, visibleOnly: true, strictIdentity: true, intersectXPath: true });
  return `(() => { const context = {}; return () => ${lookup}; })()`;
}

// Superset of the subjects that roleOf/nameOf can identify. All sources of
// a name must compete in one scan, including after hover and before input.
export const namedSubjects = 'button,a[href],input,select,textarea,option,summary,[role],[aria-label],[aria-labelledby],[title],[alt]';

// Only static advice enters the renderer. A recheck can fail after the first interaction.
export function disambiguation(locator?: Locator): string {
  return !locator?.textExact && (locator?.name || locator?.text)
    ? '；请核对完整名称或文字，用 textExact: true 精确匹配。仍有同名项时用所属区域或 testId 区分'
    : '；请核对所属区域，用唯一的 testId 或区域内的 CSS 选择器区分';
}

/** Legacy clicks can recover a renamed element ID. Never discard a containing
 * row, component, or command type just because only one test ID remains. */
export function canRecoverTestId(loc: Locator): boolean {
  if (!loc.css || !loc.testId || loc.xpath || loc.name || loc.text || loc.role) return false;
  return loc.css.startsWith('#') && isRecorderChildPath([loc.css]);
}

/** Playwright supplies a structural candidate set. Recheck all business clues even after it shrinks to one. */
export function visibleSubjectSource(identity?: Locator, action: 'CLICK' | 'FILL' = 'CLICK', hint = identity): string {
  const checkCommand = action === 'CLICK';
  // Older recordings used the form key or the leading caption of an unlabelled clickable card.
  // Never let those hints override a real accessible name or an explicitly exact name.
  const recordedName = identity?.css && identity.name && !identity.xpath && !identity.text
    && identity.textExact === undefined && isRecorderChildPath(identity.css.split(' > '));
  const filter = identity ? `
    const loc = ${JSON.stringify(identity)};
    ${identityMatcherSource(false)}
    ${recordedName ? `
      const otherClues = { ...loc, name: undefined };
      const matchesRecordedName = node => {
        if (!matchesClues(node, otherClues) || nameOf(node)) return false;
        const key = attrOf(node, 'name') || loc.testId;
        if (key) return key === loc.name;
        return ${action === 'CLICK' ? 'hasClickHandler(node) && textOf(node).trim().startsWith(loc.name)' : 'false'};
      };
    ` : ''}
  ` : '';
  return `(nodes, context) => {
    ${checkCommand ? CLICK_SUBJECT_SOURCE : DISCLOSURE_SUMMARY_SOURCE}
    ${ELEMENT_NAME_SOURCE}
    ${filter}
    ${VISIBILITY_SOURCE}
    ${action === 'FILL' ? EDIT_CONTEXT_VISUAL_OWNER_SOURCE : ''}
    const visible = visibilityForPass();
    const modal = (${MODAL_SCOPE_SOURCE})(document);
    const rechecking = ${action === 'CLICK' ? 'context?.node' : 'context'};
    ${checkCommand && identity && canRecoverTestId(identity) ? `
      // Check the original CSS on every pass. A restored path can contradict the key.
      if (!nodes.length) {
        ${collectRootsSource()}
        nodes = roots.flatMap(root => Array.from(root.querySelectorAll('[data-testid]')));
      }
    ` : ''}
    let subject = null, background = null;
    for (const node of nodes) {
      ${recordedName ? 'if (!matchesIdentity(node) && !matchesRecordedName(node)) continue;'
        : identity ? 'if (!matchesIdentity(node)) continue;' : ''}
      if (!modal.allows(node)) { background = node; continue; }
      if (!visible(node)${action === 'FILL' ? ' && !editContextVisualOwnerOf(node)' : ''}) continue;
      if (subject) throw new Error('LOCATOR_AMBIGUOUS: ' + (rechecking
        ? '定位结果已变化，定位信息匹配多个可见控件'
        : '定位信息匹配多个可见控件' + ${JSON.stringify(disambiguation(hint))}));
      subject = node;
    }
    if (!subject) modal.require(background);
    if (!subject) throw new Error('${action}: ' + (rechecking ? '定位对象已变化，' : '') + '未找到符合定位信息的可见控件');
    ${checkCommand ? CHECK_PATH_COMMAND : ''}
    ${action === 'FILL' ? `
      const editor = context;
      if (editor) {
        if (!modal.allows(editor) || !(visible(editor) || editContextVisualOwnerOf(editor))) {
          throw new Error('FILL: 已定位的编辑区域不可见或归属已变化');
        }
      }` : ''}
    return subject;
  }`;
}

// Diagnose only a failed compound lookup. Ignore clues with no visible matches,
// but don't let a missing third clue hide a conflict between the first two.
const CHECK_TEXT_CONFLICT = `
  if (!el) {
    const clues = ['css', 'xpath', 'testId', 'role', 'name', 'text'].filter(key => loc[key] !== undefined);
    const candidates = key => {
      if (key === 'css') return cssCandidates(loc.css).filter(visibleRegion);
      if (key === 'xpath') return xpathNodes.filter(node => node.nodeType === 1 && visibleRegion(node));
      const single = { [key]: loc[key], textExact: loc.textExact };
      const matches = [];
      for (const root of roots) for (const node of root.querySelectorAll('*')) {
        if (matchesClues(node, single)) matches.push(node);
      }
      return matches;
    };
    useFormName = false;
    let possible;
    if (clues.length > 1) for (const key of clues) {
      const nodes = candidates(key);
      if (!nodes.length) continue;
      possible = new Set(possible ? nodes.filter(node => possible.has(node)) : nodes);
      if (!possible.size) throw new Error('LOCATOR_CONFLICT: 定位线索冲突，指向不同的可见对象');
    }
  }
`;

/** Resolve once in the renderer, then run a fixed internal operation on that exact element. */
export function elementOperationSource(locator: Locator, operation: string, options?: {
  /** Enforce every semantic constraint even on a single structural match, without recorded-button fallback. */
  strictIdentity?: boolean;
  /** Exclude hidden duplicates before testing uniqueness for structural and semantic queries alike. */
  visibleOnly?: boolean;
  /** Match the same visible, non-draft text that a scoped read can return. */
  observeText?: boolean;
  /** Use native text and label sources and the same final visibility for every locator kind. */
  controlReader?: string;
  /** Filter semantic actions to the current modal. Explicitly blocked destinations may never be redirected. */
  modalScope?: boolean;
  /** For element crops, combine XPath with the other clues before checking uniqueness. */
  intersectXPath?: boolean;
  /** With no other clues prefer the innermost rendered match, just as a text locator does. */
  leafText?: boolean;
  requireUnique?: boolean; scopedExactText?: boolean; readRenderedText?: boolean; visibleButton?: boolean; visibleSemanticOnly?: boolean;
  /** Read a visible semantic match first. A hidden-only result still proves existence. */
  preferVisibleSemantic?: boolean;
  includeEditContextOwner?: boolean;
  /** Only a missing CSS path with no other clues may fall back to a stable key. */
  recoverTestId?: boolean;
  /** Conflicting structural assertions are invalid, not a false condition. */
  rejectConflicts?: boolean;
}): string {
  const exact = options?.scopedExactText && hasScopedExactText(locator);
  return `(() => {
    const loc = ${JSON.stringify(locator ?? {})};
    const requireUnique = ${options?.requireUnique === true};
    ${collectRootsSource()}
    ${DISCLOSURE_SUMMARY_SOURCE}
    ${options?.observeText ? `const textOf = nativeObservationText; ${NAME_HELPERS} ${VISIBILITY_SOURCE}`
      : options?.controlReader ? `${NATIVE_OBSERVATION_TEXT} ${options.controlReader}
        ${NAME_HELPERS} ${VISIBILITY_SOURCE} const modal = (${MODAL_SCOPE_SOURCE})(document);` : READ_HELPERS}
    ${exact || options?.readRenderedText || (locator?.text && hasRecordedButtonPosition(locator)) ? RENDERED_TEXT_SOURCE : ''}
    if (!['role','name','text','testId','css','xpath'].some(key => loc[key] !== undefined && loc[key] !== '')) {
      throw new Error('LOCATOR_EMPTY: 需要元素定位');
    }
    let el = null;
    ${options?.observeText || options?.rejectConflicts ? 'let xpathNodes = [];' : ''}
    ${options?.rejectConflicts && !options?.observeText ? 'const visibleRegion = visibilityForPass(true);' : ''}
    ${identityMatcherSource(!!exact, options?.observeText, !!options?.controlReader)}
    const cssCandidates = ${cssCandidatesSource(false)};
    ${options?.visibleOnly ? 'const visibleCandidate = visibilityForPass(true);' : ''}
    const matchingCssCandidates = ${!options?.strictIdentity && hasRecordedButtonPosition(locator) ? recordedButtonCandidatesSource(locator, options?.visibleButton === true) : `() => {
      const candidates = cssCandidates(loc.css);
      ${options?.recoverTestId ? `
        if (!candidates.length) {
          const visible = visibilityForPass();
          return cssCandidates('[data-testid]').filter(node => visible(node) && matchesIdentity(node));
        }
      ` : ''}
      // Older CSS paths can stand alone; a scoped exact label must still identify even a single candidate.
      return ${exact ? 'candidates.filter(node => visibleOf(node) && matchesIdentity(node))'
        : 'candidates.length > 1 ? candidates.filter(matchesIdentity) : candidates'};
    }`};
    // Resolve identity before scope. A unique background locator cannot be substituted with a foreground peer.
    const inScope = candidates => {
      ${options?.visibleOnly ? 'candidates = candidates.filter(visibleCandidate);' : ''}
      ${options?.modalScope ? `
        const allowed = candidates.filter(modal.allows);
        if (!allowed.length) modal.require(candidates[0]);
        return allowed;
      ` : 'return candidates;'}
    };
    if (loc.xpath) {
      const xpath = loc.xpath.startsWith('xpath=') ? loc.xpath.slice(6) : loc.xpath;
      if (requireUnique) {
        let matches;
        try { matches = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); }
        catch (error) {
          // Some renderers return a DOMException with only "Error" for a malformed expression.
          if (${!!options?.observeText}) throw new Error('读取正文时 XPath 定位表达式无效');
          throw error;
        }
        let nodes = Array.from({ length: matches.snapshotLength }, (_, i) => matches.snapshotItem(i));
        ${options?.observeText || options?.rejectConflicts ? 'xpathNodes = nodes;' : ''}
        ${options?.intersectXPath ? `
          const scoped = loc.css ? new Set(cssCandidates(loc.css)) : null;
          nodes = nodes.filter(node => node.nodeType === 1 && (!scoped || scoped.has(node)) && matchesIdentity(node));
        ` : options?.modalScope ? 'if (modal.active && nodes.length > 1) nodes = nodes.filter(matchesIdentity);' : ''}
        const allowed = inScope(nodes);
        if (allowed.length > 1) throw new Error('LOCATOR_AMBIGUOUS: XPath${options?.intersectXPath ? ' 与其他定位条件仍' : ' '}匹配多个元素' + ${JSON.stringify(disambiguation(locator))});
        el = allowed[0] || null;
      } else {
        el = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      }
    } else if (loc.css) {
      const matches = inScope(matchingCssCandidates());
      if (matches.length > 1) throw new Error('LOCATOR_AMBIGUOUS: CSS 匹配多个元素' + ${JSON.stringify(disambiguation(locator))});
      el = matches[0] || null;
    } else {
      const findMatch = (selector) => {
        let found = null;
        let hidden = null, background = null;
        const visibleForRead = ${options?.preferVisibleSemantic ? 'visibilityForPass()' : 'null'};
        for (const root of roots) for (const candidate of root.querySelectorAll(selector)) {
          if (!matchesIdentity(candidate)${options?.visibleSemanticOnly ? options.includeEditContextOwner
            ? ' || !(visibleOf(candidate) || editContextVisualOwnerOf(candidate))' : ' || !visibleOf(candidate)' : ''}) continue;
          ${options?.visibleOnly ? 'if (!visibleCandidate(candidate)) continue;' : ''}
          ${options?.leafText ? `if (Array.from(candidate.children).some(child => visibleOf(child) && matchesIdentity(child))) continue;` : ''}
          if (visibleForRead && !visibleForRead(candidate) && !editContextVisualOwnerOf(candidate)) {
            if (!hidden) hidden = candidate;
            continue;
          }
          // A modal limits interaction. Reading printed results still requires unique identity across the page.
          if (${options?.observeText ? 'false' : '!modal.allows(candidate)'}) {
            if (!background) background = candidate;
            continue;
          }
          if (!requireUnique) return candidate;
          if (found) throw new Error('LOCATOR_AMBIGUOUS: 语义定位匹配多个元素' + ${JSON.stringify(disambiguation(locator))});
          found = candidate;
        }
        return found || background || hidden;
      };
      el = findMatch('*');
      // Old name-only locators may use a form key. A genuine accessible name always takes priority.
      if (!el && loc.name && loc.role === undefined) {
        useFormName = true;
        el = findMatch('[name]');
      }
    }
    ${options?.strictIdentity ? 'if (el && (el.nodeType !== 1 || !matchesIdentity(el))) el = null;' : ''}
    ${options?.observeText || options?.rejectConflicts ? CHECK_TEXT_CONFLICT : ''}
    ${options?.modalScope ? 'modal.require(el);' : ''}
    const visualStateOf = (node) => {
      const rect = node.getBoundingClientRect();
      const owner = editContextVisualOwnerOf(node);
      if (!owner) return { rect, visible: visibleOf(node) };

      // Certify a single actual host before borrowing its editor region. Ordinary query rules stay unchanged.
      let candidates;
      if (loc.xpath) {
        const xpath = loc.xpath.startsWith('xpath=') ? loc.xpath.slice(6) : loc.xpath;
        const result = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        candidates = Array.from({ length: result.snapshotLength }, (_, i) => result.snapshotItem(i));
      } else if (loc.css) {
        candidates = matchingCssCandidates();
      } else {
        candidates = roots.flatMap(root => [...root.querySelectorAll('*')].filter(matchesIdentity));
      }
      const unique = new Set(candidates);
      if (unique.size !== 1 || !unique.has(node)) return { rect, visible: false };
      return { rect: owner.getBoundingClientRect(), visible: true, region: owner };
    };
    ${operation}
  })()`;
}

/** Resolve and read in one renderer turn. Bound the response here so large pages do
 * not travel over CDP, WebSocket or stdio, and never split a surrogate pair. */
export function textObservationSource(locator?: Locator): string {
  return renderedRegionSource(locator, `
    if (!el) throw new Error('读取正文时未找到符合定位的可见区域');
    const text = ${locator ? 'readRegion(el)' : 'renderedTextOf(el, true)'};
    let count = 0, end = 0;
    for (const point of text) {
      if (count++ === ${TEXT_LIMIT}) return { text: text.slice(0, end), truncated: true };
      end += point.length;
    }
    return { text, truncated: false };
  `);
}

/** Match the complete visible text in the renderer. Only a bounded diagnostic
 * crosses the transport on failure, and an input check never returns its draft. */
export function textConditionSource(value: string, locator?: Locator): string {
  return renderedRegionSource(locator, `
    if (!el) return { matchesText: false, sample: null };
    const input = ${locator ? 'isEditingHost(el)' : 'false'};
    const text = ${locator ? 'input ? renderedTextOf(el, true, undefined, true) : readRegion(el)' : 'renderedTextOf(el, true)'};
    const matchesText = text.includes(${JSON.stringify(value)});
    if (matchesText || input) return { matchesText, input };
    const end = text.codePointAt(159) > 0xffff ? 159 : 160;
    return { matchesText, sample: text.length > end ? text.slice(0, end) + '…' : text };
  `);
}

function renderedRegionSource(locator: Locator | undefined, observe: string, checkHosts = TEXT_FRAME_VISIBILITY): string {
  const read = locator ? elementOperationSource(locator, observe, {
    requireUnique: true, strictIdentity: true, intersectXPath: true, readRenderedText: true, observeText: true,
  }) : `(() => {
    ${RENDERED_TEXT_SOURCE}
    const el = document.body || document.documentElement;
    ${observe}
  })()`;
  // Even returnByValue leaves remote exception handles on failed webview evaluations.
  // Keep expected lookup errors inside this turn and send just their explanation.
  return `(() => {
    try {
      ${checkHosts}
      return ${read};
    }
    catch (error) { return { readError: String(error?.message || error || '正文读取失败') }; }
  })()`;
}

// A text assertion can still see laid-out text under a hidden frame.
const TEXT_FRAME_VISIBILITY = `
  for (let frame = window.frameElement; frame; frame = frame.ownerDocument.defaultView?.frameElement) {
    const check = frame.ownerDocument.defaultView?.Element.prototype.checkVisibility;
    if (check && !check.call(frame, { checkOpacity: true, checkVisibilityCSS: true })) {
      throw new Error('读取正文的子页面当前不可见');
    }
  }`;

/** Reads and pictures must respect every clue, even if a path returns just one element.
 * Recorded button positions already check identity while allowing a moved sibling. */
export function requiresStructuralIdentity(locator: Locator): boolean {
  if (!(locator?.css || locator?.xpath) || hasRecordedButtonPosition(locator)) return false;
  return ['css', 'xpath', 'testId', 'role', 'name', 'text']
    .filter(key => locator[key as keyof Locator] !== undefined).length > 1;
}

/** Return serialized real element state instead of guessing CSS/XPath from snapshot tags. */
export function readElementSource(locator: Locator, purpose?: 'highlight'): string {
  const strict = requiresStructuralIdentity(locator);
  return elementOperationSource(locator, `
    if (!el || el.nodeType !== 1) return null;
    const visual = visualStateOf(el);
    ${purpose === 'highlight' ? `if (!(${REGION_EXPOSED_SOURCE})(visual.region || el)) return null;` : ''}
    const rect = visual.rect;
    return {
      role: roleOf(el), name: nameOf(el), text: textOf(el), tag: el.tagName.toLowerCase(),
      testId: attrOf(el, 'data-testid') || undefined,
      enabled: enabledOf(el), visible: visual.visible,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    };
  `, {
    scopedExactText: true, preferVisibleSemantic: true,
    strictIdentity: strict, rejectConflicts: strict,
    requireUnique: strict && !!locator.xpath, intersectXPath: strict && !!locator.xpath,
  });
}

/** Read page text including open shadow roots, beyond the interactive snapshot's text limit. */
export const READ_PAGE_TEXT_SOURCE = `(() => {
  ${RENDERED_TEXT_SOURCE}
  return renderedTextOf(document.body || document.documentElement, true);
})()`;

/** Enumerate the current target's interactive slice using the same identities as element queries. */
function snapshotCollection(scoped: boolean): string {
  return `((boundary) => {
  // Keep the preview within its existing UTF-16 budget without splitting the last code point.
  const textPreview = text => {
    const limit = 200;
    const end = text.codePointAt(limit - 1) > 0xffff ? limit - 1 : limit;
    return text.slice(0, end);
  };
  ${CLICK_HANDLER_SOURCE}
  ${DECLARED_CONTROL_SOURCE}
  const candidatesByRoot = new Map();
  ${collectRootsSource(`
    // Retain observation anchors even if they are read-only. A delegated
    // control need not have its own handler or a fabricated button role.
    if (Element.prototype.matches.call(el, 'a,[role],[data-testid]') || declaresControl(el) || hasClickHandler(el)) {
      if (!candidatesByRoot.has(root)) candidatesByRoot.set(root, []);
      candidatesByRoot.get(root).push(el);
    }
  `, scoped)}
  ${scoped ? `
    // Links by ID can reach a different part of the same document. Bound
    // labels and names to this subtree, including only its own open roots.
    const includedRoots = new Set(roots.slice(1));
    const withinBoundary = node => Node.prototype.contains.call(boundary, node) || includedRoots.has(Node.prototype.getRootNode.call(node));
  ` : ''}
  ${NATIVE_OBSERVATION_TEXT}
  const textOf = nativeObservationText;
  ${readHelpers(nameHelpers(scoped))}
  const out = [];
  for (const root of roots) {
    const labelsByControl = indexLabels([root]);
    for (const el of candidatesByRoot.get(root) || []) {
      const rect = el.getBoundingClientRect();
      // Enumeration already holds the exact host. Its own ancestor chain is the only possible source of a box.
      const owner = rect.width === 0 ? editContextVisualOwnerOf(el) : null;
      const box = owner ? owner.getBoundingClientRect() : rect;
      out.push({
        role: roleOf(el), name: nameOf(el, labelsByControl) || undefined,
        // Empty rendered text can be intentional. textContent would expose scripts and hidden drafts.
        text: textPreview(textOf(el).trim()),
        tag: el.tagName.toLowerCase(), testId: attrOf(el, 'data-testid') || undefined,
        enabled: enabledOf(el), visible: !!owner || snapshotVisible(el, rect),
        rect: { x: box.left, y: box.top, width: box.width, height: box.height },
      });
    }
  }
  return out;

  function snapshotVisible(el, rect) {
    if (rect.width <= 0 || rect.height <= 0) return false;
    if (attrOf(el, 'aria-hidden') === 'true' || attrOf(el, 'inert') !== null) return false;
    const check = Element.prototype.checkVisibility;
    if (typeof check === 'function') {
      try { return check.call(el, { checkOpacity: true, checkVisibilityCSS: true }); }
      catch (_) { return true; }
    }
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }
})(${scoped ? 'el' : ''})`;
}

export const SNAPSHOT_COLLECT = snapshotCollection(false);
const REGION_COLLECT = snapshotCollection(true);

/** Resolve the boundary and enumerate candidates in one renderer turn. */
export function regionSnapshotSource(locator: Locator): string {
  return renderedRegionSource(locator, `
    if (!el) throw new Error('读取控件时未找到符合定位的可见区域');
    return ${REGION_COLLECT};
  `, REQUIRE_VISIBLE_FRAME_HOSTS);
}
