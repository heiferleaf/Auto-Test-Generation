import { PICK_ACTIONS, type PickScope } from '../types/pick';
import type { WebSocket } from 'ws';
import type { KernelSession } from '../session/kernel-session';

/** Validate the entire RPC before arming a page listener. */
export function readPickScope(args: unknown): PickScope {
  const value = Array.isArray(args) && args.length === 1 ? args[0] : undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(k => k !== 'action' && k !== 'frameText')) {
    throw new Error('点选需要指定操作类型或详情页业务标识');
  }
  const action = PICK_ACTIONS.find(type => type === value.action);
  if ('action' in value && !action) throw new Error('不支持这种操作类型的点选');
  const marker: unknown = value.frameText;
  if (typeof marker === 'string' && marker.trim() && !/[\r\n\u2028\u2029]/.test(marker)) {
    return action ? { action, frameText: marker } : { frameText: marker };
  }
  if ('frameText' in value || !action) throw new Error('点选需要单行非空的详情页业务标识');
  return { action };
}

type PickRequest = {
  owner: WebSocket;
  hit: boolean;
  cancelling: boolean;
};

/** Busy state is shared. A locator belongs to the page that asked for it. */
export class PickBridge {
  private current?: PickRequest;

  constructor(
    private session: KernelSession,
    private deliver: (event: string, data: unknown, only: WebSocket) => void,
  ) {}

  async start(owner: WebSocket, scope?: PickScope): Promise<void> {
    const request: PickRequest = { owner, hit: false, cancelling: false };
    this.current = request;
    this.session.state.mode = 'picking';
    try {
      this.session.publish();
      if (this.current !== request) throw new Error('点选开始前软件连接已结束');
      await this.session.adapter.startPick((locator, targetId) => {
        if (this.current !== request || request.cancelling) return;
        request.hit = true;
        // The editor consumes this event before the idle notification closes the picker.
        try { this.deliver('pick', { locator, targetId }, owner); }
        finally { this.finish(request); }
      }, () => {
        if (!request.cancelling) this.finish(request);
      }, scope);
      if (!request.hit && (this.current !== request || request.cancelling)) {
        throw new Error('点选准备期间会话已结束');
      }
    } catch (error) {
      if (!request.cancelling) this.finish(request);
      throw error;
    }
  }

  async cancel(owner: WebSocket): Promise<void> {
    const request = this.current;
    if (!request) return;
    if (owner !== request.owner) throw new Error('只有发起点选的工作台可以取消本次点选');
    if (request.cancelling) return;
    request.cancelling = true;
    try { await this.session.adapter.cancelPick(); }
    finally { this.finish(request); }
  }

  left(owner: WebSocket): void {
    if (this.current?.owner === owner) void this.cancel(owner).catch(reportCleanup);
  }

  disconnected(): void {
    const request = this.current;
    if (!request) return;
    // The disconnect snapshot already carries idle. Retire this request synchronously
    // so a pending cancellation or late callback cannot release a new connection.
    this.current = undefined;
    if (!request.cancelling) {
      try { void Promise.resolve(this.session.adapter.cancelPick()).catch(reportCleanup); }
      catch (error) { reportCleanup(error); }
    }
  }

  private finish(request: PickRequest): void {
    if (this.current !== request) return;
    this.current = undefined;
    this.session.state.mode = 'idle';
    this.session.publish();
  }
}

function reportCleanup(error: unknown): void {
  console.warn('[pick] 结束点选监听失败', error);
}
