/** Generated CSS is a normal selector. A command suffix is retained when looking for a moved sibling. */
export const INPUT_ACTION_TYPE = /\[type="(button|submit|reset)" i\]$/;
export const BUTTON_ACTION_TYPE = /:is\(button\)(?:\[type=(button|submit|reset) i\]|:not\(\[type\]\))$/;

/** Evaluated in the target renderer with the same native attribute reader as discovery. */
export const RECORDED_PATH_SOURCE = `
  const cssId = value => window.CSS?.escape ? window.CSS.escape(value)
    : (/^[a-z_][a-z0-9_-]*$/i.test(value) ? value : null);
  // Keep each open component in the selector. A local id, including a host's
  // own id, is only unique in its root. Cross the host with a descendant selector.
  window.__atgCssPath = (el, scopeAction) => {
    const layers = [];
    const includeHosts = scopeAction && !!el.getRootNode().host;
    for (let start = el; start; start = includeHosts ? start.getRootNode().host : null) {
      const parts = [];
      for (let cur = start; cur && (includeHosts || parts.length < 10); cur = cur.parentElement) {
        const id = attrOf(cur, 'id');
        const anchor = id && cssId(id);
        if (anchor) { parts.push('#' + anchor); break; }
        const hostKey = start !== el && cur === start && attrOf(cur, 'data-testid');
        if (hostKey && cssId(hostKey)) { parts.push('[data-testid="' + cssId(hostKey) + '"]'); break; }
        let seg = cur.tagName.toLowerCase();
        const parent = cur.parentNode;
        if (parent) {
          const sibs = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
          if (sibs.length > 1) seg += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')';
        }
        parts.push(seg);
      }
      layers.push(parts.reverse().join(' > '));
    }
    return layers.reverse().join(' ');
  };
  const inputCommandPath = (node, path) => {
    // A separate accessible label can stay the same when the displayed command changes.
    const labelled = attrOf(node, 'aria-label') !== null || attrOf(node, 'aria-labelledby') !== null || node.labels?.length;
    if (labelled) {
      const value = attrOf(node, 'value');
      if (value === null) path += ':not([value])';
      else if (window.CSS?.escape) path += '[value="' + window.CSS.escape(value) + '"]';
    }
    return path + '[type="' + node.type + '" i]';
  };
  const commandPath = (node, path) => {
    if (node.localName === 'input') return inputCommandPath(node, path);
    const type = attrOf(node, 'type');
    // CSS also distinguishes a button from an input that reuses its id.
    if (type === null) return path + ':is(button):not([type])';
    if (/^(button|submit|reset)$/i.test(type)) return path + ':is(button)[type=' + type.toLowerCase() + ' i]';
    // For the HTML invalid-value default, keep the observed attribute when available.
    return path + ':is(button)[type="' + (window.CSS?.escape ? window.CSS.escape(type) : '') + '"]';
  };
`;
