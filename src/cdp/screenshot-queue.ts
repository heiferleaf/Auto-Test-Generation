import { beforeRead, cancellableRead, UnansweredObservation } from '../util/observation';

/**
 * A capture must not see another operation's highlight. An expired plain read
 * has no drawing or file output to finish. Remove it even if its predecessor
 * never settles, without unlocking the preceding writer.
 */
export class ScreenshotQueue {
  private busy = false;
  private waiting = new Set<(reason?: Error) => void>();
  private expired?: Error;

  async run<T>(capture: () => Promise<T>, readOnly: boolean): Promise<T> {
    const signal = beforeRead();
    if (this.expired) throw this.expired;
    if (this.busy) await this.acquire(signal);
    else this.busy = true;
    // Never hand the screen to another capture while the first outline is
    // present. Reject the queue on expiry and reopen only after cleanup.
    const expire = () => {
      this.expired = new UnansweredObservation('上一次截图清理尚未完成');
      for (const settle of this.waiting) settle(this.expired);
      this.waiting.clear();
    };
    try {
      signal?.throwIfAborted();
      if (!readOnly) signal?.addEventListener('abort', expire, { once: true });
      return await (signal && readOnly ? cancellableRead(capture) : capture());
    } finally {
      signal?.removeEventListener('abort', expire);
      this.expired = undefined;
      const next = this.waiting.values().next().value;
      if (next) {
        this.waiting.delete(next);
        next();
      } else this.busy = false;
    }
  }

  private acquire(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const grant = (reason?: Error) => {
        signal?.removeEventListener('abort', cancel);
        if (reason) reject(reason);
        else resolve();
      };
      const cancel = () => {
        this.waiting.delete(grant);
        reject(signal?.reason);
      };
      this.waiting.add(grant);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }
}
