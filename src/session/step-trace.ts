import type { RunProgress, RunTrace, RunTraceEvent } from '../types/run';

const EVENT_LIMIT = 100;
const ID_UNITS_LIMIT = 16_384;

/** One invocation owns this buffer. Counts include the prefix discarded from the ordered tail. */
export class StepTrace {
  private readonly counts: Record<string, number> = Object.create(null);
  private readonly events: RunTraceEvent[] = [];
  private first = 0;
  private size = 0;
  private units = 0;
  private omitted = 0;

  record(stepId: string, status: RunProgress[string], decision?: boolean): void {
    if (status === 'running') return;
    this.counts[stepId] = (this.counts[stepId] ?? 0) + 1;
    // Evict before checking an oversized new ID so the remaining history always forms a suffix.
    while (this.size && (this.size === EVENT_LIMIT || this.units + stepId.length > ID_UNITS_LIMIT)) {
      this.units -= this.events[this.first].stepId.length;
      this.first = (this.first + 1) % EVENT_LIMIT;
      this.size--;
      this.omitted++;
    }
    if (stepId.length > ID_UNITS_LIMIT) {
      this.omitted++;
      return;
    }
    const event: RunTraceEvent = { stepId, status };
    if (status === 'pass' && typeof decision === 'boolean') event.decision = decision;
    this.events[(this.first + this.size) % EVENT_LIMIT] = event;
    this.units += stepId.length;
    this.size++;
  }

  snapshot(): RunTrace {
    const events = Array.from({ length: this.size }, (_, i) => this.events[(this.first + i) % EVENT_LIMIT]);
    return { counts: { ...this.counts }, events, omitted: this.omitted };
  }
}
