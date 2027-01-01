import type { StepType } from './step';

export const PICK_ACTIONS = ['click', 'fill', 'select', 'hover', 'selectFile'] as const satisfies readonly StepType[];
export type PickAction = typeof PICK_ACTIONS[number];

/** Only used while choosing a target. No picker state is written to the Script. */
export type PickScope =
  | { action: PickAction; frameText?: string }
  | { action?: undefined; frameText: string };
