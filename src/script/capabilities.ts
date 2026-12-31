import { isLeafStep, stepAssertion, type Script, type Step } from '../types/step';

/** Features an older executor could silently ignore on an otherwise valid script. */
export const SCRIPT_CAPABILITIES = ['groupExpectation', 'readExpression', 'snapshotRegion'] as const;
export type ScriptCapability = typeof SCRIPT_CAPABILITIES[number];

export function supportsScript(advertised: unknown, required: readonly ScriptCapability[]): boolean {
  return Array.isArray(advertised) && advertised.every(value => typeof value === 'string')
    && required.every(key => advertised.includes(key));
}

function readsExpression(step: Step): boolean {
  if (step.expect?.kind === 'expr') return true;
  if (isLeafStep(step)) {
    return (step.type === 'assert' || step.type === 'waitUntil') && stepAssertion(step)?.kind === 'expr';
  }
  const control = step.control;
  return (control?.kind === 'if' || control?.kind === 'while') && control.condition?.kind === 'expr';
}

export function requiredCapabilities(script: Script): ScriptCapability[] {
  const required = new Set<ScriptCapability>();
  const pending = [...script.steps];
  while (pending.length > 0 && required.size < SCRIPT_CAPABILITIES.length) {
    const step = pending.pop()!;
    if (readsExpression(step)) required.add('readExpression');
    if (isLeafStep(step)) {
      // Import preserves unfinished drafts. A legacy service would ignore a
      // misplaced scope and run the preceding writes before reading the page.
      if (step.type === 'snapshot' && (step.locator !== undefined ||
          (step.params && Object.hasOwn(step.params, 'locator')))) required.add('snapshotRegion');
      continue;
    }
    if (step.expect) required.add('groupExpectation');
    if (step.children) for (const child of step.children) pending.push(child);
  }
  return [...required];
}
