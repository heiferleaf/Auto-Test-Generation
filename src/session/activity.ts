/** Process-local leases protect every entry that uses the same adapter, including direct execution. */
export type Activity = 'running' | 'recording' | 'picking' | 'connecting' | 'restoring';
const leases = new WeakMap<object, { activity: Activity }>();

export class SessionBusyError extends Error {
  readonly code = 'SESSION_BUSY';
  constructor(activity: Activity) {
    super(`SESSION_BUSY: 当前会话正在 ${activity}，请等待结束后再操作`);
    this.name = 'SessionBusyError';
  }
}

export function assertIdle(owner: object): void {
  const lease = leases.get(owner);
  if (lease) throw new SessionBusyError(lease.activity);
}

export function acquireActivity(owner: object, activity: Activity): () => void {
  assertIdle(owner);
  const lease = { activity };
  leases.set(owner, lease);
  // Release only this lease, never a later operation that happens to share the same owner.
  return () => { if (leases.get(owner) === lease) leases.delete(owner); };
}
