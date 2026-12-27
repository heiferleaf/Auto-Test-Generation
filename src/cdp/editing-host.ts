/** Serialized into the renderer. Evidence and dispatch must follow the same
 * label association, editable ancestor and EditContext host. No module captures. */
export function editingHost(node: Element, index: number) {
  let current: HTMLElement | null = node as HTMLElement;
  const blocked = !!current.closest('[aria-hidden="true"], [inert]');
  let depth = 0;
  while (current) {
    const context = (current as HTMLElement & { editContext?: { text: string; updateSelection?: unknown } }).editContext;
    if (context && typeof context.text === 'string' && typeof context.updateSelection === 'function') {
      const owner = current.parentElement?.closest<HTMLElement>('[role="code" i]') ?? null;
      return { host: current, context, owner, index, depth, kind: 'edit-context' as const, blocked,
        zeroWidth: current.getBoundingClientRect().width === 0 };
    }
    const tag = current.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return { host: current, index, depth, kind: 'native' as const, blocked, zeroWidth: false };
    // Playwright fills an associated input when the locator names its label.
    const control = tag === 'LABEL' ? (current as HTMLLabelElement).control : null;
    if (control?.tagName === 'INPUT' || control?.tagName === 'TEXTAREA') return { host: control, index, depth, kind: 'native' as const, blocked, zeroWidth: false };
    // Ascend through editable descendants. An ancestor's EditContext takes priority.
    if (current.isContentEditable && !current.parentElement?.isContentEditable) {
      return { host: current, index, depth, kind: 'native' as const, blocked, zeroWidth: false };
    }
    current = current.parentElement;
    depth++;
  }
  return null;
}

export const EDITING_HOST_SOURCE = `(${editingHost.toString()})`;
