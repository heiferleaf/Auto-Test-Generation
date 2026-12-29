import type { SessionSnapshot } from './shared-state';

export const RESUME_CONFLICT = 'RESUME_CONFLICT';

/** A resume request is conditional on the last state this caller actually saw. */
export function resumeCondition({ sessionId, revision }: SessionSnapshot) {
  return { resume: { sessionId, revision } };
}

/** Keep this check synchronous with dispatch. A read on a separate socket cannot reserve a connection. */
export function assertResume(
  request: unknown, options: { port?: number; appPath?: string },
  current: SessionSnapshot, previousPort?: number,
): void {
  const identity = (request as Partial<ReturnType<typeof resumeCondition>> | null)?.resume;
  if (!identity || !current.sessionId || identity.sessionId !== current.sessionId ||
      identity.revision !== current.revision || current.mode !== 'idle' || current.connected ||
      !previousPort || options.port !== previousPort || options.appPath !== undefined) {
    throw new Error(RESUME_CONFLICT);
  }
}
