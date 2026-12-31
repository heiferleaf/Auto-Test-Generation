import type { WebSocket } from 'ws';
import { appendRecordingEvent, type InteractionEvent } from '../recorder/recorder';
import { acquireActivity } from '../session/activity';
import { checkedRecording, incompleteRecording, interruptedRecording, isIncompleteRecording } from '../session/recording-status';
import type { KernelSession } from '../session/kernel-session';
import type { RecordingPreview } from '../session/shared-state';

type Capture = {
  owner: WebSocket;
  id: number;
  history: InteractionEvent[];
  release: () => void;
  ready: boolean;
  stopping: boolean;
};

type Deliver = (event: string, data: unknown, only?: WebSocket, except?: WebSocket) => void;

/** One owner controls capture. A viewer gets a single snapshot followed by the
 * existing event stream, then the full final drain. No recordings in session.state. */
export class RecordingBridge {
  private current?: Capture;
  // One outstanding stop receipt per original connection. Never retain the events here.
  private readonly interrupted = new WeakSet<WebSocket>();
  private seq = 0;
  get active() { return !!this.current; }
  constructor(private session: KernelSession, private deliver: Deliver) {}

  private preview(capture: Capture, phase: RecordingPreview['phase'], events: InteractionEvent[], only?: WebSocket) {
    this.deliver('recording-preview', { id: capture.id, phase, events } satisfies RecordingPreview, only, capture.owner);
  }

  joined(viewer: WebSocket) {
    const capture = this.current;
    if (capture?.ready) this.preview(capture, 'live', capture.history, viewer);
  }

  async start(owner: WebSocket) {
    // Reserve the kernel during async installation without announcing readiness.
    const capture: Capture = {
      owner, id: ++this.seq, history: [], release: acquireActivity(this.session, 'recording'),
      ready: false, stopping: false,
    };
    this.current = capture;
    try {
      await this.session.adapter.startRecording(event => {
        if (this.current !== capture || capture.stopping) return;
        const next = appendRecordingEvent(capture.history, event);
        if (next && capture.ready) this.deliver('recording', next);
      });
      if (this.current !== capture || capture.stopping) throw new Error('录制准备期间会话已结束');
      const issue = this.session.adapter.recordingIssue?.();
      if (issue) throw new Error(issue);
      capture.ready = true;
      this.interrupted.delete(owner);
      this.session.state.mode = 'recording';
      this.session.publish();
      if (this.current !== capture) throw new Error('录制连接已失效');
      this.preview(capture, 'live', capture.history);
      for (const event of capture.history) this.deliver('recording', event, owner);
    } catch (error) {
      if (this.current === capture && !capture.stopping) {
        await this.drain(capture, false).catch(() => {});
      }
      throw error;
    }
  }

  stop(owner: WebSocket) {
    if (this.interrupted.delete(owner)) throw interruptedRecording();
    const capture = this.current;
    if (!capture?.ready || capture.owner !== owner || capture.stopping) {
      throw new Error('只能由当前录制的发起连接停止录制');
    }
    return this.drain(capture, true);
  }

  left(client: WebSocket) {
    this.interrupted.delete(client);
    const capture = this.current;
    if (capture?.owner !== client) return;
    if (!capture.stopping) void this.drain(capture, false).catch(() => {});
  }

  /** On CDP loss the adapter has already ended capture. Publish interruption
   * before the idle state and keep late callbacks out of the next capture. */
  disconnected() {
    const capture = this.current;
    if (!capture) return;
    if (capture.ready && !capture.stopping) this.interrupted.add(capture.owner);
    this.finish(capture);
  }

  private async drain(capture: Capture, requested: boolean) {
    capture.stopping = true;
    let result: InteractionEvent[] | undefined;
    try {
      const events = await this.session.adapter.stopRecording();
      if (this.current !== capture) throw interruptedRecording();
      const issue = this.session.adapter.recordingIssue?.();
      if (requested && issue) throw new Error(issue);
      if (requested && capture.owner.readyState === capture.owner.OPEN) result = checkedRecording(events);
      return events;
    } catch (error) {
      if (requested && !isIncompleteRecording(error)) throw incompleteRecording(error);
      throw error;
    } finally {
      if (this.current === capture) {
        this.finish(capture, result);
        this.session.state.mode = 'idle';
        this.session.publish();
      }
    }
  }

  private finish(capture: Capture, result?: InteractionEvent[]) {
    this.current = undefined;
    capture.release();
    if (capture.ready) this.preview(capture, result ? 'complete' : 'interrupted', result ?? []);
  }
}
