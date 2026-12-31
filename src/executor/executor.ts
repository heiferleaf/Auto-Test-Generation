// 步骤执行器（M1-C）：按 Script.steps 顺序驱动 CdpAdapter 执行操作与断言。
// 设计依据：docs/design/design.md §6；错误需带 stepId，便于 CLI 输出结构化错误（§8-5）。

import type { CdpAdapter } from '../cdp/contracts';
import { ClickTargetError, UnconfirmedActionError } from '../cdp/action-outcome';
import { UnansweredObservation } from '../util/observation';
import type { Assertion, Script, Step, Locator } from '../types/step';
import { isLeafStep, isPureTimer, needsOriginalScene } from '../types/step';
import { runAssertion, runControlCondition, AssertionError } from './assert';
import { invokeAction } from './actions';
import { StepExecutionError } from './error-report';
import { prepareScriptFiles } from './script-files';
import type { AssertionContext } from '../vision/judge';
import { currentRunTarget, enterScript, withStepAttempt, withStepTarget } from '../session/run-context';
import { ScriptError } from '../script/validate';
import { requiredCapabilities } from '../script/capabilities';
import { assertionFailureLocator, snapshotFailureSubject, type FailureSubject } from './failure-context';

/**
 * 逐步进度回调（M3-R3）：叶子步骤开始/结束时上报，供 UI 实时回显与高亮跟随。
 *
 * 为何放在执行器而非 UI 侧传函数给内核：`UiKernel` 会被 WsKernel 跨 WebSocket 实现，
 * 函数无法 JSON 序列化（真机上回调必然丢失）。故进度源必须在 Node 进程内产生，
 * 再由 bridge-server 经单向推送通道下发给浏览器端。
 * 等待异步上报完成，特别是 running 事件的高亮截图必须先于目标操作。
 */
export type StepProgress = (stepId: string, status: 'running' | 'pass' | 'fail', decision?: boolean) => unknown;

/** Check before a CLI connection and again after asynchronous preparation. */
export function assertAdapterCapabilities(adapter: CdpAdapter, script: Script): void {
  if (typeof adapter.snapshotRegion !== 'function' && requiredCapabilities(script).includes('snapshotRegion')) {
    throw new ScriptError('当前适配器不支持限定区域的快照，未执行脚本');
  }
}

/**
 * 执行整个脚本：对每条顶层 step 调递归 runNode。
 * @param onStep 可选进度回调；不传则行为与 R3 之前完全一致（向后兼容）。
 * @param fromStepId 可选「从此处运行」起点（spec §2.7）：按前序跳过该步之前的所有步骤，
 *   从该步（含其子树）起继续执行其后所有兄弟。未传时从头执行（向后兼容）。
 *   起点之前跳过无关子树。起点所依赖的条件仍按实际求值结果报告。
 *   起点不存在或因条件分支未到达时明确失败，不能把空执行当作成功。
 */
export async function runScript(
  adapter: CdpAdapter,
  script: Script,
  onStep?: StepProgress,
  fromStepId?: string,
  ctx?: AssertionContext | null,
): Promise<void> {
  return runScriptWithFailureSubject(adapter, script, onStep, fromStepId, undefined, ctx);
}

type ExecutionState = {
  started: boolean;
  fromStepId?: string;
  startPath?: Set<Step>;
  onFailure?: (subject: FailureSubject) => void;
  failureReported: boolean;
  explicitTargetSelected?: boolean;
  ctx: AssertionContext | null;
  files: ReadonlyMap<string, readonly string[]>;
};

/** Internal CLI entry: retain the actual failing phase without changing public errors or JSON. */
export async function runScriptWithFailureSubject(
  adapter: CdpAdapter,
  script: Script,
  onStep?: StepProgress,
  fromStepId?: string,
  onFailure?: (subject: FailureSubject) => void,
  ctx?: AssertionContext | null,
): Promise<void> {
  return enterScript(adapter, script, fromStepId, async () => {
    assertAdapterCapabilities(adapter, script);
    const files = await prepareScriptFiles(script, typeof adapter.selectFile === 'function');
    // 进度上报是辅助能力：订阅方回调抛错不得中断脚本执行。
    const report: StepProgress = onStep
      ? async (...args) => {
          try {
            await onStep(...args);
          } catch (err) {
            console.warn('[executor] 进度回调抛错（已忽略）:', err instanceof Error ? err.message : err);
          }
        }
      : () => {};
    // started：未指定 fromStepId 时一开始就执行；指定后等到前序命中该 id 才开始。
    const state: ExecutionState = {
      started: fromStepId === undefined, fromStepId, onFailure, failureReported: false, ctx: ctx ?? null, files,
      startPath: fromStepId === undefined ? undefined : ancestorsOf(script.steps, fromStepId),
    };
    for (const step of script.steps) {
      await runNode(adapter, step, report, state);
    }
    if (!state.started) throw new ScriptError(`fromStepId ${fromStepId} 未到达（分支未选择或循环未进入）`);
  });
}

/**
 * 递归执行单个步骤节点（M3-R0 CFG）。
 * - 控制流节点（sequence/if/while）按结构调度 children；
 * - 叶子节点复用 runStep（selectTarget + 断言/动作分发）。
 */
/**
 * 校验并返回控制流节点的子步骤（双保险）。
 *
 * 桥边界（bridge-server.assertRunnableScript）已递归校验，但脚本还可能经
 * CLI 文件导入 / 未来 MCP Tool 进入。若 children 混入 null，直接递归会抛
 * "Cannot read properties of null (reading 'control')" —— 该错误不带 stepId，
 * 被 runCli 吞成 failedStepId:undefined，UI 只能显示"(未知)"，根因被掩盖。
 * 故此处抛出带父节点 id 的明确错误。
 */
function childrenOf(node: Step): Step[] {
  const children = node.children ?? [];
  for (let i = 0; i < children.length; i++) {
    if (children[i] == null) {
      throw new Error(`step ${node.id} 的 children[${i}] 为空，脚本数据非法`);
    }
  }
  return children;
}

async function runNode(adapter: CdpAdapter, node: Step, onStep: StepProgress, state: ExecutionState): Promise<void> {
  if (!state.started) {
    if (node.id === state.fromStepId) state.started = true;
    else if (!state.startPath?.has(node)) return;
  }

  const ctrl = node.control;
  // 叶子，或「原子顺序组」（spec §2.5：一步默认就是一个组，control.sequence 且无 children）：
  // 节点自身仍是可执行动作，不能当成空 sequence 跳过，否则录制步全部不跑。
  if (isLeafStep(node)) {
    const runLeaf = async () => {
      await onStep(node.id, 'running');
      try {
        await withStepTarget(adapter, node.target, !isPureTimer(node), async () => {
          await runStep(adapter, node, state);
          await onStep(node.id, 'pass');
        });
      } catch (err) {
        // A binding failure happens before runStep can report its own action/condition phase.
        recordFailure(state, node, 'target');
        await onStep(node.id, 'fail');
        throw withStepContext(err, node.id);
      }
    };
    return needsOriginalScene(node) ? withStepAttempt(adapter, runLeaf) : runLeaf();
  }
  if (!ctrl) return;
  switch (ctrl.kind) {
    case 'sequence':
      for (const child of childrenOf(node)) {
        await runNode(adapter, child, onStep, state);
      }
      break;
    case 'if': {
      const passed = await observeGroup(adapter, node, onStep, state, 'branch-condition');
      const chosen = childrenOf(node)[passed ? 0 : 1];
      if (chosen) await runNode(adapter, chosen, onStep, state);
      break;
    }
    case 'while': {
      const count = ctrl.loopCount ?? 1;
      const children = childrenOf(node);
      // An empty fixed loop has no observable work. A condition still needs each real read.
      if (!ctrl.condition && children.length === 0) break;
      // 起点在循环体内时，首轮仍需判断条件，命中起点后每轮执行整个循环体。
      for (let i = 0; i < count; i++) {
        if (ctrl.condition && !await observeGroup(adapter, node, onStep, state, 'branch-condition')) break;
        for (const child of children) {
          await runNode(adapter, child, onStep, state);
        }
      }
      break;
    }
  }

  // Only a normally completed group whose run actually began can assert its outcome.
  if (node.expect && state.started) await observeGroup(adapter, node, onStep, state, 'postcondition');
}

async function selectScriptTarget(adapter: CdpAdapter, node: Step, state: ExecutionState): Promise<void> {
  if (typeof node.target === 'string') {
    await adapter.selectTarget(node.target);
    state.explicitTargetSelected = true;
  } else if (node.target === undefined && node.type === 'snapshot' && node.locator && isLeafStep(node) && !currentRunTarget(adapter)) {
    // Cursor-only adapters do not have the executor's immutable renderer binding.
    const main = adapter.listTargets().filter(target => target.isMain);
    if (main.length !== 1) throw new Error('无法确认区域快照的默认界面');
    await adapter.selectTarget(main[0].id);
  } else if (node.target === undefined && !isLeafStep(node) && state.explicitTargetSelected && !currentRunTarget(adapter)) {
    // A legacy adapter with just a mutable cursor cannot recover the original page.
    throw new Error('当前适配器无法确认组的默认界面，不能沿用上一个显式目标');
  }
}

/** A decision chooses a path. An unmet outcome stops the run without re-entering it. */
async function observeGroup(
  adapter: CdpAdapter, node: Step, onStep: StepProgress, state: ExecutionState,
  kind: 'branch-condition' | 'postcondition',
): Promise<boolean> {
  await onStep(node.id, 'running');
  const condition = kind === 'postcondition' ? node.expect : node.control?.condition;
  let phase: FailureSubject['phase'] = 'target';
  try {
    return await withStepTarget(adapter, node.target, true, async () => {
      await selectScriptTarget(adapter, node, state);
      phase = kind;
      if (!condition) throw new Error('缺少判断条件');
      if (kind === 'postcondition') {
        await checkExpectation(adapter, node.id, condition, state);
        await onStep(node.id, 'pass');
        return true;
      }
      const result = await runControlCondition(adapter, condition, state.ctx);
      await onStep(node.id, 'pass', result.passed);
      return result.passed;
    });
  } catch (err) {
    recordFailure(state, node, phase, phase === 'target' ? undefined : assertionFailureLocator(condition));
    await onStep(node.id, 'fail');
    throw withStepContext(err, node.id);
  }
}

/** 一次深度优先查找保留祖先，避免每层都重新扫描整棵子树。 */
function ancestorsOf(steps: Step[], id: string): Set<Step> {
  const stack = [{ steps, next: 0 }];
  const path = new Set<Step>();
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.next === frame.steps.length) {
      stack.pop();
      const parent = stack[stack.length - 1];
      if (parent) path.delete(parent.steps[parent.next - 1]);
      continue;
    }
    const step = frame.steps[frame.next++];
    if (step.id === id) break;
    if (step.children?.length) {
      path.add(step);
      stack.push({ steps: step.children, next: 0 });
    }
  }
  return path;
}

/** Standalone assertions and action postconditions share the same judge and failure details. */
async function checkExpectation(adapter: CdpAdapter, id: string, assertion: Assertion, state: ExecutionState): Promise<void> {
  const context = assertion.kind === 'textContains' ? { ...state.ctx, describeMismatch: true } : state.ctx;
  const result = await runAssertion(adapter, assertion, context);
  if (!result.passed) {
    const why = result.reason ? `（${result.reason}）` : '';
    throw new AssertionError(id, `断言失败 @ step ${id}: ${assertion.kind}${why}`);
  }
}

async function runStep(adapter: CdpAdapter, step: Step, state: ExecutionState): Promise<void> {
  let phase: FailureSubject['phase'] = 'target';
  let locator: Locator | undefined;
  try {
    // Target selection is part of the step, so a disappeared target retains the same failure id.
    await selectScriptTarget(adapter, step, state);

    if (step.type === 'assert') {
      const assertion = step.expect ?? step.params?.assertion;
      phase = 'assertion';
      locator = assertionFailureLocator(assertion);
      if (!assertion) {
        throw new AssertionError(step.id, `步骤 ${step.id} 缺少断言内容`);
      }
      await checkExpectation(adapter, step.id, assertion, state);
      return;
    }

    // Dispatch once before observing the result. A failing postcondition must never resubmit an action.
    phase = step.type === 'waitUntil' ? 'wait-condition' : 'action';
    locator = step.type === 'waitUntil' ? assertionFailureLocator(step.params?.assertion) : step.locator;
    await invokeAction(adapter, step as Step & { type: Exclude<Step['type'], 'assert'> }, state.ctx, state.files.get(step.id));
    if (step.expect) {
      phase = 'postcondition';
      locator = assertionFailureLocator(step.expect);
      await checkExpectation(adapter, step.id, step.expect, state);
    }
  } catch (err) {
    if (err instanceof UnconfirmedActionError) phase = 'action-acknowledgement';
    if (err instanceof UnansweredObservation || (err instanceof Error && err.cause instanceof UnansweredObservation)) {
      phase = 'observation-timeout';
    }
    recordFailure(state, step, phase, locator,
      err instanceof ClickTargetError ? err.message : undefined);
    throw withStepContext(err, step.id);
  }
}

/** The first failure is the innermost executed one; surrounding groups cannot replace its object. */
function recordFailure(state: ExecutionState, step: Step, phase: FailureSubject['phase'], locator?: Locator, locatorError?: string): void {
  if (state.failureReported) return;
  state.failureReported = true;
  try {
    state.onFailure?.(snapshotFailureSubject({ stepId: step.id, phase, target: step.target, locator,
      ...(locatorError ? { locatorError } : {}) }));
  } catch (error) {
    // Diagnostic consumers must not change the original execution error or cause chain.
    console.warn('[executor] 失败主题回调抛错（已忽略）:', error instanceof Error ? error.message : error);
  }
}

/** Preserve the innermost failing step instead of replacing it with a surrounding branch id. */
function withStepContext(error: unknown, stepId: string): Error {
  if (error instanceof Error && typeof (error as { stepId?: unknown }).stepId === 'string') return error;
  const message = error instanceof Error ? error.message : String(error);
  return new StepExecutionError(stepId, message, error);
}

export { AssertionError };
