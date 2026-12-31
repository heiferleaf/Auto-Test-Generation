import { AsyncLocalStorage } from 'node:async_hooks';

/** A read did not answer in time. Asking that same renderer for failure evidence can block again. */
export class UnansweredObservation extends Error {}

// Node truncates fractions and turns a delay above its limit into a 1 ms timer.
// Recheck a monotonic budget after each wake-up, including for waits longer than 24 days.
function alarm(remaining: () => number, elapsed: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  function arm(): void {
    const ms = remaining();
    if (ms <= 0) elapsed();
    else timer = setTimeout(arm, Math.min(2_147_483_647, Math.ceil(ms)));
  }
  arm();
  return () => clearTimeout(timer);
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    if (ms === 0) return resolve();
    function stop(): void {
      cancel();
      reject(signal?.reason);
    }
    signal?.addEventListener('abort', stop, { once: true });
    const cancel = alarm(() => ms - (performance.now() - started), () => {
      signal?.removeEventListener('abort', stop);
      resolve();
    });
  });
}

// Node-side read budgets flow through the async call chain. They never enter
// serialized renderer functions, the script, or a concurrent writer's context.
type Budget = { remaining: () => number; signal: AbortSignal; expire: () => Error };
const observations = new AsyncLocalStorage<Budget>();

/** Expiry stops business reads, but must still let the owner cancel its existing observer. */
export function releaseObservation(cleanup: () => Promise<unknown>): Promise<unknown> {
  return observations.exit(cleanup);
}

/** Check the clock before starting another request, even if a timer hasn't been serviced yet. */
export function beforeRead(): AbortSignal | undefined {
  const budget = observations.getStore();
  if (!budget) return;
  if (budget.remaining() <= 0) throw budget.expire();
  budget.signal.throwIfAborted();
  return budget.signal;
}

/** Release a waiter on expiry. Already dispatched reads may settle later. */
export async function cancellableRead<T>(read: () => Promise<T>): Promise<T> {
  const signal = beforeRead();
  if (!signal) return read();
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([read(), cancelled]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/**
 * One in-flight observation per connection. A timeout ends the wait, not the
 * transport request. Keep its slot until the real reply arrives. Never wrap
 * dispatch, or preparation that holds the recipient for a pending write.
 */
export function singleRead(label: string, timeout: number) {
  const pending = new WeakSet<object>();
  return async function readOnce<T>(connection: object, read: () => Promise<T>): Promise<T> {
    if (pending.has(connection)) throw new UnansweredObservation(`上一次${label}尚未返回`);
    let value!: T;
    await pollObservation(timeout, async () => {
      pending.add(connection);
      try {
        value = await read();
        return { passed: true };
      } finally {
        pending.delete(connection);
      }
    }, (_, _reason, cause) => new UnansweredObservation(`${label}超时`, { cause }));
    return value;
  };
}

type Observation = { passed: boolean; reason?: string };
type Expired = (attempts: number, lastReason?: string, cause?: UnansweredObservation) => Error;

/** Only for read-only conditions. Never release an in-flight action on a read deadline. */
export async function pollObservation(
  timeout: number, read: () => Promise<Observation>, expired: Expired,
): Promise<void> {
  if (timeout === 0) {
    const result = await read();
    if (!result.passed) throw expired(1, result.reason);
    return;
  }
  const started = performance.now();
  const remaining = () => timeout - (performance.now() - started);
  const interval = Math.min(200, Math.max(1, Math.floor(timeout / 2)));
  const controller = new AbortController();
  const { signal } = controller;
  let attempts = 0, lastReason: string | undefined;
  const expire = (): Error => {
    if (!signal.aborted) {
      controller.abort(expired(attempts, lastReason, new UnansweredObservation('界面未在时限内响应本次读取')));
    }
    return signal.reason;
  };
  const budget = { remaining, signal, expire };
  do {
    attempts++;
    const cancel = alarm(remaining, expire);
    try {
      const result = await observations.run(budget, () => cancellableRead(read));
      if (remaining() < 0) throw expire();
      if (result.passed) return;
      lastReason = result.reason;
    } catch (error) {
      // A blocked event loop can deliver a late result or rejection before the timer.
      if (remaining() < 0 || signal.aborted) throw expire();
      throw error;
    } finally {
      cancel();
    }
    const pause = Math.min(interval, remaining());
    if (pause <= 0) break;
    await delay(pause);
  } while (remaining() > 0);
  throw expired(attempts, lastReason);
}
