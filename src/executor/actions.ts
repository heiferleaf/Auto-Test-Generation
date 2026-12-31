// 动作映射（M1.5）：将 Step 的 type/params 映射到 CdpAdapter 调用。
// 仅承载"调用转发"，不含控制流（控制流在 executor.ts）。
// OCP 重构（M1.5）：以策略注册表取代 switch，新增动作类型只需追加一项，executor 不变。

import type { CdpAdapter } from '../cdp/contracts';
import type { Step, Locator, StepType } from '../types/step';
import { DEFAULT_WAIT_UNTIL_TIMEOUT_MS } from '../types/step';
import { runAssertion } from './assert';
import { pollObservation } from '../util/observation';
import { stepTargetVerifier } from '../session/run-context';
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
    // The renderer owner knows which request can mutate the app after lookup.
    await adapter.eval(step.params?.code ?? '', 'action');
  },
  snapshot: async (adapter, step) => {
    const verify = stepTargetVerifier(adapter);
    if (step.locator === undefined) await adapter.snapshot();
    else {
      if (!adapter.snapshotRegion) throw new Error('当前适配器不支持限定区域的快照');
      const target = typeof step.target === 'string' ? step.target : undefined;
      const locator = step.locator;
      const read = adapter.snapshotRegion.bind(adapter);
      // Reuse the observation deadline. One reply is final, even for an empty region.
      await pollObservation(5000, async () => {
        const nodes = await read(target, locator);
        if (!Array.isArray(nodes)) throw new Error('限定区域的控件清单无效');
        return { passed: true };
      }, (_, _reason, cause) => new Error('读取区域控件清单超时', { cause }));
    }
    // A frame can stay attached and display the same controls for another record.
    if (verify) await verify();
  },
  // A missing condition is an unfinished draft, never a successful timed wait.
  waitUntil: async (adapter, step, ctx) => {
    const assertion = step.params?.assertion;
    const timeout = step.params?.timeoutMs ?? DEFAULT_WAIT_UNTIL_TIMEOUT_MS;
    if (!assertion) {
      throw new Error(`waitUntil 步骤 ${step.id} 缺少 assertion 条件`);
    }
    return pollObservation(timeout,
      () => runAssertion(adapter, assertion, { ...ctx, describeMismatch: true }),
      (rounds, why, cause) => new Error(
        'waitUntil 超时（' + timeout + 'ms，轮询 ' + rounds + ' 次）: ' + assertion.kind +
        '；期望 ' + JSON.stringify(assertion.value ?? null) +
        (cause ? '；' + cause.message : '，最后一次未匹配原因：' + (why ?? '条件未满足')),
        { cause },
      ),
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
