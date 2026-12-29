// CLI 入口（M1-D）：编排 adapter.connect + runScript，对外返回结构化结果。
// 设计依据：docs/design/design.md §8；失败路径需暴露 failedStepId（§8-5）。

import type { CdpAdapter, ConnectOptions } from './cdp/contracts';
import type { Script } from './types/step';
import type { AssertionContext } from './vision/judge';
import { runScriptWithFailureSubject, type StepProgress } from './executor/executor';
import { assertIdle, SessionBusyError } from './session/activity';
import { insideRootRun, withRootRun } from './session/run-context';
import { validateRunnableScript } from './script/validate';
import { formatExecutionError } from './executor/error-report';
import type { RunResult } from './types/run';
import { retainFailureSubject, type FailureSubject } from './executor/failure-context';

export type CliResult = RunResult;

export type RunCliOpts = {
  adapter: CdpAdapter;
  script: Script;
  /** 可选连接参数；注入已连接的 adapter 时可省略（如测试桩）。 */
  connectOpts?: ConnectOptions;
  /** 可选逐步进度回调（M3-R3），透传给 runScript；仅进程内有效。 */
  onStep?: StepProgress;
  /** 可选「从此处运行」起点（spec §2.7），透传给 runScript。 */
  fromStepId?: string;
  /** 可选宿主注入上下文（如视觉判定函数），透传给 runScript；不传时行为不变。 */
  ctx?: AssertionContext | null;
};

/**
 * 运行一个脚本：先连接已建立/注入的 adapter，再按序执行。
 * - 成功：{ ok: true }
 * - 失败（AssertionError 或任何 Error）：{ ok: false, failedStepId }
 *   failedStepId 来自错误上的 stepId 字段（executor 已为普通 Error 追加 stepId）。
 */
export async function runCli(opts: RunCliOpts): Promise<CliResult> {
  const { adapter, script, connectOpts, onStep, fromStepId, ctx } = opts;

  const nested = insideRootRun(adapter);
  if (!nested) assertIdle(adapter);
  validateRunnableScript(script, fromStepId);
  await adapter.connect(connectOpts);

  return withRootRun(adapter, async () => {
    let failureSubject: FailureSubject | undefined;
    try {
      await runScriptWithFailureSubject(adapter, script, onStep, fromStepId, (subject) => {
        failureSubject = subject;
      }, ctx);
      return { ok: true };
    } catch (err) {
      if (err instanceof SessionBusyError) throw err;
      const stepId = (err as { stepId?: string }).stepId;
      return retainFailureSubject({ ok: false, failedStepId: stepId ?? undefined, error: formatExecutionError(err) }, failureSubject);
    }
  });
}
