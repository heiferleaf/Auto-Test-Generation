import { OPEN_ROOT_READER } from './dom-access';

export const NATIVE_OBSERVATION_TEXT = String.raw`
  function nativeObservationText(el) {
    const get = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText')?.get;
    return get && el instanceof HTMLElement ? get.call(el) : el.textContent || '';
  }
`;

// This read-only source runs inside the selected renderer, including attached webviews.
export const RENDERED_TEXT_SOURCE = String.raw`
  // A text locator may compare nested candidates. Reuse projection and ancestor
  // checks only for this synchronous lookup, without retaining strings or DOM nodes across reads.
  function observationReader() {
    const pass = { included: new Set(), inspected: new Map(), projected: new Map(), styles: new Map() };
    return el => renderedTextOf(el, true, pass);
  }
  ${NATIVE_OBSERVATION_TEXT}
  // Only a direct check of an editing host may inspect its draft. A formatted
  // child also reports isContentEditable, and must not gain this exception.
  function isEditingHost(scope) {
    const editable = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'isContentEditable')?.get;
    if (!(scope instanceof HTMLElement && Element.prototype.hasAttribute.call(scope, 'contenteditable') && editable?.call(scope))) return false;
    // A non-editable island ends the outer editor and can start a new host.
    return !(scope.parentElement instanceof HTMLElement && editable.call(scope.parentElement));
  }
  function renderedTextOf(scope, omitEditors = false, pass, checkInput = false, skipChild) {
    const getRoot = ${OPEN_ROOT_READER};
    const styleOf = el => {
      if (!pass) return getComputedStyle(el);
      if (!pass.styles.has(el)) pass.styles.set(el, getComputedStyle(el));
      return pass.styles.get(el);
    };
    // Read native editor state without invoking a custom element's editContext getter.
    const editContext = omitEditors && Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'editContext')?.get;
    const editable = omitEditors && Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'isContentEditable')?.get;
    const excludedFromObservation = el => Element.prototype.hasAttribute.call(el, 'hidden') ||
      Element.prototype.getAttribute.call(el, 'aria-hidden')?.toLowerCase() === 'true' ||
      Element.prototype.hasAttribute.call(el, 'inert') || ['input', 'textarea', 'select', 'option'].includes(el.localName) ||
      (el instanceof HTMLElement && (editContext?.call(el) ||
        (!checkInput && editable?.call(el))));
    const excludesText = (el, style) => el.localName === 'style' || el.localName === 'script' ||
      style.display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden' ||
      (omitEditors && excludedFromObservation(el));

    // A locator can resolve an element outside the rendered tree. Check the chain through
    // its actual slot and host before asking innerText, which returns raw text on hidden nodes.
    const chain = pass && [];
    for (let el = scope; el;) {
      if (pass?.included.has(el)) break;
      chain?.push(el);
      if (excludesText(el, styleOf(el))) return '';
      if (el.assignedSlot) {
        el = el.assignedSlot;
      } else {
        const parent = el.parentNode;
        if ((parent instanceof Element && getRoot(parent)) || (parent instanceof HTMLSlotElement && parent.assignedNodes().length)) return '';
        el = el.parentElement || parent?.host;
      }
    }

    if (pass) for (const node of chain) pass.included.add(node);

    // Keep native innerText for ordinary subtrees, preserving browser whitespace, line breaks
    // and text transforms. Only ancestors of an exception need their text assembled in order.
    const projected = pass?.projected || new Map();
    function inspect(el) {
      if (!pass) return inspectChildren(el);
      const known = pass.inspected.get(el);
      if (known !== undefined) return known;
      const changed = inspectChildren(el);
      pass.inspected.set(el, changed);
      return changed;
    }
    function inspectChildren(el) {
      const style = styleOf(el);
      // This walk follows slots and open shadow roots. DOM contains() alone
      // would miss independent editors projected into the outer draft.
      // A card's instruction may have its own nested actions. Exclude them
      // only when reading that instruction, never during ordinary page reads.
      if (excludesText(el, style) || (el !== scope && (skipChild?.(el) || (checkInput && isEditingHost(el))))) {
        projected.set(el, null);
        return style.display !== 'none'; // native innerText already drops display:none descendants
      }
      let children = el.childNodes;
      const shadow = getRoot(el);
      if (shadow) children = shadow.childNodes;
      else if (el instanceof HTMLSlotElement) {
        const assigned = el.assignedNodes();
        if (assigned.length) children = assigned;
      }
      let changed = children !== el.childNodes || !('innerText' in el);
      for (const child of children) {
        if (child.nodeType === Node.ELEMENT_NODE && inspect(child)) changed = true;
      }
      if (changed) projected.set(el, children);
      return changed;
    }

    inspect(scope);
    const parts = [];
    let pendingBreak = 0;
    let pendingSpace = false;
    function write(value) {
      if (!value) return;
      if (parts.length && pendingBreak) parts.push('\n'.repeat(pendingBreak));
      else if (parts.length && pendingSpace && !/[ \t\n\r\f]$/.test(parts[parts.length - 1]) && !/^[ \t\n\r\f]/.test(value)) parts.push(' ');
      parts.push(value);
      pendingBreak = 0;
      pendingSpace = false;
    }
    const range = document.createRange();
    function writeText(node, style) {
      if (style.visibility === 'hidden' || style.visibility === 'collapse') return;
      // A direct text node may be layout-suppressed, e.g. SVG metadata or a closed details body.
      if (range.getClientRects) {
        range.selectNodeContents(node);
        if (!range.getClientRects().length) return;
      }
      let value = node.data;
      if (style.textTransform === 'uppercase') value = value.toUpperCase();
      if (style.textTransform === 'lowercase') value = value.toLowerCase();
      if (style.textTransform === 'capitalize') {
        // An inline or slot boundary alone does not start a new word.
        const prefix = pendingBreak || pendingSpace ? ' ' : (parts[parts.length - 1] || ' ').slice(-2);
        value = (prefix + value).replace(/(?<![\p{L}\p{M}\p{N}_])(?<![\p{L}\p{N}]['’])\p{L}/gu, (letter, i) => {
          const upper = letter.toUpperCase();
          return i >= prefix.length && upper.length === letter.length ? upper : letter;
        }).slice(prefix.length);
      }
      if (['pre', 'pre-wrap', 'break-spaces'].includes(style.whiteSpace)) { write(value); return; }
      value = style.whiteSpace === 'pre-line' ? value.replace(/[ \t\f]+/g, ' ') : value.replace(/[ \t\n\r\f]+/g, ' ');
      if (value.startsWith(' ')) pendingSpace = true;
      write(value.replace(/^ | $/g, ''));
      if (value.endsWith(' ')) pendingSpace = true;
    }
    function collect(el, table, row) {
      let children = projected.get(el);
      if (children === null) return;
      const style = styleOf(el);
      const check = omitEditors ? Element.prototype.checkVisibility : el.checkVisibility;
      if (style.display !== 'contents' && check && !check.call(el)) return;
      if (el.localName === 'br') { if (style.visibility === 'visible') write('\n'); return; }
      // Separate real row/column positions, including empty cells. Row state follows projected
      // children through slots; a nested table starts its own counters.
      if (style.display === 'table' || style.display === 'inline-table') {
        table = { rows: 0 };
        row = null;
      } else if (['table-header-group', 'table-row-group', 'table-footer-group'].includes(style.display)) {
        table = table || { rows: 0 };
        children = children || el.childNodes;
      } else if (style.display === 'table-row') {
        if (style.visibility === 'visible' && table && table.rows++ > 0) write('\n');
        row = { cells: 0 };
      } else if (style.display === 'table-cell' && row && style.visibility === 'visible') {
        if (row.cells++ > 0) write('\t');
        if (el.firstElementChild) children = children || el.childNodes;
      }
      const breaks = el.localName === 'p' && style.display === 'block' ? 2 :
        ['block', 'list-item', 'flex', 'grid', 'table', 'flow-root'].includes(style.display) ? 1 : 0;
      pendingBreak = Math.max(pendingBreak, breaks);
      if (children === undefined) {
        write(omitEditors ? nativeObservationText(el) : el.innerText);
      } else {
        for (const child of children) {
          if (child.nodeType === Node.ELEMENT_NODE) collect(child, table, row);
          else if (child.nodeType === Node.TEXT_NODE) writeText(child, style);
        }
      }
      pendingBreak = Math.max(pendingBreak, breaks);
    }
    collect(scope);
    return parts.join('');
  }
`;
