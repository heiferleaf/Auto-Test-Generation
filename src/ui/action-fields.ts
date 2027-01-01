import { hasLocator, validateDraftAction } from '../script/validate';
import { validTextLocator, type Step } from '../types/step';
import { editField, editSelect, fieldChanged } from './editor-fields';
import { locatorFields, updateClue } from './locator-fields';
import type { ActionStep } from './manual-step';
import { describeLocator } from './step-label';

const choiceModes = [
  { value: 'optionText', label: '显示文字' },
  { value: 'value', label: '实际值' },
] as const;
type Choice = typeof choiceModes[number]['value'];
function actionTarget(step: ActionStep, pick: HTMLButtonElement): HTMLElement {
  const locator = step.locator ?? {};
  const section = document.createElement('div');
  section.className = 'ui-shell-action-target';
  const summary = document.createElement('div');
  summary.className = 'ui-shell-encap';
  summary.dataset.encap = 'true';
  summary.dataset.locatorHuman = 'true';
  summary.textContent = describeLocator(locator) || '点选软件中的对象，或填写下方定位';
  section.append(pick, summary, editField('locator.name', '对象名称', locator.name ?? ''), locatorFields('locator', locator));
  return section;
}

function explicitEmpty(row: HTMLLabelElement, label: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.dataset.action = 'clear-input';
  button.addEventListener('click', () => {
    const input = row.querySelector('textarea')!;
    input.value = '';
    input.dataset.edited = 'true';
    input.dispatchEvent(new input.ownerDocument.defaultView!.Event('input', { bubbles: true }));
    input.focus();
  });
  return button;
}

function textValue(path: string, label: string, value: string | undefined, fill = false): HTMLElement {
  const box = document.createElement('div');
  box.className = 'ui-shell-action-value';
  const row = editField(path, label, value);
  const input = row.querySelector('textarea')!;
  const showEmpty = () => {
    const emptyHint = fill ? '运行时将清空输入框' : '已指定空字符串';
    input.placeholder = fieldChanged(input) || value !== undefined ? emptyHint : '尚未设置';
  };
  showEmpty();
  input.addEventListener('input', showEmpty);
  box.append(row, explicitEmpty(row, fill ? '清空输入' : '使用空字符串'));
  return box;
}

/** One editor session. Mode is UI state, never a field of the saved Step. */
export class ActionFields {
  private mode?: Choice;

  constructor(readonly id: string) {}

  render(area: HTMLElement, step: ActionStep, pick: HTMLButtonElement): void {
    area.appendChild(actionTarget(step, pick));
    if (step.type === 'fill') {
      area.appendChild(textValue('params.value', '输入内容', step.params?.value, true));
    } else if (step.type === 'select') {
      const initial = this.mode ?? (step.params?.value === undefined ? 'optionText' : 'value');
      const valueRow = (mode: Choice, value?: string) =>
        textValue('params.' + mode, mode === 'value' ? '选项实际值' : '选项显示文字', value);
      let row = valueRow(initial, step.params?.[initial]);
      const mode = editSelect('select.mode', '选择方式', choiceModes, initial, next => {
        if (this.mode === next) return;
        this.mode = next;
        mode.querySelector('select')!.dataset.edited = 'true';
        const replacement = valueRow(next);
        row.replaceWith(replacement);
        row = replacement;
      });
      area.append(mode, row);
    } else if (step.type === 'selectFile') {
      area.appendChild(editField('params.files', '测试文件相对路径，每行一个', step.params?.files?.join('\n'), {
        multiline: true, placeholder: '例如 samples/report.pdf',
      }));
    }
  }
}

/** Only changed fields reach here. Clearing a clue removes it, whereas an empty input is an action. */
export function applyActionField(step: Step, patch: Partial<Step>, path: string, value: string): boolean {
  if (path.startsWith('locator.')) {
    patch.locator = updateClue(patch.locator ?? step.locator, path.slice('locator.'.length), value);
    return true;
  }
  if (path !== 'select.mode' && path !== 'params.value' && path !== 'params.optionText' && path !== 'params.files') return false;
  const params = { ...(patch.params ?? step.params) };
  if (step.type === 'select') {
    // A legacy script may contain both. A new choice must not leave value shadowing optionText.
    delete params.optionText;
    delete params.value;
  }
  if (path === 'params.files') params.files = value.split('\n');
  if (path === 'params.value') params.value = value;
  if (path === 'params.optionText') params.optionText = value;
  patch.params = params;
  return true;
}

export function actionError(step: ActionStep, original: Step, inserting: boolean): string | undefined {
  // Imported drafts may be incomplete. A new edit may not turn a configured action into a missing one.
  const locatorOk = step.type === 'select'
    ? !!step.locator && validTextLocator(step.locator) : hasLocator(step.locator);
  if ((inserting || step.locator !== original.locator) && !locatorOk) {
    return '请在软件中点选操作对象，或填写有效的定位信息。';
  }
  if (inserting && step.type === 'fill' && step.params?.value === undefined) {
    return '请输入内容，或选择“清空输入”。';
  }
  if (step.type === 'select' && (inserting || original.params?.value !== undefined || original.params?.optionText !== undefined)
    && step.params?.value === undefined && step.params?.optionText === undefined) {
    return '请填写选项显示文字或实际值。';
  }
  if (step.type === 'selectFile' && (inserting || step.params?.files !== original.params?.files)) {
    if (!step.params?.files?.length) return '请填写测试文件的相对路径。';
    try {
      validateDraftAction(step, 'action', step.id);
    } catch {
      return '请每行填写一个测试目录内的相对文件路径，不能有空行、绝对路径或回退目录。';
    }
  }
}
