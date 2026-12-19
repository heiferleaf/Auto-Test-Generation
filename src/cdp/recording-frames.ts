import { randomUUID } from 'node:crypto';
import type { Frame, Page } from 'playwright';
import { RECORD_DRAIN, RECORD_INJECT, REC_ACTIVE_OFF, REC_ACTIVE_ON } from '../recorder/inject';
import { assertEmbeddedAccess, embeddedFrameEntry } from './embedded-frames';
import type { TargetEntry } from './targets';

type FrameDocument = { title: string; token: string };
const currentDocument = '({ title: document.title, token: window.__atgFrameToken })';

/** Run before page scripts, including in srcdoc. Never cross an inaccessible intermediate parent. */
function frameRecorder(owner: string): string {
  return `(() => {
    const owner = ${JSON.stringify(owner)};
    if (window === top) {
      // A reloaded host has a new global object. Its descendants need the owner before their scripts run.
      window.__atgRecordingOwner = owner;
      ${RECORD_INJECT};
      ${REC_ACTIVE_ON};
      return null;
    }
    let view = window;
    while (view !== top) {
      const parentView = view.frameElement?.ownerDocument.defaultView;
      if (!parentView || parentView !== view.parent) return null;
      view = parentView;
    }
    if (view.__atgRecordingOwner !== owner) return null;
    if (window.__atgRecordingOwner !== view.__atgRecordingOwner) {
      window.__atgRecordingOwner = view.__atgRecordingOwner;
      window.__atgStopFrameRecording = () => ${REC_ACTIVE_OFF};
      const token = window.__atgFrameToken = crypto.getRandomValues(new Uint32Array(4)).join('-');
      // A submit can synchronously remove or navigate this frame before the next Node poll.
      // Move only the undrained tail. Clone into the host realm so it retains no child objects.
      window.__atgLeaveRecording = () => {
        if (view.__atgRecordingOwner !== owner || window.__atgRecordingOwner !== owner) return;
        // Parent pagehide can run first. Let descendants hand off their buffers before
        // ordinary stop removes the listeners in the whole subtree.
        for (let i = 0; i < window.frames.length; i++) {
          try {
            const child = window.frames[i];
            if (child.__atgRecordingOwner === owner) child.__atgLeaveRecording?.();
          } catch (_) { /* An inaccessible descendant is not part of this recording. */ }
        }
        window.__atgStopFrameRecording();
        const events = window.__recBuf || [];
        window.__recBuf = [];
        const host = view.__recBuf ||= [];
        for (const event of events) {
          const copy = view.structuredClone(event);
          copy.__atgFrameToken = token;
          view.Object.defineProperty(copy, '__atgCapturedAt', { value: event.__atgCapturedAt });
          view.Object.defineProperty(copy, '__atgClosed', { value: true });
          host.push(copy);
        }
      };
      window.addEventListener('pagehide', window.__atgLeaveRecording, { once: true });
      ${RECORD_DRAIN};
      ${RECORD_INJECT};
      ${REC_ACTIVE_ON};
    }
    return ${currentDocument};
  })()`;
}

/** Frame creation need not produce Target.targetCreated. Keep these listeners local to one recording. */
export class RecordingFrames {
  private readonly owner = randomUUID();
  private readonly source = frameRecorder(this.owner);
  private readonly pages = new Map<Page, () => Promise<void>>();
  private readonly pending = new Map<Frame, Promise<void>>();
  private readonly discovered = new Map<Frame, FrameDocument>();
  private readonly identities = new Map<string, string>();
  private readonly documents = new WeakMap<Frame, string>();
  private detached = false;
  private pendingSince = 0;
  private readonly preparing = new Set<Promise<unknown>>();

  /** Renderer document keys are local to this recording and never become executable target IDs. */
  departedTarget(token: string): string {
    let id = this.identities.get(token);
    if (!id) {
      id = 'frame-retired-' + randomUUID();
      this.identities.set(token, id);
    }
    return id;
  }

  /** Hold later host actions until a newly listening frame has an id. Bound the wait for a stalled renderer. */
  get cutoff(): number | undefined {
    if (!this.pages.size) return undefined;
    const now = Date.now();
    return this.pending.size && now - this.pendingSince < 1000 ? this.pendingSince : now;
  }

  watch(targets: TargetEntry[]): void {
    let known: Set<Frame | undefined> | undefined;
    for (const { page, frame } of targets) {
      if (frame || !page?.addInitScript || page.isClosed() || this.pages.has(page)) continue;
      known ??= new Set(targets.map(t => t.frame));
      this.watchPage(page, known);
    }
  }

  private watchPage(page: Page, known: Set<Frame | undefined>): void {
    // The owner token also makes a late init script or evaluate harmless after stop/restart.
    const marked = page.evaluate(`window.__atgRecordingOwner = ${JSON.stringify(this.owner)}`).catch(() => {});
    const preload = page.addInitScript(this.source).catch(() => undefined);
    const setup = Promise.all([marked, preload]);
    this.preparing.add(setup);
    void setup.finally(() => this.preparing.delete(setup));
    const changed = (frame: Frame, existing = false) => {
      if (frame === page.mainFrame() || frame.isDetached()) return;
      this.discovered.delete(frame);
      if (!this.pending.size) this.pendingSince = Date.now();
      // Cover already mounted documents and the gap before preload registration. The owner
      // guard prevents resetting the first event when both paths reach the same document.
      const install = () => frame.evaluate<FrameDocument | null>(this.source);
      const ready = (existing ? marked : Promise.all([marked, assertEmbeddedAccess(frame)])).then(() => {
        if (this.pending.get(frame) !== task) return null;
        // A preload can have captured an action before stop. Confirm it without starting a late recorder.
        if (!this.pages.has(page)) {
          return frame.evaluate<FrameDocument | null>(`window.__atgRecordingOwner === ${JSON.stringify(this.owner)} ? ${currentDocument} : null`);
        }
        return install();
      });
      const task = ready.then(doc => {
        if (this.pending.get(frame) !== task || frame.isDetached()) return;
        if (doc) this.discovered.set(frame, doc);
      }).catch(() => { /* Navigation can destroy the old execution context. */ }).finally(() => {
        if (this.pending.get(frame) === task) this.pending.delete(frame);
      });
      this.pending.set(frame, task);
    };
    const detached = (frame: Frame) => {
      this.detached = true;
      this.pending.delete(frame);
      this.discovered.delete(frame);
    };
    const close = async () => {
      this.pages.delete(page);
      page.off('frameattached', changed);
      page.off('framenavigated', changed);
      page.off('framedetached', detached);
      page.off('close', close);
      try { await (await preload)?.dispose(); } catch { /* The page already closed. */ }
    };
    this.pages.set(page, close);
    page.on('frameattached', changed);
    page.on('framenavigated', changed);
    page.on('framedetached', detached);
    page.on('close', close);
    for (const frame of page.frames()) changed(frame, known.has(frame));
  }

  /** Publish once per newly observed document. The ordinary target list owns its identity thereafter. */
  publish(targets: TargetEntry[], injected: Set<string>): TargetEntry[] {
    if (!this.discovered.size && !this.detached) return targets;
    this.detached = false;
    const result = targets.filter(entry => {
      if (!entry.frame) return true;
      // Navigation can retain the same Playwright Frame. Never give the next document
      // the published ID of a different form, even if both have an identical Save button.
      const original = this.documents.get(entry.frame);
      const incoming = this.discovered.get(entry.frame);
      if (!entry.frame.isDetached() && !(original && incoming && original !== incoming.token)) return true;
      injected.delete(entry.info.id);
      return false;
    });
    const existing = new Map(result.flatMap(t => t.frame ? [[t.frame, t] as const] : []));
    for (const [frame, { title, token }] of this.discovered) {
      if (frame.isDetached() || frame.page().isClosed()) continue;
      const entry = existing.get(frame) ?? embeddedFrameEntry(frame, title);
      this.documents.set(frame, token);
      this.identities.set(token, entry.info.id);
      injected.add(entry.info.id);
      if (!existing.has(frame)) result.push(entry);
    }
    this.discovered.clear();
    return result;
  }

  /** Wait for this snapshot only. Navigations after acknowledgement are handled by the preload. */
  async settle(extra: Promise<unknown>[] = []): Promise<void> {
    if (!extra.length && !this.pending.size && !this.preparing.size) return;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([...extra, ...this.preparing, ...this.pending.values()]),
        new Promise<void>(resolve => { deadline = setTimeout(resolve, 1000); }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
  }

  async stop(): Promise<void> {
    await this.settle([...this.pages.values()].map(close => close()));
    this.pending.clear();
    this.preparing.clear();
  }
}
