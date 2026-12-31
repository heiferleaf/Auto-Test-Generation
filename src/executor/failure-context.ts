import type { Locator, StepTarget } from '../types/step';
import type { RunResult } from '../types/run';

/** Internal execution evidence; it is not part of the script or wire result. */
export type FailureSubject = Readonly<{
  stepId: string;
  phase: 'target' | 'action' | 'action-acknowledgement' | 'assertion' | 'wait-condition' | 'observation-timeout' | 'postcondition' | 'branch-condition';
  target?: StepTarget;
  locator?: Readonly<Locator>;
  locatorError?: string;
}>;

const resultSubjects = new WeakMap<RunResult, FailureSubject>();

export { assertionLocator as assertionFailureLocator } from '../types/step';

/** Snapshot the observed failure before progress callbacks can change the caller's script objects. */
export function snapshotFailureSubject(subject: FailureSubject): FailureSubject {
  return Object.freeze({
    ...subject,
    ...(typeof subject.target === 'object' ? { target: Object.freeze({ ...subject.target }) } : {}),
    locator: subject.locator && Object.freeze({ ...subject.locator }),
  });
}

/** Associate this exact local result, so concurrent sessions and reused errors cannot replace it. */
export function retainFailureSubject(result: RunResult, subject: FailureSubject | undefined): RunResult {
  if (subject) resultSubjects.set(result, subject);
  return result;
}

/** Only the owning server process can recover this evidence; JSON keeps its existing keys. */
export function failureSubjectOf(result: RunResult): FailureSubject | undefined {
  return resultSubjects.get(result);
}
