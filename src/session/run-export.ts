import { hasShotTarget, isLeafStep, type Script } from '../types/step';
import type { SessionSnapshot } from './shared-state';

export type RunExport = {
  script: Script;
  runId: string;
  capturedStepIds: string[];
  missingStepIds: string[];
  notRunStepIds: string[];
  noTargetStepIds: string[];
};

/** 从同一份会话终态取稿与进度，不改变在线稿中为未执行分支保留的历史图片。 */
export function exportRun(state: SessionSnapshot, runId: string): RunExport {
  const { script, run } = state;
  if (!script || !run || run.kind !== 'script' || run.id !== runId) {
    throw new Error('运行标识与当前脚本运行不匹配，不能导出');
  }
  // 即使已填入运行结果，桥仍可能在等待失败现场。未收尾前不能交付。
  if (state.mode === 'running' || run.status === 'running' || !run.result) {
    throw new Error('当前脚本运行尚无最终结果，不能导出');
  }

  const shots: Record<string, string> = Object.create(null);
  const result: RunExport = {
    script: { ...script, shots }, runId,
    capturedStepIds: [], missingStepIds: [], notRunStepIds: [], noTargetStepIds: [],
  };
  const stack = [...script.steps].reverse();
  while (stack.length) {
    const step = stack.pop()!;
    if (!isLeafStep(step)) {
      const children = step.children ?? [];
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      continue;
    }
    const { id } = step;
    if (!Object.hasOwn(run.steps, id)) {
      result.notRunStepIds.push(id);
    } else if (!hasShotTarget(step)) {
      result.noTargetStepIds.push(id);
    } else {
      // KernelSession 在每次尝试时先撤下原图，仅通过的叶步骤可得到新图。
      const shot = script.shots?.[id];
      if (run.steps[id] === 'pass' && typeof shot === 'string' && shot.trim() && shot !== 'data:image/png;base64,') {
        shots[id] = shot;
        result.capturedStepIds.push(id);
      } else {
        result.missingStepIds.push(id);
      }
    }
  }
  return result;
}
