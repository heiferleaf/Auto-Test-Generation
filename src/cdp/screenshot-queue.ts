import { beforeRead, cancellableRead } from '../util/observation';

/**
 * A capture must not see another operation's highlight. An expired plain read
 * has no drawing or file output to finish. Remove it even if its predecessor
 * never settles, without unlocking the preceding writer.
 */
export class ScreenshotQueue {
  private busy = false;
  private waiting = new Set<() => void>();

  async run<T>(capture: () => Promise<T>, readOnly: boolean): Promise<T> {
    const signal = readOnly ? beforeRead() : undefined;
    if (this.busy) await this.acquire(signal);
    else this.busy = true;
    try {
      return await (signal ? cancellableRead(capture) : capture());
    } finally {
      const next = this.waiting.values().next().value;
      if (next) {
        this.waiting.delete(next);
        next();
      } else this.busy = false;
    }
  }

  private acquire(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener('abort', cancel);
        resolve();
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
