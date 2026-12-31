/** Process-local leases protect every entry that uses the same adapter, including direct execution. */
export type Activity = 'running' | 'recording' | 'picking' | 'connecting' | 'disconnecting' | 'restoring' | 'refreshing';
const leases = new WeakMap<object, { activity: Activity }>();

export class SessionBusyError extends Error {
  readonly code = 'SESSION_BUSY';
  constructor(readonly activity: Activity) {
    super(`SESSION_BUSY: 当前会话正在 ${activity}，请等待结束后再操作`);
    this.name = 'SessionBusyError';
  }
}

export function assertIdle(owner: object): void {
  const lease = leases.get(owner);
  if (lease) throw new SessionBusyError(lease.activity);
}

/** Even an otherwise idempotent connect must not promise a retiring connection. */
export function assertConnectionStable(owner: object): void {
  const activity = leases.get(owner)?.activity;
  if (activity === 'connecting' || activity === 'disconnecting') throw new SessionBusyError(activity);
}

export function acquireActivity(owner: object, activity: Activity): () => void {
  // Disconnect takes ownership of draining a capture. Its old release callback
  // cannot open a gap between removing listeners and closing the transport.
  const active = leases.get(owner)?.activity;
  const draining = activity === 'disconnecting' && (active === 'recording' || active === 'picking');
  if (active && !draining) throw new SessionBusyError(active);
  const lease = { activity };
  leases.set(owner, lease);
  // Release only this lease, never a later operation that happens to share the same owner.
  return () => { if (leases.get(owner) === lease) leases.delete(owner); };
}
