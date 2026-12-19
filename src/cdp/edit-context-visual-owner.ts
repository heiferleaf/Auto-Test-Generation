// Shared renderer source for visual observations; input permission remains in the fill adapter.
export const EDIT_CONTEXT_VISUAL_OWNER_SOURCE = String.raw`
  const editContextVisualOwnerOf = (host) => {
    if (!host || host.nodeType !== 1 || !host.isConnected) return null;
    const hostBox = host.getBoundingClientRect();
    if (hostBox.width !== 0) return null;
    try {
      if (typeof EditContext !== 'function' || !(host.editContext instanceof EditContext)) return null;
    } catch (_) { return null; }

    // An owner must be on this host's own ancestor chain, never in another shadow tree or editor.
    let owner = host.parentElement;
    while (owner && owner.getAttribute('role') !== 'code') owner = owner.parentElement;
    if (!owner || owner.getRootNode() !== host.getRootNode()) return null;
    const box = owner.getBoundingClientRect();
    if (![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) return null;

    // Readonly and disabled describe permission, not whether this editor is drawn on screen.
    for (let node = host; node;) {
      if (node.hidden || node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') return null;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
        || style.opacity === '0' || style.contentVisibility === 'hidden') return null;
      const root = node.getRootNode();
      node = node.parentElement || root.host || null;
    }
    return owner;
  };
`;
