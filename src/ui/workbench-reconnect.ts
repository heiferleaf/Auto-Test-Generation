import type { SessionSnapshot } from '../session/shared-state';
import { RESUME_CONFLICT, resumeCondition } from '../session/connection-resume';
import { RpcTransportError, type RpcClient } from '../transport/rpc-client';

/** Remember only the last confirmed destination, not a second copy of a script and its pictures. */
export type WorkbenchIdentity = Pick<SessionSnapshot, 'sessionId' | 'revision' | 'connectedPort'>;

export const reopenWorkbench = '无法确认原工作台或被测软件，请重新打开正确的工作台。当前稿件仍可导出。';
export const checkService = '工作台服务连接失败。请检查服务是否仍在运行，然后重试。';
export const checkApplication = '被测软件连接失败。请检查软件及原调试端口，再次连接。';

export class ConnectionMismatch extends Error {
  constructor() { super(reopenWorkbench); }
}

export class ApplicationOffline extends Error {
  constructor() { super(checkApplication); }
}

function belongsTo(state: SessionSnapshot, expected: WorkbenchIdentity): boolean {
  return !!state && !!expected.sessionId && state.sessionId === expected.sessionId &&
    Number.isSafeInteger(state.revision) && state.revision >= expected.revision &&
    Array.isArray(state.targets) && typeof state.connected === 'boolean' &&
    ['idle', 'recording', 'picking', 'running'].includes(state.mode) &&
    (!state.connected || expected.connectedPort === undefined || state.connectedPort === expected.connectedPort);
}

/** No script, capture request or retry of a previous operation crosses this handshake. */
export async function restoreWorkbench(client: RpcClient, expected: WorkbenchIdentity): Promise<SessionSnapshot> {
  let rejected = false;
  let latest = expected;
  const observe = (data: unknown) => {
    const state = data as SessionSnapshot;
    if (!belongsTo(state, latest)) rejected = true;
    else latest = { ...latest, revision: state.revision };
  };
  const read = async () => {
    const state = await client.call<SessionSnapshot>('session.state');
    observe(state);
    if (rejected) throw new ConnectionMismatch();
    return state;
  };
  client.on('session-state', observe);
  try {
    const current = await read();
    if (current.connected) return current;
    // Never use implicit discovery on recovery: another application could be listening.
    if (!expected.connectedPort || current.mode !== 'idle') throw new ConnectionMismatch();
    try {
      await client.call('connect', [{ port: expected.connectedPort }, resumeCondition(current)]);
    } catch (err) {
      const code = err instanceof Error ? err.message.split(':', 1)[0] : '';
      if (rejected || code === RESUME_CONFLICT || code === 'SESSION_BUSY') throw new ConnectionMismatch();
      if (err instanceof RpcTransportError) throw err;
      throw new ApplicationOffline();
    }
    const restored = await read();
    if (!restored.connected) throw new ApplicationOffline();
    return restored;
  } finally {
    client.off('session-state', observe);
  }
}
