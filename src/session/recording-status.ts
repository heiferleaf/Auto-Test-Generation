import { isCapturedInteraction, type RecordingUpdate } from '../recorder/recorder';

/** Only a server that has finished the capture can report this terminal outcome.
 * Transport errors leave the outcome unknown and must never expose a stale success. */
const prefix = 'RECORDING_INCOMPLETE: ';

export function incompleteRecording(cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new Error(prefix + (detail.startsWith('录制不完整') ? detail : '录制不完整，' + detail), { cause });
}

export function interruptedRecording(): Error {
  return incompleteRecording('被测软件已断开，未收到完整操作。请先核对已执行的操作，不要自动重试。');
}

export function isIncompleteRecording(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(prefix);
}

/** Validate before publishing a completed preview or touching the previous archive.
 * Iterating by value also rejects missing array entries. An empty batch is valid. */
export function checkedRecording(batch: unknown): RecordingUpdate[] {
  if (!Array.isArray(batch)) throw incompleteRecording('停录回执不是操作数组');
  for (const event of batch) {
    if (!isCapturedInteraction(event)) throw incompleteRecording('停录回执含有缺失或损坏的操作');
  }
  return batch;
}
