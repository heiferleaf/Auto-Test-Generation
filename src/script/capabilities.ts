import { isLeafStep, type Script } from '../types/step';

/** Features an older executor could silently ignore on an otherwise valid script. */
export const SCRIPT_CAPABILITIES = ['groupExpectation'] as const;
export type ScriptCapability = typeof SCRIPT_CAPABILITIES[number];

export function requiredCapabilities(script: Script): ScriptCapability[] {
  const pending = [...script.steps];
  while (pending.length > 0) {
    const step = pending.pop()!;
    if (isLeafStep(step)) continue;
    if (step.expect) return ['groupExpectation'];
    if (step.children) for (const child of step.children) pending.push(child);
  }
  return [];
}
