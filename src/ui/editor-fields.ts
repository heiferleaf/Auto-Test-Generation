/** Details fields share the same change tracking across actions, conditions and groups. */
export type EditorField = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

export function fieldChanged(field: EditorField): boolean {
  return field.dataset.edited === 'true' || ('options' in field
    ? !field.selectedOptions[0]?.defaultSelected
    : field.value !== field.defaultValue);
}

function fieldRow(path: string, label: string, field: EditorField): HTMLLabelElement {
  const row = document.createElement('label');
  row.className = 'ui-shell-edit-field';
  const span = document.createElement('span');
  span.textContent = label;
  field.dataset.editField = path;
  row.append(span, field);
  return row;
}

export function editField(path: string, label: string, value: string | undefined,
  options: { field?: HTMLInputElement | HTMLTextAreaElement; placeholder?: string; multiline?: boolean } = {}): HTMLLabelElement {
  const multiline = options.multiline || ['params.value', 'params.optionText', 'assertion.value', 'condition.value'].includes(path)
    || /[\r\n]/.test(value ?? '');
  const input = options.field ?? document.createElement(multiline ? 'textarea' : 'input');
  input.value = value ?? '';
  input.defaultValue = input.value;
  if (value === undefined) {
    input.placeholder = '尚未设置';
    // Typing and deleting all the text explicitly supplies the empty string.
    input.addEventListener('input', () => { input.dataset.edited = 'true'; }, { once: true });
  }
  if (options.placeholder) input.placeholder = options.placeholder;
  return fieldRow(path, label, input);
}

/** Optional limits use an empty field for the engine default. An explicit zero stays zero. */
export function durationField(
  path: 'params.durationMs' | 'params.timeoutMs', label: string, value: number | undefined, optional = false,
): HTMLLabelElement {
  const field = document.createElement('input');
  field.type = 'number';
  field.step = 'any';
  field.min = '0';
  field.required = !optional;
  return editField(path, label, value === undefined ? '' : String(value), { field });
}

export function editSelect<T extends string>(path: string, label: string,
  options: readonly { value: T; label: string }[], current: T, onChange?: (value: T) => void): HTMLLabelElement {
  const select = document.createElement('select');
  for (const option of options) {
    const item = document.createElement('option');
    item.value = option.value;
    item.textContent = option.label;
    item.defaultSelected = option.value === current;
    select.appendChild(item);
  }
  if (onChange) select.addEventListener('change', () => {
    const option = options[select.selectedIndex];
    if (option) onChange(option.value);
  });
  return fieldRow(path, label, select);
}
