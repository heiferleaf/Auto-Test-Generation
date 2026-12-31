import type { Script, Step } from '../types/step';

export type PreviousTail = { length: number; last?: Step };

/**
 * The recorder owns only the top-level array since the last publication.
 * A read transfers ownership to the caller. The next edit copies the array
 * once, and never mutates a step already visible in a published draft.
 */
export class RecordingBuffer {
  private writable?: Step[];

  publish(): void { this.writable = undefined; }

  write(before: Script, next: Step, replace?: Step): { script: Script; previous: PreviousTail } {
    const previous = { length: before.steps.length, last: before.steps.at(-1) };
    if (replace && previous.last !== replace) throw new Error('录制末步已变化');
    if (this.writable !== before.steps) this.writable = before.steps.slice();
    if (replace) this.writable[previous.length - 1] = next;
    else this.writable.push(next);
    return { script: { ...before, steps: this.writable }, previous };
  }
}
