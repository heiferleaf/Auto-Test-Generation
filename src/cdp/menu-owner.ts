/**
 * A portal can keep the same menu item on screen after switching its trigger.
 * Only a reciprocal ID reference identifies a trigger. A heading that just names
 * a menu is not an action owner. Keep the references in the per-click context.
 */
export const CHECK_MENU_OWNER = String.raw`
  const menuOwner = () => {
    let menu = subject;
    while (menu && !Element.prototype.matches.call(menu, '[role~="menu" i]')) menu = composedParent(menu);
    if (!menu) return;
    const id = attrOf(menu, 'id'), labels = attrOf(menu, 'aria-labelledby');
    if (!id || !labels) return;
    const tree = menu.getRootNode();
    let trigger;
    for (const ref of new Set(labels.trim().split(/\s+/))) {
      const node = tree.getElementById(ref);
      if (!node || !attrOf(node, 'aria-controls')?.split(/\s+/).includes(id)) continue;
      if (trigger) throw new Error('CLICK: 菜单的发起控件存在冲突');
      trigger = node;
    }
    if (!trigger) return;
    const expanded = attrOf(trigger, 'aria-expanded');
    if (expanded === 'false' || !visibleWithStyles(trigger, undefined, true)) {
      throw new Error('CLICK: 原菜单的发起控件已收起或不可见');
    }
    return { menu, trigger, expanded };
  };
  const popup = menuOwner();
  if (context.command && (context.popup?.menu !== popup?.menu ||
      context.popup?.trigger !== popup?.trigger || context.popup?.expanded !== popup?.expanded)) {
    throw new Error('CLICK: 菜单所属的操作对象已变化');
  }
  context.popup = popup;
`;
