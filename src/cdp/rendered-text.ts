// This read-only source runs inside the selected renderer, including attached webviews.
export const RENDERED_TEXT_SOURCE = String.raw`
  function renderedTextOf(scope) {
    const excludesText = (el, style) => el.localName === 'style' || el.localName === 'script' ||
      style.display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden';

    // A locator can resolve an element outside the rendered tree. Check the chain through
    // its actual slot and host before asking innerText, which returns raw text on hidden nodes.
    for (let el = scope; el;) {
      if (excludesText(el, getComputedStyle(el))) return '';
      if (el.assignedSlot) {
        el = el.assignedSlot;
      } else {
        const parent = el.parentNode;
        if (parent?.shadowRoot || (parent instanceof HTMLSlotElement && parent.assignedNodes().length)) return '';
        el = el.parentElement || parent?.host;
      }
    }

    // Keep native innerText for ordinary subtrees, preserving browser whitespace, line breaks
    // and text transforms. Only ancestors of an exception need their text assembled in order.
    const projected = new Map();
    function inspect(el) {
      const style = getComputedStyle(el);
      if (excludesText(el, style)) {
        projected.set(el, null);
        return style.display !== 'none'; // native innerText already drops display:none descendants
      }
      let children = el.childNodes;
      if (el.shadowRoot) children = el.shadowRoot.childNodes;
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
      const style = getComputedStyle(el);
      if (style.display !== 'contents' && el.checkVisibility && !el.checkVisibility()) return;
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
        write(el.innerText);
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
