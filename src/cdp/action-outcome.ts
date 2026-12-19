/** The application may already have acted. A transport failure cannot authorize a second dispatch. */
export class UnconfirmedActionError extends Error {}

/** The click was refused before dispatch. A fresh locator read cannot identify the original subject. */
export class ClickTargetError extends Error {
  constructor(cause: unknown) {
    const [detail] = (cause instanceof Error ? cause.message : String(cause)).split(/\r?\n/, 1);
    super(`CLICK: 无法确定点击对象，${detail.slice(0, 500)}`, { cause });
  }
}

/** A transport timeout or disconnect after send says nothing about the renderer's result. */
export class MissingReplyError extends Error {}

export async function actionReceipt<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    if (!(error instanceof MissingReplyError)) throw error;
    throw new UnconfirmedActionError(error.message + '；执行结果未确认，请勿自动重试', { cause: error });
  }
}
