import type { Assertion, Locator } from '../types/step';
import type { RunResult } from '../types/run';

/** Internal execution evidence; it is not part of the script or wire result. */
export type FailureSubject = Readonly<{
  stepId: string;
  phase: 'target' | 'action' | 'action-acknowledgement' | 'assertion' | 'wait-condition' | 'postcondition' | 'branch-condition';
  target?: string;
  locator?: Readonly<Locator>;
}>;

const resultSubjects = new WeakMap<RunResult, FailureSubject>();

/** Only an observer that actually reads an element can identify an element as its failure subject. */
export function assertionFailureLocator(assertion: Assertion | undefined): Locator | undefined {
  if (!assertion) return undefined;
  switch (assertion.kind) {
    case 'exists':
    case 'visible':
    case 'textContains':
    case 'elementVisibleInViewport':
    case 'screenshotMatches':
    case 'visionPrompt':
      return assertion.locator;
    case 'titleIs':
    case 'urlMatches':
    case 'expr':
      // These strategies read page state or an expression, even if imported data retains an old locator.
      return undefined;
    default: {
      const unknownKind: never = assertion.kind;
      throw new Error(`未定义断言失败定位策略: ${unknownKind}`);
    }
  }
}

/** Snapshot the observed failure before progress callbacks can change the caller's script objects. */
export function snapshotFailureSubject(subject: FailureSubject): FailureSubject {
  return Object.freeze({
    ...subject,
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
