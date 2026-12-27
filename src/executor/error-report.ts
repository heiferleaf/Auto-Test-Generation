/** The wrapper already displays the cause's message, but retains the exception for recovery. */
export class StepExecutionError extends Error {
  constructor(readonly stepId: string, readonly detail: string, cause: unknown) {
    super(`step ${stepId} failed: ${detail}`, { cause });
  }
}

/** Preserve useful causes without serializing stacks, cycles or unbounded response bodies. */
export function formatExecutionError(error: unknown): string {
  const seen = new Set<unknown>(); const messages: string[] = [];
  let current = error;
  let includedDetail: string | undefined;
  for (let depth = 0; current !== undefined && depth < 5; depth++) {
    if (seen.has(current)) { messages.push('原因链存在循环'); current = undefined; break; }
    seen.add(current);
    try {
      const record = current !== null && typeof current === 'object' ? current as { message?: unknown; cause?: unknown } : undefined;
      const message = typeof record?.message === 'string' ? record.message : String(current);
      if (message && message !== includedDetail && !messages.includes(message)) messages.push(message);
      // Only skip the immediate echo. Its own cause may explain the failure.
      includedDetail = current instanceof StepExecutionError ? current.detail : undefined;
      current = record?.cause;
    } catch { messages.push('无法读取错误详情'); current = undefined; }
  }
  if (current !== undefined) messages.push('后续原因已截断');
  const result = messages.join('；原因：') || '未知执行错误';
  return result.length <= 8000 ? result : result.slice(0, 7999) + '…';
}
