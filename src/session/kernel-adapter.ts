import type { InteractionEvent } from '../recorder/recorder';
import type { CdpAdapter, TargetInfo, VisualRect } from '../cdp/contracts';
import type { Locator, Script } from '../types/step';
import type { StepProgress } from '../executor/executor';
import type { RunResult } from '../types/run';

export type RunSceneOptions = { target?: string; highlight?: Locator };

/** The session depends on capabilities, without importing a UI bridge or a concrete CDP client. */
export type KernelAdapter = CdpAdapter & {
  refreshTargets?: () => Promise<TargetInfo[]>;
  screenshot(opts?: unknown): Promise<Buffer>;
  /** Internal run evidence only; this method is not exposed through the public bridge. */
  captureClickScene?(locator: Locator, target?: string): Promise<Buffer>;
  captureRunScene?(opts?: RunSceneOptions, framing?: 'required' | 'editor'): Promise<Buffer>;
  locateVisual(locator: Locator, purpose?: 'highlight'): Promise<VisualRect>;
  startRecording(onEvent?: (event: InteractionEvent) => void): void | Promise<void>;
  stopRecording(): Promise<InteractionEvent[]>;
  /** Capture acknowledgement, separate from optional per-target statistics. */
  recordingIssue?(): string | undefined;
  startPick(onPick: (locator: Locator, targetId?: string) => void, onUnavailable?: () => void): void | Promise<void>;
  cancelPick(): void | Promise<void>;
  playback(script: Script, onStep?: StepProgress, fromStepId?: string): Promise<RunResult>;
};
