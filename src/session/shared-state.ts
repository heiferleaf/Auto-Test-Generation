import type { InteractionEvent } from '../recorder/recorder';
import type { Script } from '../types/step';
import type { TargetInfo, VisualRect } from '../cdp/contracts';
import type { RunProgress, RunResult } from '../types/run';

export type SharedRun = {
  id: string;
  kind: 'script' | 'probe';
  status: 'running' | 'passed' | 'failed' | 'unknown';
  fromStepId?: string;
  result?: RunResult;
  error?: string;
  steps: RunProgress;
  failure?: { stepId: string; target?: string; pngBase64?: string; rect?: VisualRect; error?: string };
};
/** Sent only to connected observers. Never retained in a general session snapshot. */
export type RecordingPreview = {
  id: number;
  phase: 'live' | 'complete' | 'interrupted';
  events: InteractionEvent[];
};
export type SessionSnapshot = {
  sessionId: string;
  revision: number;
  connected: boolean;
  connectedPort?: number;
  targets: TargetInfo[];
  mode: 'idle' | 'running' | 'recording' | 'picking';
  script?: Script;
  run?: SharedRun;
};
