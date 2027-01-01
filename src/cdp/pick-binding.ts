import { randomUUID } from 'node:crypto';
import { PICK_DRAIN, pickInjection, PICK_STOP } from '../recorder/inject';
import type { CdpTarget } from './webview-session';
import type { PickAction } from '../types/pick';

export const PICK_READY_MS = 3_000;
const RELEASE_MS = 800;
const LEASE_MS = 4_000;

let lastStart = 0;
/** Retire older requests even if the transport delivers an installation after cancellation. */
export function pickOwner() {
  lastStart = Math.max(Date.now(), lastStart + 1);
  return { id: randomUUID(), started: lastStart };
}
type Owner = ReturnType<typeof pickOwner>;

function install(owner: Owner, guest: boolean, guard?: string, action?: PickAction): string {
  return `(() => {
    ${guest ? `// Same-origin descendants can trade visibility without creating a new context.
      for (let view = window, depth = 0; view !== view.top; depth++) {
        const host = view.frameElement;
        if (!host) return 'inaccessible';
        if (depth >= 64) throw new Error('无法确认点选页面归属');
        view = host.ownerDocument.defaultView;
      }` : ''}
    const lease = ${JSON.stringify(owner)};
    const prior = window.__atgPickLease;
    if (prior && prior.started >= lease.started) return false;
    if (prior?.until > Date.now()) throw new Error('此页面已有点选监听');
    if (prior) clearTimeout(prior.timer);
    ${PICK_STOP};
    window.__atgPickLease = lease;
    lease.until = Date.now() + ${LEASE_MS};
    const expire = () => {
      if (window.__atgPickLease !== lease) return;
      const delay = lease.until - Date.now();
      if (delay > 0) { lease.timer = setTimeout(expire, delay); return; }
      ${PICK_STOP};
    };
    lease.timer = setTimeout(expire, ${LEASE_MS});
    ${pickInjection(guard, action)};
    return true;
  })()`;
}

function drain(owner: Owner): string {
  return `(() => {
    const lease = window.__atgPickLease;
    if (lease?.id !== ${JSON.stringify(owner.id)} || !(Date.now() < lease.until)) throw new Error('点选监听已失效');
    lease.until = Date.now() + ${LEASE_MS};
    return ${PICK_DRAIN};
  })()`;
}

function stop(owner: Owner): string {
  return `(() => {
    const current = window.__atgPickLease;
    const closed = ${JSON.stringify(owner)};
    // A failed contender must not release a different connection's active capture.
    if (current && current.id !== closed.id && (current.started >= closed.started || current.until > Date.now())) return;
    window.__atgPickLease = closed;
    clearTimeout(current?.timer);
    ${PICK_STOP};
  })()`;
}

async function bounded(task: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([task.catch(() => {}), new Promise<void>(resolve => { timer = setTimeout(resolve, RELEASE_MS); })]);
  } finally { clearTimeout(timer); }
}

/** A capture is owned by the original execution worlds. Never resolve a new visible frame for STOP. */
export class PickBinding {
  private readonly worlds = new Map<number | undefined, 'starting' | 'active' | 'inaccessible'>();
  private closed = false;
  pending?: Promise<unknown>;
  started = 0;

  constructor(
    private readonly target: CdpTarget, private readonly owner: Owner,
    private readonly guard?: string, private readonly action?: PickAction,
  ) {}

  async poll(): Promise<unknown> {
    this.started = Date.now();
    const ids = await this.target.pickContexts?.() ?? [undefined];
    if (this.closed) return;
    const found = await Promise.all(ids.map(async id => {
      if (!this.worlds.has(id)) {
        this.worlds.set(id, 'starting');
        const active = await this.target.evaluate(install(this.owner, id !== undefined, this.guard, this.action), id);
        if (active === 'inaccessible') this.worlds.set(id, 'inaccessible');
        else if (active === true) this.worlds.set(id, 'active');
        else if (!this.closed) throw new Error('点选监听已被占用或已失效');
      }
      if (!this.closed && this.worlds.get(id) === 'active') return this.target.evaluate(drain(this.owner), id);
    }));
    if (!this.closed && !ids.some(id => this.worlds.get(id) === 'active')) throw new Error('此页面没有可用的点选监听');
    if (found.includes('wrong-frame')) throw new Error('选中对象不属于指定业务子页');
    return found.find(Boolean);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.pending) await bounded(this.pending);
    const source = stop(this.owner);
    const reachable = [...this.worlds.keys()].filter(id => this.worlds.get(id) !== 'inaccessible');
    await bounded(Promise.allSettled(reachable.map(id => this.target.evaluate(source, id))));
  }
}
