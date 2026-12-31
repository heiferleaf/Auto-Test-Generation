/** The application may already have acted. A transport failure cannot authorize a second dispatch. */
export class UnconfirmedActionError extends Error {}

/** A pre-dispatch refusal. A fresh locator read cannot identify the original subject. */
export class ClickTargetError extends Error {
  constructor(cause: unknown, reason?: 'disabled') {
    const [detail] = (cause instanceof Error ? cause.message : String(cause)).split(/\r?\n/, 1);
    super(reason === 'disabled' ? 'CLICK: 控件仍处于禁用状态，未执行点击' : `CLICK: 无法确定点击对象，${detail.slice(0, 500)}`, { cause });
  }
}

/** Both Playwright and guest CDP wrap the renderer error. Only its explicit
 * ambiguity code makes an otherwise best-effort preview a binding refusal. */
export function rejectClickSelection(
  error: unknown, attempt?: { error?: ClickTargetError }, requireOriginal = false,
): never {
  if (error instanceof UnconfirmedActionError) throw error;
  const ambiguous = error instanceof Error && /(?:^|: )LOCATOR_AMBIGUOUS:/.test(error.message.split('\n', 1)[0]);
  if (!requireOriginal && !ambiguous) throw error;
  const failure = error instanceof ClickTargetError ? error : new ClickTargetError(error);
  if (attempt) attempt.error = failure;
  throw failure;
}

/** A transport timeout or disconnect after send says nothing about the renderer's result. */
export class MissingReplyError extends Error {}

/** Playwright exposes transport loss as a command error. Classify only a dispatched
 * write or its receipt, never a locator read, setup, or a renderer's explicit refusal. */
export function pageWriteFailure(cause: unknown, action = '操作'): unknown {
  if (!(cause instanceof Error) || cause instanceof UnconfirmedActionError) return cause;
  const [reason] = cause.message.split(/\r?\n/, 1);
  const lost = /^(?:[\w.]+: )?(?:Protocol error \([^)]+\): )?(?:Target page, context or browser has been closed|Target closed|Target crashed|Connection closed|Browser disconnected|Execution context was destroyed|Frame was detached|Cannot find context with specified id)\b/i;
  // Playwright can time out on either side of the input event. Once a write
  // command was sent, the absence of its receipt is not evidence of rejection.
  if (cause.name !== 'TargetClosedError' && cause.name !== 'TimeoutError' && !lost.test(reason)) return cause;
  return new UnconfirmedActionError(`${action}结果未确认，请勿自动重试（${reason}）`, { cause });
}

export async function pageWriteReceipt<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    throw pageWriteFailure(error);
  }
}

export async function actionReceipt<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    if (!(error instanceof MissingReplyError)) throw error;
    throw new UnconfirmedActionError(error.message + '；执行结果未确认，请勿自动重试', { cause: error });
  }
}
