// 动作映射（M1.5）：将 Step 的 type/params 映射到 CdpAdapter 调用。
// 仅承载"调用转发"，不含控制流（控制流在 executor.ts）。
// OCP 重构（M1.5）：以策略注册表取代 switch，新增动作类型只需追加一项，executor 不变。

import { actionReceipt } from '../cdp/action-outcome';
import type { CdpAdapter } from '../cdp/adapter';
import type { Step, Locator, StepType } from '../types/step';
import { DEFAULT_WAIT_UNTIL_TIMEOUT_MS } from '../types/step';
import { runAssertion } from './assert';
import type { AssertionContext } from '../vision/judge';

// 执行宿主提供判定器和预检过的本步文件。它们不写回脚本。
export type ActionHandler = (
  adapter: CdpAdapter,
  step: Step & { type: Exclude<StepType, 'assert'> },
  ctx?: AssertionContext | null,
  files?: readonly string[],
) => Promise<void>;

const noLoc = (loc: Locator | undefined): Locator => {
  if (!loc) throw new Error('该步骤缺少 locator');
  return loc;
};

/** 动作类型 → 处理策略的注册表。扩展新动作只需在此追加一项。 */
export const actionHandlers: Record<Exclude<StepType, 'assert'>, ActionHandler> = {
  click: async (adapter, step) => {
    await adapter.click(noLoc(step.locator));
  },
  fill: async (adapter, step) => {
    await adapter.fill(noLoc(step.locator), step.params?.value ?? '');
  },
  select: async (adapter, step) => {
    const params = step.params ?? {};
    if (params.value !== undefined) await adapter.select(noLoc(step.locator), params.value);
    else await adapter.select(noLoc(step.locator), params.optionText ?? '', { by: 'label' });
  },
  selectFile: async (adapter, step, _ctx, files) => {
    if (!adapter.selectFile || !files?.length) throw new Error(`步骤 ${step.id} 缺少可用的文件选择能力或已检查文件`);
    await adapter.selectFile(noLoc(step.locator), files);
  },
  hover: async (adapter, step) => {
    await adapter.hover(noLoc(step.locator));
  },
  wait: async (adapter, step) => {
    await adapter.wait({ text: step.params?.key, durationMs: step.params?.durationMs });
  },
  eval: async (adapter, step) => {
    // A script expression may mutate the app. Only assertions use the read-only evaluation path.
    await actionReceipt(adapter.eval(step.params?.code ?? ''));
  },
  snapshot: async (adapter) => {
    await adapter.snapshot();
  },
  // A missing condition is an unfinished draft, never a successful timed wait.
  waitUntil: async (adapter, step, ctx) => {
    const assertion = step.params?.assertion;
    const timeout = step.params?.timeoutMs ?? DEFAULT_WAIT_UNTIL_TIMEOUT_MS;
    if (!assertion) {
      throw new Error(`waitUntil 步骤 ${step.id} 缺少 assertion 条件`);
    }
    const deadline = Date.now() + timeout;
    // Leave room to observe short-lived waits before timer scheduling jitter crosses their deadline.
    const pollInterval = Math.min(200, Math.max(1, Math.floor(timeout / 2)));
    let rounds = 0;
    let lastWhy = '';
    const context = { ...ctx, describeMismatch: true };
    do {
      const result = await runAssertion(adapter, assertion, context);
      rounds += 1;
      const remaining = deadline - Date.now();
      // Zero requests a single observation. A positive budget requires confirmation by its deadline.
      if (result.passed && (timeout === 0 || remaining >= 0)) return;
      lastWhy = result.passed ? '断言在时限过后才返回' : result.reason ?? '条件未满足';
      if (remaining <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(pollInterval, remaining)));
    } while (Date.now() <= deadline);
    throw new Error(
      'waitUntil 超时（' + timeout + 'ms，轮询 ' + rounds + ' 次）: ' + assertion.kind +
      '；期望 ' + JSON.stringify(assertion.value ?? null) + '，最后一次未匹配原因：' + lastWhy,
    );
  },
  // repeat 是 while 循环组的表达（带 children），不应作为叶子执行；
  // 若作为叶子到达此处，说明脚本结构非法（缺 children）。
  repeat: async (_adapter, step) => {
    throw new Error(`repeat 步骤 ${step.id} 必须作为循环组（带 children），不应作为叶子执行`);
  },
};

/** 依据 step.type 把操作转发给注册表策略。未知 type 抛错（类型系统兜底）。 */
export async function invokeAction(
  adapter: CdpAdapter,
  step: Step & { type: Exclude<StepType, 'assert'> },
  ctx?: AssertionContext | null,
  files?: readonly string[],
): Promise<void> {
  const handler = actionHandlers[step.type];
  if (!handler) {
    throw new Error(`未知步骤类型: ${step.type}`);
  }
  await handler(adapter, step, ctx ?? null, files);
}
