import { readFileSync } from 'node:fs';
import { assertionFailureLocator } from '../../../../src/executor/failure-context';
import { hasLocator, validateScript } from '../../../../src/script/validate';
import { isLeafStep, stepAssertion, type Assertion, type Locator, type Step } from '../../../../src/types/step';

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function quote(value: string): string {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function objectDescription(locator: Locator | undefined, fallback: string): string {
  if (!hasLocator(locator)) return `对象=${fallback}`;
  const keys = (['role', 'name', 'text', 'testId', 'css', 'xpath'] as const).filter(key => locator?.[key]?.trim());
  const role = locator?.role;
  const label = role && /^[a-z][a-z0-9-]*$/i.test(role) ? role : '元素';
  return `对象=${label} | 定位=${keys.join('+')}`;
}

function conditionDescription(condition: Assertion | undefined): string {
  if (!condition) return '条件=待配置';
  // Only element-reading assertions use a locator; old drafts can carry an unrelated action locator.
  const locator = assertionFailureLocator(condition);
  const needsElement = ['exists', 'visible', 'elementVisibleInViewport'].includes(condition.kind);
  return `条件=${condition.kind} | ${objectDescription(locator, needsElement ? '待定位' : '整页')}`;
}

function describeOperations(step: Step): string[] {
  if (!isLeafStep(step)) {
    const control = step.control;
    const group = control?.kind === 'if' || (control?.kind === 'while' && control.condition)
      ? [conditionDescription(control.condition)] : [];
    if (step.expect) group.push(`后置${conditionDescription(step.expect)}`);
    return group;
  }
  if (step.type === 'assert') return [conditionDescription(stepAssertion(step))];
  const labels: string[] = [];
  if (step.type === 'waitUntil') labels.push(conditionDescription(stepAssertion(step)));
  else if (step.type === 'wait') {
    if (step.params?.key !== undefined) labels.push('条件=等待文本 | 对象=整页');
    else labels.push(step.params?.durationMs === undefined ? '等待方式待配置' : '定时等待');
  }
  else if (['click', 'fill', 'select', 'hover'].includes(step.type)) labels.push(objectDescription(step.locator, '待定位'));
  if (step.expect) labels.push(`后置${conditionDescription(step.expect)}`);
  return labels;
}

function describe(raw: unknown): string {
  const state = isObject(raw) && !('schema' in raw) && 'script' in raw ? raw : undefined;
  if (state && (typeof state.sessionId !== 'string' || !state.sessionId ||
    !Number.isSafeInteger(state.revision) || Number(state.revision) < 0)) {
    throw new Error('工作台会话缺少有效的 sessionId 或 revision');
  }
  const script = validateScript(state ? state.script : raw);
  const lines = [`软件 ${quote(script.app.name)}`];
  if (script.app.version !== undefined) lines.push(`稿件声明版本 ${quote(script.app.version)}`);
  if (state) lines.push(`工作台会话 ${quote(String(state.sessionId))}，修订 ${state.revision}`);

  let progress: Record<string, unknown> = {};
  const run = state?.run;
  if (run !== undefined) {
    if (!isObject(run) || typeof run.id !== 'string' || !run.id ||
      (run.kind !== 'script' && run.kind !== 'probe') ||
      typeof run.status !== 'string' || !['running', 'passed', 'failed', 'unknown'].includes(run.status) || !isObject(run.steps)) {
      throw new Error('工作台运行记录缺少有效的 id、kind、status 或 steps');
    }
    lines.push(`运行 ${quote(run.id)} | ${run.kind} | ${run.status}`);
    if (typeof run.fromStepId === 'string') lines.push(`指定起点 ${quote(run.fromStepId)}`);
    if (run.kind === 'script') {
      progress = run.steps;
      lines.push('进度取自这次运行中该节点的最后一次上报。业务结果和循环实际执行次数需另查。');
    }
    else lines.push('本次探针的进度仅属于该探针。');
  } else lines.push('当前输入没有运行记录。');
  lines.push('');

  function visit(step: Step, depth: number, branch?: string): void {
    const control = step.control;
    let kind: string = step.type;
    if (control && !isLeafStep(step)) {
      kind = control.kind;
      if (control.kind === 'while') {
        kind = `while ${control.condition ? '最多 ' : '×'}${control.loopCount ?? 1}`;
      }
    }
    const columns = [quote(step.id), kind];
    if (branch) columns.push(branch);
    if (control?.name) columns.push(quote(control.name));
    columns.push(step.source, ...describeOperations(step));
    const status = Object.hasOwn(progress, step.id) ? progress[step.id] : undefined;
    const reported = status === 'running' || status === 'pass' || status === 'fail';
    columns.push(`进度=${reported ? status : '无逐步证据'}`);
    lines.push(`${'  '.repeat(depth)}- ${columns.join(' | ')}`);
    for (const [index, child] of (step.children ?? []).entries()) {
      const arm = control?.kind === 'if' ? ['then', 'else'][index] : undefined;
      visit(child, depth + 1, arm);
    }
  }
  for (const step of script.steps) visit(step, 0);
  return lines.join('\n');
}

try {
  if (process.argv.length !== 3) throw new Error('用法：script-outline.ts <脚本或会话 JSON 文件>');
  const input = readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/, '');
  let raw: unknown;
  try { raw = JSON.parse(input); }
  catch { throw new Error('输入文件不是有效的 JSON'); }
  console.log(describe(raw));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
