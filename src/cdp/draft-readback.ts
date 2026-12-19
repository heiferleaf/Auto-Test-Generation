/** Renderer code evaluated against the pinned editable host and the requested string. */
export const DRAFT_READBACK = String.raw`
  // Chromium represents editable lines with sibling paragraphs or divs, sometimes after
  // unwrapped text. A BR at the end of such a line holds the caret. innerText can count
  // that BR again and can collapse spaces that the application still has in its text nodes.
  const draftText = () => {
    const lines = [];
    let fragments = [];
    const slate = el.matches('[data-slate-editor="true"][data-slate-node="value"]');
    const lastLeaves = new WeakMap(), lastNodes = new WeakMap();
    const lastMarker = (parent, selector, cache) => {
      if (cache.has(parent)) return cache.get(parent);
      // Formatting wrappers are transparent; a nested model node is one child.
      let marker = null;
      for (let child = parent.lastElementChild; child; child = child.previousElementSibling) {
        marker = child.matches(selector) ? child : lastMarker(child, selector, cache);
        if (marker) break;
      }
      cache.set(parent, marker);
      return marker;
    };
    const textValue = node => {
      const data = node.data;
      if (!slate || !data.endsWith('\n\n')) return data;
      // Slate's TextString adds exactly one LF to the final decorated leaf of a
      // terminal text node. Only decode the identifiable renderer-owned text.
      const span = node.parentElement;
      if (!span.matches('[data-slate-string="true"]')) return data;
      const leaf = span.closest('[data-slate-leaf="true"]');
      const text = leaf?.closest('[data-slate-node]');
      const block = text?.parentElement?.closest('[data-slate-node]');
      if (span.childNodes.length !== 1 || leaf?.querySelectorAll('[data-slate-string]').length !== 1 ||
          !text?.matches('[data-slate-node="text"]') || !block?.matches('[data-slate-node="element"]:not([data-slate-void])') ||
          span.closest('[data-slate-editor]') !== el) return null;
      return lastMarker(text, '[data-slate-leaf]', lastLeaves) === leaf && lastMarker(block, '[data-slate-node]', lastNodes) === text
        ? data.slice(0, -1) : data;
    };
    const finishLine = () => {
      if (fragments.at(-1) === null) fragments.pop();
      lines.push(fragments.map(part => part ?? '\n').join(''));
      fragments = [];
    };
    const readNode = node => {
      if (node.nodeType === Node.TEXT_NODE) {
        if (node.length) {
          const text = textValue(node);
          if (text === null) return false;
          fragments.push(text);
        }
        return true;
      }
      if (node.nodeType === Node.COMMENT_NODE) return true;
      if (node.nodeType !== Node.ELEMENT_NODE || !node.isContentEditable) return false;
      const style = getComputedStyle(node);
      if (style.visibility !== 'visible') return false;
      const display = style.display;
      // A flex/grid box containing just text has a single anonymous item. Boxes
      // with multiple items can order or align them independently of DOM order.
      const simpleBox = node.childElementCount === 0;
      const block = display === 'block' || display === 'list-item' || display === 'flow-root'
        || (simpleBox && (display === 'flex' || display === 'grid'));
      const inline = display === 'inline' || display === 'contents'
        || (simpleBox && (display === 'inline-block' || display === 'inline-flex' || display === 'inline-grid'));
      if (!block && !inline) return false;
      if (node.tagName === 'BR') {
        fragments.push(null);
        return true;
      }
      // Formatting and nested block containers share the editable text flow. Embedded
      // media and form controls have their own content model.
      if (node.matches('img,svg,canvas,video,audio,object,embed,iframe,input,textarea,select,button')) return false;
      if (block && fragments.length) finishLine();
      const start = lines.length;
      for (const child of node.childNodes) if (!readNode(child)) return false;
      // A container around complete blocks adds no extra line; an empty paragraph does.
      if (block && (fragments.length || lines.length === start)) finishLine();
      return true;
    };
    for (const child of el.childNodes) {
      if (!readNode(child)) return null;
    }
    if (fragments.length) finishLine();
    return lines.join('\n');
  };
  const matches = () => {
    if (value !== '') {
      const text = draftText();
      if (text !== null) return text === value;
      // In an unfamiliar layout, rendered text alone may hide a changed space or an empty line.
      if (value.includes('\n') && el.matches('[data-slate-editor="true"]')) return false;
      return el.textContent === value && el.innerText === value;
    }

    // An empty paragraph can keep a caret BR. A presentational, non-editable hint may also
    // return when empty. Links, named widgets and other retained content still belong to the draft.
    const control = 'a[href],button,input,select,textarea,[tabindex],[aria-label],[aria-labelledby],'
      + '[role]:not([role="none"]):not([role="presentation"]),img,svg,canvas,video,audio,object,embed,iframe,hr';
    let hint = false, caretMarker = false;
    const contents = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: node => {
        if (node.nodeType === Node.ELEMENT_NODE && node.matches('[contenteditable="false" i]')
          && !node.matches(control) && !node.querySelector(control)) {
          const style = getComputedStyle(node);
          if (node.matches('[aria-hidden="true" i],[role="presentation"],[role="none"]') ||
            (style.position === 'absolute' && style.pointerEvents === 'none' && style.userSelect === 'none')) {
            hint = true;
            return NodeFilter.FILTER_REJECT;
          }
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let breaks = 0;
    for (let node = contents.nextNode(); node; node = contents.nextNode()) {
      if (node.nodeType === Node.TEXT_NODE && node.data.length) {
        if (!/^[\u200b\ufeff]+$/u.test(node.data)) return false;
        const range = el.ownerDocument.createRange();
        range.selectNodeContents(node);
        if (range.getBoundingClientRect().width !== 0) return false;
        caretMarker = true;
      } else if (node.nodeType === Node.ELEMENT_NODE && node.matches(control)) return false;
      if (node.nodeName === 'BR' && ++breaks > 1) return false;
    }
    return !caretMarker || hint;
  };
`;
