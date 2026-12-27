/** The browser makes the background inert without adding a disabled or inert attribute. */
export const MODAL_BLOCKED = '当前目标被模态对话框遮挡，请先核对弹窗内容并恢复操作界面';

/** Follow slots and shadow hosts as well as normal parent elements. */
export const MODAL_ANCESTORS = String.raw`
  const parent = node => node.assignedSlot || node.parentElement || node.getRootNode().host;
  const owner = node => {
    for (; node; node = parent(node)) {
      if (node.localName === 'dialog' && node.matches(':modal')) return node;
    }
    return null;
  };
`;

/** Renderer-only code. Resolve the live modal once per synchronous observation, never across actions. */
export const MODAL_SCOPE_SOURCE = String.raw`doc => {
  ${MODAL_ANCESTORS}
  const within = (node, dialog) => {
    for (; node; node = parent(node)) if (node === dialog) return true;
    return false;
  };
  const topDialog = page => {
    if (!page.defaultView?.CSS?.supports?.('selector(dialog:modal)')) return null;
    // A document can contain multiple :modal dialogs. DOM order does not give their opening order.
    let active = page.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    // A child window can take focus even when its iframe is behind a newer modal.
    if (active && active !== page.body && active !== page.documentElement && !/^(iframe|frame)$/.test(active.localName)) {
      return owner(active);
    }
    // A backdrop hit can identify a blurred dialog even inside an open shadow tree.
    const hitAt = (x, y) => {
      let hit = page.elementFromPoint(x, y);
      while (hit?.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      return hit;
    };
    const hit = hitAt(0, 0);
    if (hit && hit !== page.documentElement) return owner(hit);
    // A pointer-transparent backdrop leaves only the document element at the viewport corner.
    // Never pick a lower dialog just because its shadow-root peer was absent from a light DOM query.
    const dialogs = [];
    const roots = [page];
    for (const root of roots) {
      dialogs.push(...root.querySelectorAll('dialog:modal'));
      for (const el of root.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
    }
    if (dialogs.length <= 1) return dialogs[0] || null;
    for (const dialog of dialogs) {
      const rect = dialog.getBoundingClientRect();
      const current = owner(hitAt(rect.x + rect.width / 2, rect.y + rect.height / 2));
      if (current) return current;
    }
    return false;
  };
  // The parent document can block an entire same-origin frame, never the other way around.
  let local = topDialog(doc);
  for (let frame = doc.defaultView?.frameElement; frame; frame = frame.ownerDocument.defaultView?.frameElement) {
    const outer = topDialog(frame.ownerDocument);
    if (outer === false || (outer && !within(frame, outer))) {
      local = false;
      break;
    }
  }
  const allows = node => local === null || (local !== false && within(node, local));
  return {
    active: local !== null,
    allows,
    require(node) {
      if (node && !allows(node)) throw new Error('MODAL_BLOCKED: ${MODAL_BLOCKED}');
    }
  };
}`;
