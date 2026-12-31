// Shared browser/Node preflight: preserve editable drafts, reject invalid execution before any effect.
import { SCRIPT_SCHEMAS, STEP_TYPES, STEP_SOURCES, CONTROL_KINDS, ASSERTION_KINDS, isDurationMs, isLeafStep, isLoopCount, stepAssertion, validTextLocator } from '../types/step';
import { isValidBaselineName } from './baseline-name';
import type { Script, Step, Assertion, Locator } from '../types/step';

/** 合法步骤类型清单（报错与 MCP 工具描述共用）。 */
export const STEP_TYPE_LIST = STEP_TYPES.join('/');

/**
 * 从 Playwright 迁移过来的 Agent 会把 Playwright 的方法名当步骤类型写（press/type/dblclick…）。
 * 只回一句"不是已知步骤类型"不够用：它不知道该换成什么，只能随机重试，来回几轮。
 * 故按实际值给一条有针对性的替换建议。key 一律小写，匹配时再 lower。
 */
const PLAYWRIGHT_TYPE_HINTS: Readonly<Record<string, string>> = {
  press: '键盘按键请在 eval 步骤的 params.code 里调用 evaluate，或在 fill 步骤的 params.value 里直接给最终值',
  type: '逐字输入本平台不支持，请在 fill 步骤的 params.value 里直接给最终值',
  check: '勾选请用 click 步骤点击该控件',
  uncheck: '取消勾选请用 click 步骤点击该控件',
  dblclick: '双击请用 click 步骤（确需双击语义时用 eval 步骤派发 dblclick 事件）',
  tap: '触屏轻点请用 click 步骤',
  selectoption: '下拉选择请用 select 步骤（params.optionText 给选项文本）',
  setinputfiles: '选择附件请用 selectFile 步骤，params.files 填测试目录下的相对路径数组',
  goto: '页面导航请用 eval 步骤（如 location.href = ...）',
  reload: '页面刷新请用 eval 步骤（如 location.reload()）',
  goback: '后退请用 eval 步骤（如 history.back()）',
  goforward: '前进请用 eval 步骤（如 history.forward()）',
  waitforselector: '等待元素出现请用 waitUntil 步骤（params.assertion）',
  waitfortimeout: '等待固定时长请用 wait 步骤（params.durationMs）',
  waitforresponse: '等待请求请用 waitUntil 步骤（params.assertion）',
  waitfornavigation: '等待导航请用 waitUntil 步骤（params.assertion）',
  focus: '聚焦请用 click 步骤',
  blur: '失焦请用 eval 步骤',
  screenshot: 'snapshot 步骤读取控件清单。截图请用 page.screenshot 工具',
  innertext: '取文本做断言请用 assert 步骤（expect.kind）',
  textcontent: '取文本做断言请用 assert 步骤（expect.kind）',
  getattribute: '取属性做断言请用 assert 步骤（expect.kind）',
  dragto: '拖拽请用 eval 步骤',
};

/**
 * 渲染 `type` 的实际值。直接 `String(v)` 对空串、`{}`、`[]` 会得到空文本或 `[object Object]`，
 * 报错里"实际:"后面一片空白 —— 和它要解决的假绿灯是同一类问题：Agent 看不出自己写错了什么。
 */
function renderTypeValue(v: unknown): string {
  if (typeof v === 'string') return v.trim() === '' ? '<空字符串>' : v.trim();
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (Array.isArray(v)) return '<数组>';
  if (typeof v === 'object') return '<对象>';
  return String(v);
}

export function stepTypeErrorMessage(path: string, actual: unknown): string {
  const shown = renderTypeValue(actual);
  const trimmed = typeof actual === 'string' ? actual.trim() : null;
  // 空串按"缺失"报：Agent 写了 `"type": ""` 时，"不是已知步骤类型（实际: ）"看不出它到底填了什么。
  if (trimmed === '' || actual === undefined || actual === null) {
    return `${path}.type 缺失（实际: ${shown}）；合法值: ${STEP_TYPE_LIST}`;
  }
  const key = trimmed?.toLowerCase() ?? '';
  const hint = Object.hasOwn(PLAYWRIGHT_TYPE_HINTS, key) ? PLAYWRIGHT_TYPE_HINTS[key] : undefined;
  const head = `${path}.type 不是已知步骤类型（实际: ${shown}）；合法值: ${STEP_TYPE_LIST}。`;
  return hint ? `${head}\n本平台没有 ${shown} 步骤；${hint}。` : head;
}

export class ScriptError extends Error {
  constructor(message: string, public readonly stepId?: string) { super(message); this.name = 'ScriptError'; }
}
type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
function fail(path: string, message: string, stepId?: string): never { throw new ScriptError(`script.${path} ${message}`, stepId); }
function nonempty(v: unknown): v is string { return typeof v === 'string' && v.trim().length > 0; }

// Reject malformed bindings even in unvisited branches before any earlier step can write.
function validateStepTarget(value: unknown, path: string, id: string): void {
  if (value === undefined || nonempty(value)) return;
  if (!object(value) || Object.keys(value).some(key => key !== 'frameText' && key !== 'timeoutMs')
      || !nonempty(value.frameText) || /[\n\r\u2028\u2029]/.test(value.frameText)) {
    fail(path, '必须是非空字符串或包含单行业务标识 frameText 的子页目标', id);
  }
  const timeout = value.timeoutMs;
  if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > 60_000)) {
    fail(path + '.timeoutMs', '必须是 1 到 60000 之间的整数毫秒', id);
  }
}

// Drafts can move between hosts. Reject drive names, network paths, streams and directory traversal
// before anything can persist a host path. Existence is checked only by the executing service.
function validateFileReferences(files: unknown, path: string, id: string): void {
  if (!Array.isArray(files) || !files.length) fail(path, `步骤 ${id} 文件列表必须是非空数组`, id);
  for (const [index, file] of files.entries()) {
    if (!nonempty(file) || /[:\x00-\x1f]/.test(file) ||
        file.split(/[\\/]/).some(part => !part.trim() || part === '.' || part === '..')) {
      fail(`${path}[${index}]`, `步骤 ${id} 文件必须使用测试目录下的相对路径，不能包含回退或空路径段`, id);
    }
  }
}
// Never drop a branch supplied outside children. Keep metadata and empty draft placeholders intact.
function checkBranchPlacement(owner: Obj, path: string, stepId: string): void {
  for (const [field, index] of [['thenChildren', 0], ['elseChildren', 1]] as const) {
    const value = owner[field];
    const hasSteps = Array.isArray(value) ? value.length > 0
      : object(value) && ('id' in value || 'type' in value || 'control' in value || 'children' in value);
    if (hasSteps) {
      fail(`${path}.${field}`, `请将分支放在选择步骤的 children[${index}]，多个步骤请组合成顺序组`, stepId);
    }
  }
}

function optionalStrings(v: Obj, keys: string[], path: string, stepId?: string): void {
  for (const key of keys) if (v[key] !== undefined && typeof v[key] !== 'string') fail(`${path}.${key}`, '必须是字符串', stepId);
}
function duration(v: unknown, path: string, stepId?: string): void {
  if (v !== undefined && !isDurationMs(v)) {
    fail(path, '必须是非负有限数值', stepId);
  }
}
function locator(v: unknown, path: string, stepId?: string): void {
  if (!object(v)) fail(path, '必须是 locator 对象', stepId);
  optionalStrings(v, ['role', 'name', 'text', 'testId', 'css', 'xpath'], path, stepId);
  if (v.textExact !== undefined && typeof v.textExact !== 'boolean') fail(`${path}.textExact`, '必须是布尔值', stepId);
}
export function hasLocator(v: Locator | undefined): boolean {
  return !!v && [v.role, v.name, v.text, v.testId, v.css, v.xpath].some(nonempty);
}
function assertion(v: unknown, path: string, stepId?: string): asserts v is Assertion {
  if (!object(v)) fail(path, '必须是断言对象', stepId);
  if (!(ASSERTION_KINDS as readonly unknown[]).includes(v.kind)) fail(`${path}.kind`, `未知断言类型 ${String(v.kind)}`, stepId);
  optionalStrings(v, ['value'], path, stepId);
  duration(v.waitMs, `${path}.waitMs`, stepId);
  if (v.locator !== undefined) locator(v.locator, `${path}.locator`, stepId);
}
function runnableAssertion(a: Assertion | undefined, path: string, stepId?: string): void {
  if (!a) fail(path, '缺少断言条件', stepId);
  if (a.locator !== undefined && !hasLocator(a.locator)) fail(`${path}.locator`, '不能为空', stepId);
  switch (a.kind) {
    case 'exists': case 'visible': case 'elementVisibleInViewport':
      if (!hasLocator(a.locator)) fail(`${path}.locator`, '缺少有效定位', stepId);
      break;
    case 'textContains': case 'expr': case 'urlMatches':
      if (a.kind === 'textContains' && a.locator && !validTextLocator(a.locator)) {
        fail(`${path}.locator`, '包含未知或无效的正文定位条件', stepId);
      }
      if (typeof a.value !== 'string' || a.value.length === 0 || (a.kind === 'expr' && !a.value.trim())) fail(`${path}.value`, '缺少有效期望值', stepId);
      if (a.kind === 'urlMatches') {
        const re = a.value.match(/^\/(.+)\/([a-z]*)$/);
        if (re) try { new RegExp(re[1], re[2]); } catch { fail(`${path}.value`, '正则表达式非法', stepId); }
      }
      break;
    case 'titleIs':
      if (typeof a.value !== 'string') fail(`${path}.value`, '必须显式提供期望标题', stepId);
      break;
    case 'visionPrompt':
      if (!nonempty(a.value)) fail(path + '.value', 'visionPrompt 缺少提示词', stepId);
      break;
    case 'screenshotMatches':
      if (a.value !== undefined && !isValidBaselineName(a.value)) fail(`${path}.value`, '基线名称必须是基线目录内的相对路径', stepId);
      break;
    default: { const neverKind: never = a.kind; throw new Error(`未处理断言 ${neverKind}`); }
  }
}

/** A standalone MCP assertion has the same preconditions as a condition inside a runnable script. */
export function validateRunnableAssertion(value: unknown): asserts value is Assertion {
  assertion(value, 'assertion');
  runnableAssertion(value, 'assertion');
}

/** Check the fields that survive capture and script import using the same rules.
 * An unconfigured fill is still a valid draft. Only replay needs a value. */
export function validateDraftAction(
  s: { type?: unknown; locator?: unknown; expect?: unknown; params?: unknown }, path: string, id: string,
): void {
  if (s.locator !== undefined) locator(s.locator, `${path}.locator`, id);
  if (s.expect !== undefined) assertion(s.expect, `${path}.expect`, id);
  if (s.params !== undefined) {
    if (!object(s.params)) fail(`${path}.params`, '必须是对象', id);
    if (s.type === 'selectFile' && s.params.files !== undefined) {
      validateFileReferences(s.params.files, `${path}.params.files`, id);
    }
    optionalStrings(s.params, ['value', 'optionText', 'key', 'code'], `${path}.params`, id);
    for (const key of ['durationMs', 'timeoutMs']) duration(s.params[key], `${path}.params.${key}`, id);
    if (s.params.assertion !== undefined) assertion(s.params.assertion, `${path}.params.assertion`, id);
  }
}

/** Structural import validation keeps unknown extension fields and incomplete editable conditions. */
export function validateScript(v: unknown): Script {
  if (!object(v)) fail('', '必须是 script 对象');
  if (!Array.isArray(v.steps)) fail('steps', '必须是数组');
  const issues: ScriptError[] = [];
  const ids = new Set<string>();
  const stack: { value: unknown; path: string; parentId?: string }[] = v.steps.map((value, i) => ({ value, path: `steps[${i}]` })).reverse();
  while (stack.length) {
    const { value: s, path, parentId } = stack.pop()!;
    // Traverse every sibling and report the first invalid field per step. Enqueue children
    // only after checking the unique id, so a cyclic object cannot grow the stack forever.
    try {
      if (!object(s)) fail(path, `必须是 step 对象${parentId ? `（父步骤 ${parentId}）` : ''}`, parentId);
      if (!nonempty(s.id)) fail(`${path}.id`, '必须是非空字符串');
      const id = s.id;
      if (ids.has(id)) fail(`${path}.id`, `重复 id ${id}`, id);
      ids.add(id);
      // Keep the parent id alongside the path so a malformed child can still be located.
      if (s.children !== undefined) {
        if (!Array.isArray(s.children)) fail(`${path}.children`, '必须是数组', id);
        for (let i = s.children.length - 1; i >= 0; i--) stack.push({ value: s.children[i], path: `${path}.children[${i}]`, parentId: id });
      }
      if (!(STEP_TYPES as readonly unknown[]).includes(s.type)) {
        throw new ScriptError(stepTypeErrorMessage('script.' + path, s.type), id);
      }
      if (s.control !== undefined) {
        if (!object(s.control)) fail(`${path}.control`, '必须是对象', id);
        if (!(CONTROL_KINDS as readonly unknown[]).includes(s.control.kind)) fail(`${path}.control.kind`, '未知控制流类型 ' + String(s.control.kind) + '，合法值 ' + CONTROL_KINDS.join(' / '), id);
        if (s.control.kind === 'if') {
          checkBranchPlacement(s, path, id);
          checkBranchPlacement(s.control, `${path}.control`, id);
        }
        optionalStrings(s.control, ['name'], `${path}.control`, id);
        if (s.control.loopCount !== undefined && !isLoopCount(s.control.loopCount)) {
          fail(`${path}.control.loopCount`, '循环次数必须是非负安全整数', id);
        }
        if (s.control.condition !== undefined) assertion(s.control.condition, `${path}.control.condition`, id);
      }
      if (!(STEP_SOURCES as readonly unknown[]).includes(s.source)) fail(`${path}.source`, '未知或缺少步骤来源', id);
      validateStepTarget(s.target, `${path}.target`, id);
      validateDraftAction(s, path, id);
    } catch (error) {
      if (!(error instanceof ScriptError)) throw error;
      issues.push(error);
    }
  }
  if (issues.length) {
    const messages = issues.map(issue => issue.message).join('\n');
    throw new ScriptError('脚本含 ' + issues.length + ' 个非法步骤：\n' + messages, issues[0].stepId);
  }
  if (!(SCRIPT_SCHEMAS as readonly unknown[]).includes(v.schema)) fail('schema', `不匹配，期望 ${SCRIPT_SCHEMAS.join(' / ')}`);
  if (!object(v.app) || !nonempty(v.app.name)) fail('app.name', '必须是非空字符串');
  optionalStrings(v.app, ['version'], 'app');
  optionalStrings(v, ['createdAt', 'note'], '');
  if (v.shots !== undefined) {
    if (!object(v.shots)) fail('shots', '必须是对象');
    for (const [key, value] of Object.entries(v.shots)) if (typeof value !== 'string') fail(`shots[${key}]`, '必须是字符串');
  }
  return v as Script;
}

/** Entire-tree preflight is shared by CLI, WS and the executor; no action has been dispatched yet. */
export function validateRunnableScript(v: unknown, fromStepId?: string): Script {
  const script = validateScript(v);
  validateExecutionFields(script, fromStepId);
  return script;
}

/** A decoded draft has already passed validateScript. Check all routes without opening the application. */
export function validateExecutionFields(script: Script, fromStepId?: string): void {
  let found = fromStepId === undefined;
  const stack = script.steps.map((step, i) => ({ step, path: `steps[${i}]` })).reverse();
  while (stack.length) {
    const { step: s, path } = stack.pop()!;
    if (s.id === fromStepId) found = true;
    if (s.children && !s.control) fail(`${path}.children`, '存在子步骤时必须指定 control', s.id);
    if (s.expect) runnableAssertion(s.expect, `${path}.expect`, s.id);
    if (s.control?.kind === 'if') {
      runnableAssertion(s.control.condition, `${path}.control.condition`, s.id);
      if ((s.children?.length ?? 0) > 2) fail(`${path}.children`, '选择组至多包含 True / Else 两枝', s.id);
    } else if (s.control?.kind === 'while' && s.control.condition !== undefined) {
      runnableAssertion(s.control.condition, `${path}.control.condition`, s.id);
    }
    if (isLeafStep(s)) {
      const p = s.params;
      if (s.type === 'assert' || s.type === 'waitUntil') {
        const check = stepAssertion(s);
        if (check?.kind === 'textContains' && check.locator === undefined &&
            (s.locator !== undefined || (p && Object.hasOwn(p, 'locator')))) {
          const field = s.type === 'assert' && s.expect ? 'expect.locator' : 'params.assertion.locator';
          fail(`${path}.${field}`, `步骤 ${s.id} 请将文字检查范围移入 ${field}。检查整页时请移除外层定位`, s.id);
        }
      }
      switch (s.type) {
        case 'click': case 'fill': case 'select': case 'selectFile': case 'hover':
          if (s.type === 'selectFile' && !p?.files?.length) fail(`${path}.params.files`, `步骤 ${s.id} 缺少测试文件`, s.id);
          if (!hasLocator(s.locator)) {
            const hint = p && Object.hasOwn(p, 'locator')
              ? '请把 params.locator 移到步骤的 locator 字段，与 params 并列'
              : '缺少有效定位';
            fail(`${path}.locator`, hint, s.id);
          }
          if (s.type === 'fill' && p?.value === undefined) {
            fail(`${path}.params.value`, `步骤 ${s.id} 必须显式提供输入值，空串表示清空`, s.id);
          }
          if (s.type === 'select' && !validTextLocator(s.locator!)) fail(`${path}.locator`, '下拉框定位条件无效', s.id);
          if (s.type === 'select' && p?.optionText === undefined && p?.value === undefined) fail(`${path}.params.optionText`, '缺少选项值', s.id);
          break;
        case 'wait':
          if (p?.key === '') fail(`${path}.params.key`, '等待出现的文本不能为空', s.id);
          if (p?.durationMs === undefined && p?.key === undefined) fail(`${path}.params`, 'wait 需要 durationMs 或 key 文本', s.id);
          break;
        case 'waitUntil': runnableAssertion(p?.assertion, `${path}.params.assertion`, s.id); break;
        case 'assert': runnableAssertion(s.expect ?? p?.assertion, `${path}.assertion`, s.id); break;
        case 'eval': if (!nonempty(p?.code)) fail(`${path}.params.code`, '缺少执行代码', s.id); break;
        case 'snapshot':
          if (p && Object.hasOwn(p, 'locator')) fail(`${path}.params.locator`, '请把定位移到步骤的 locator 字段，与 params 并列', s.id);
          if (s.locator !== undefined && !validTextLocator(s.locator)) fail(`${path}.locator`, '快照区域定位条件无效', s.id);
          break;
        case 'repeat': fail(path, 'repeat 必须是 while 控制组', s.id);
        default: { const neverType: never = s.type; throw new Error(`未处理步骤 ${neverType}`); }
      }
    }
    for (let i = (s.children?.length ?? 0) - 1; i >= 0; i--) stack.push({ step: s.children![i], path: `${path}.children[${i}]` });
  }
  if (!found) fail('fromStepId', `未找到起点 ${fromStepId}`);
}
