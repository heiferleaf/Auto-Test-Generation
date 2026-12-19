/** The application may already have acted. A transport failure cannot authorize a second dispatch. */
export class UnconfirmedActionError extends Error {}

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
