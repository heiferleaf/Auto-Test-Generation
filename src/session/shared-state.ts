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

/** Only a live probe event may omit an unchanged draft. Reads and greetings are snapshots. */
export type SessionUpdate = (SessionSnapshot & { scriptUnchanged?: never }) |
  (Omit<SessionSnapshot, 'script'> & { scriptUnchanged: true; script?: never; run: SharedRun });

export type SessionCursor = Pick<SessionSnapshot, 'sessionId' | 'revision' | 'connected'>;

/** Apply the same ordering checks before either the target cache or the page consumes an event. */
export function readSessionUpdate(raw: unknown, previous?: SessionCursor): SessionUpdate | undefined {
  const state = raw as SessionUpdate | null;
  if (!state?.sessionId || !Number.isSafeInteger(state.revision) || !Array.isArray(state.targets)) return;
  const sameSession = previous !== undefined && previous.sessionId === state.sessionId;
  if (sameSession && state.revision < previous.revision) return;
  if (state.scriptUnchanged === undefined) return state;
  if (state.scriptUnchanged !== true || 'script' in state || state.run?.kind !== 'probe') return;
  // A full greeting can repeat a revision. A delta must describe a new, identified probe.
  if (!sameSession || state.revision === previous.revision || !previous.connected || state.connected !== true) return;
  const { id, status } = state.run;
  if (typeof id !== 'string' || !id.trim()) return;
  if (status === 'running') return state.mode === 'running' ? state : undefined;
  if (state.mode !== 'idle' || (status !== 'passed' && status !== 'failed' && status !== 'unknown')) return;
  return state;
}
