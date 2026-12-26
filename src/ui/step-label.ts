// 步骤展示文案（UI 展示关注点，与内核语义解耦）。
//
// 为何独立成模块：步骤列表（shell.ts）与控制流图（cfg-view.ts）是**两个同级视图**，
// 都要把 Step 渲染成人话。此前各自维护一份 TYPE_LABEL 与描述函数，
// 属重复真相源（CODEBUDDY.md §4.1 清单 5）：改了一处另一处不跟随，
// 同一步骤在列表与图上显示不一致。故收敛到此处，两个视图共用。

import type { Assertion, AssertionKind, Locator, Step, StepType } from '../types/step';
import { DEFAULT_WAIT_UNTIL_TIMEOUT_MS, isLeafStep, stepAssertion } from '../types/step';
import { DEFAULT_SCREENSHOT_BASELINE } from '../script/baseline-name';
export { stepAssertion } from '../types/step';

/** step.type → 用户友好动词。键类型绑定 StepType，新增步骤类型时编译期提醒补文案。 */
export const TYPE_LABEL: Record<StepType, string> = {
  click: '点击',
  fill: '填充',
  select: '选择',
  selectFile: '选择文件',
  wait: '等待',
  assert: '断言',
  hover: '悬停',
  eval: '执行',
  snapshot: '快照',
  waitUntil: '等待条件',
  repeat: '循环',
};

/** Selector previews keep both ends so the final control stays recognizable. */
export function truncateCss(css: string, max = 40): string {
  if (css.length <= max) return css;
  const keep = Math.max(8, Math.floor((max - 1) / 2));
  return `${css.slice(0, keep)}…${css.slice(-keep)}`;
}

/** Shorten each free-text field separately so an input value cannot hide its target or deadline. */
export function compactLabel(text: string): string {
  if (text.length <= 32) return text;
  // Keep a supplementary character whole when the prefix ends between its two UTF-16 code units.
  return text.slice(0, 31).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

type LabelText = (text: string) => string;

export function describeLocator(loc?: Locator, format: LabelText = compactLabel): string {
  if (!loc) return '';
  const parts: string[] = [];
  const name = loc.name?.trim();
  const text = loc.text?.trim();
  if (loc.role) parts.push(format(loc.role));
  if (name) parts.push(`[${format(name)}]`);
  else if (text) parts.push(`文本"${format(text)}"`);
  else if (loc.testId) parts.push(`[data-testid=${format(loc.testId)}]`);
  else if (loc.css) parts.push(truncateCss(loc.css));
  else if (loc.xpath) parts.push(truncateCss(loc.xpath));
  return parts.join(' ');
}

/** 条件与步骤复用同一摘要，区分整页文本和元素内文本；期望值不做 trim。 */
export function describeAssertion(assertion?: Assertion, format: LabelText = compactLabel): string {
  if (!assertion) return '未设置条件';
  const target = describeLocator(assertion.locator, format);
  const value = assertion.value === undefined ? '（未填写）' : JSON.stringify(format(assertion.value));
  const shotScope = assertion.locator ? `元素 ${target || '未选择元素'}` : '当前视口';
  const baseline = assertion.value === undefined ? `默认基线 ${DEFAULT_SCREENSHOT_BASELINE}` : `基线 ${value}`;
  const labels: Record<AssertionKind, string> = {
    exists: `${target || '未选择元素'} 存在`,
    visible: `${target || '未选择元素'} 可见`,
    textContains: `${target ? `元素 ${target} 内文本` : '整页文本'} 包含 ${value}`,
    titleIs: `窗口标题为 ${value}`,
    urlMatches: `页面地址匹配 ${value}`,
    expr: `表达式成立 ${value}`,
    elementVisibleInViewport: `${target || '未选择元素'} 在视口内可见`,
    visionPrompt: `视觉判定 ${value}`,
    screenshotMatches: `${shotScope}截图匹配${baseline}`,
  };
  const summary = labels[assertion.kind] ?? `未知条件 ${String(assertion.kind)}`;
  return assertion.waitMs ? `${summary} · 检测前等待 ${assertion.waitMs}ms` : summary;
}

/** 节点类型标签以外的正文，避免“等待条件 等待条件”的重复占位。 */
function actionBody(step: Step, format: LabelText): string {
  if (step.type === 'waitUntil') return `${describeAssertion(stepAssertion(step), format)} · 最长 ${step.params?.timeoutMs ?? DEFAULT_WAIT_UNTIL_TIMEOUT_MS}ms`;
  if (step.type === 'assert') return describeAssertion(stepAssertion(step), format);
  if (step.type === 'wait') {
    if (step.params?.key === undefined) return `${step.params?.durationMs ?? 0}ms`;
    return `整页文本出现 ${JSON.stringify(format(step.params.key))} · 最长 ${step.params.durationMs ?? DEFAULT_WAIT_UNTIL_TIMEOUT_MS}ms`;
  }
  const loc = describeLocator(step.locator, format);
  if (step.type === 'fill' && step.params?.value !== undefined) return `${loc} = ${JSON.stringify(format(step.params.value))}`.trim();
  if (step.type === 'selectFile') {
    const files = step.params?.files;
    const target = loc || '未选择文件控件';
    if (!files?.length) return `${target} · 未设置文件`;
    const first = files[0];
    const name = first.slice(Math.max(first.lastIndexOf('/'), first.lastIndexOf('\\')) + 1);
    return `${target} · ${format(name)}${files.length > 1 ? ` 等 ${files.length} 个文件` : ''}`;
  }
  if (step.type === 'select') {
    const value = step.params?.value;
    const option = value ?? step.params?.optionText;
    if (option === undefined) return `${loc} · 未设置选项`.trim();
    return `${loc} · ${value !== undefined ? '实际值' : '显示文字'} ${JSON.stringify(format(option))}`.trim();
  }
  return loc || format(step.control?.name?.trim() || step.id);
}

export function withPostcondition(body: string, expect?: Assertion, format: LabelText = compactLabel): string {
  return expect ? `${body} · 后置校验 ${describeAssertion(expect, format)}` : body;
}

export function describeStepBody(step: Step, format: LabelText = compactLabel): string {
  const body = actionBody(step, format);
  return step.type === 'assert' ? body : withPostcondition(body, step.expect, format);
}

/** 组标题和运行提示展示实际参与决策的条件，避免误读承载组的叶子类型。 */
export function describeDecision(kind: 'if' | 'while', control?: Step['control'], count = control?.loopCount ?? 1): string {
  const named = compactLabel(control?.name?.trim() ?? '');
  if (kind === 'if') return `${named || '选择'} · ${describeAssertion(control?.condition)}`;
  return control?.condition
    ? `${named || '循环'} · 最多 ${count} 次 · ${describeAssertion(control.condition)}`
    : `${named || '循环'} ×${count}`;
}

/**
 * 简短描述（供 CFG 节点这类窄空间使用）：动词 + 定位目标。
 * 无定位信息时回退到 step.id，保证节点上永远有可读文字而非空白。
 */
export function describeStepBrief(step: Step, format: LabelText = compactLabel): string {
  const control = step.control;
  if (control && !isLeafStep(step)) {
    const title = control.kind === 'sequence' ? format(control.name?.trim() || '顺序组') : describeDecision(control.kind, control);
    return withPostcondition(title, step.expect, format);
  }
  const verb = TYPE_LABEL[step.type] ?? step.type;
  return `${verb} ${describeStepBody(step, format)}`;
}

/** Recorded and inserted group names are part of the exported Script. */
export function atomicGroupName(step: Step): string {
  return describeStepBrief(step, text => text);
}
