import type { StepRunStatus } from './step';

/** Transient execution result shared by CLI, MCP and UI; never stored inside a Step. */
export type RunResult = { ok: boolean; failedStepId?: string; error?: string };

export type RunProgress = Record<string, Exclude<StepRunStatus, 'pending'>>;
export type RunResultWithProgress = RunResult & { runId: string; progress: RunProgress };

export type RunTraceEvent = { stepId: string; status: 'pass' | 'fail'; decision?: boolean };
export type RunTrace = { counts: Record<string, number>; events: RunTraceEvent[]; omitted: number };
export type RunResultWithTrace = RunResultWithProgress & { trace: RunTrace };
