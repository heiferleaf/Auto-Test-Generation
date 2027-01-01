import { isLeafStep, type Step, type StepType } from '../types/step';
import { PICK_ACTIONS, type PickAction } from '../types/pick';

const actionLabels: Record<PickAction, string> = {
  click: '点击', fill: '输入或清空', select: '下拉选择', hover: '悬停', selectFile: '选择文件',
};
const actions = PICK_ACTIONS.map(type => ({ type, label: actionLabels[type] }));

const checks = [
  { type: 'wait', label: '等待时间' },
  { type: 'waitUntil', label: '等待元素出现' },
  { type: 'assert', label: '断言' },
] as const satisfies readonly { type: StepType; label: string }[];

export type ActionStep = Step & { type: typeof actions[number]['type'] };

export function isActionKind(type: string | undefined): boolean {
  return actions.some(item => item.type === type);
}

export function isCheckStep(step: Step): boolean {
  return isLeafStep(step) && checks.some(check => step.type === check.type);
}

export function isActionStep(step: Step): step is ActionStep {
  return isLeafStep(step) && isActionKind(step.type);
}

/** A single target applies to the operation, group condition and postcondition together. */
export function sharesPickTarget(step: Step, pickingCondition: boolean): boolean {
  if (!step.expect) return false;
  if (!isLeafStep(step)) return pickingCondition || !!step.control?.condition;
  return isActionStep(step) || step.type === 'waitUntil'
    || (step.type === 'wait' && step.params?.key !== undefined);
}

export function manualStep(kind: string, id: string): Step | undefined {
  const item = [...actions, ...checks].find(option => option.type === kind);
  if (!item) return;
  const type = item.type;
  const step: Step = { id, type, source: 'manual' };
  if (type === 'wait') step.params = { durationMs: 1000 };
  if (type === 'waitUntil') step.params = { assertion: { kind: 'visible' }, timeoutMs: 5000 };
  if (type === 'assert') step.params = { assertion: { kind: 'visible' } };
  return step;
}

export function insertMenu(placement: string | undefined, atEnd: boolean, onPosition: (end: boolean) => void): HTMLElement {
  const menu = document.createElement('div');
  menu.className = 'ui-shell-insert-menu';
  menu.dataset.insertMenu = 'true';
  const position = document.createElement('label');
  position.className = 'ui-shell-edit-field';
  position.textContent = '插入位置';
  const select = document.createElement('select');
  select.dataset.insertPosition = 'true';
  if (placement) {
    const option = document.createElement('option');
    option.value = 'selected';
    option.textContent = placement;
    select.appendChild(option);
  }
  const end = document.createElement('option');
  end.value = 'end';
  end.textContent = '脚本末尾';
  select.appendChild(end);
  select.value = atEnd || !placement ? 'end' : 'selected';
  select.addEventListener('change', () => onPosition(select.value === 'end'));
  position.appendChild(select);
  menu.appendChild(position);
  for (const items of [actions, checks]) {
    const group = document.createElement('div');
    group.className = 'ui-shell-insert-options';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', items === actions ? '软件操作' : '等待与检查');
    for (const item of items) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ui-shell-insert-item';
      button.textContent = item.label;
      button.dataset.action = 'insert-type';
      button.dataset.insertType = item.type;
      group.appendChild(button);
    }
    menu.appendChild(group);
  }
  const tip = document.createElement('div');
  tip.className = 'ui-shell-insert-off';
  tip.textContent = '选中步骤后可设置分支或循环';
  menu.appendChild(tip);
  return menu;
}
