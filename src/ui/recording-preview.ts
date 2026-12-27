import { appendRecordingEvent, Recorder, type InteractionEvent } from '../recorder/recorder';
import type { RecordingPreview } from '../session/shared-state';
import { checkedRecording } from '../session/recording-status';
import type { Step } from '../types/step';
import { describeStepBrief } from './step-label';

/** A non-owner watches a separate list. Only an explicit append can change the draft. */
export class RecordingPreviewView {
  private panel?: HTMLElement;
  private heading?: HTMLElement;
  private list?: HTMLOListElement;
  private events: InteractionEvent[] = [];
  private recorder = new Recorder();
  private id?: number;
  private complete = false;

  get live() { return this.id !== undefined && !this.complete; }
  get completed() { return this.complete; }
  get ready() { return this.complete && this.events.length > 0; }

  mount(parent: HTMLElement) {
    if (this.panel) parent.append(this.panel);
  }

  reset() {
    this.panel?.remove();
    this.panel = this.heading = this.list = undefined;
    this.id = undefined;
    this.complete = false;
    this.events = [];
  }

  update({ id, phase, events }: RecordingPreview): boolean {
    if (phase !== 'live' && (!this.live || this.id !== id)) return false;
    // A partial final batch must never leave an enabled append control.
    if (phase !== 'interrupted') checkedRecording(events);
    this.reset();
    if (phase === 'interrupted') return true;
    this.id = id;
    this.complete = phase === 'complete';
    this.panel = document.createElement('section');
    this.panel.dataset.recordingPreview = '';
    this.panel.setAttribute('aria-label', '共享录制');
    this.heading = document.createElement('strong');
    this.heading.setAttribute('role', 'status');
    this.list = document.createElement('ol');
    this.panel.append(this.heading, this.list);
    // The final drain can include corrections and several new interactions.
    for (const event of events) appendRecordingEvent(this.events, event);
    for (const event of this.events) this.renderRow(event);
    this.caption();
    if (this.complete) {
      const actions = document.createElement('div');
      for (const [action, text] of [['append-recording', '追加到脚本'], ['discard-recording', '忽略']]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.action = action;
        button.textContent = text;
        button.disabled = true; // the idle session revision unlocks the actions
        actions.append(button);
      }
      this.panel.append(actions);
    }
    return true;
  }

  push = (data: unknown) => {
    if (!this.live || !this.list) return;
    const before = this.events.length;
    const next = appendRecordingEvent(this.events, data as InteractionEvent);
    if (!next) return;
    const tail = this.events.length === before ? this.list.lastElementChild : null;
    const follow = this.list.scrollHeight - this.list.clientHeight - this.list.scrollTop < 8;
    this.renderRow(next, tail);
    if (!tail) this.caption();
    if (follow) this.list.scrollTop = this.list.scrollHeight;
  };

  private renderRow(event: InteractionEvent, row?: Element | null) {
    const item = row ?? document.createElement('li');
    item.setAttribute('data-recording-step', '');
    item.textContent = describeStepBrief(this.recorder.toSingleStep(event, 'preview'));
    if (!row) this.list!.append(item);
  }

  private caption() {
    this.heading!.textContent = (this.complete ? '录制结束' : '正在录制') + ' · ' + this.events.length + ' 步';
  }

  steps(existing: Set<string>): Step[] {
    if (!this.ready) return [];
    return this.events.map(event => {
      let step = this.recorder.toSingleStep(event);
      while (existing.has(step.id)) step = this.recorder.toSingleStep(event);
      existing.add(step.id);
      return step;
    });
  }
}
