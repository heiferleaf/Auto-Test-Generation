import { beforeRead, cancellableRead, UnansweredObservation } from '../util/observation';
import type { CDPSession, Frame, Page } from 'playwright';

/** Only this constant wrapper runs around user code. Do not serialize a renderer object
 * or await a promise outside the engine's side-effect check. */
export function expressionRequest(source: string) {
  return {
    expression: `((value) => {
      if (value != null && typeof value.then === 'function') throw new Error('表达式只能同步读取，不能返回 Promise');
      return !!value;
    })((\n${source}\n))`,
    returnByValue: true,
    throwOnSideEffect: true,
    awaitPromise: false,
    timeout: 2000,
    silent: true,
    disableBreaks: true,
  };
}

type ExpressionReply = {
  result?: { type?: string; value?: unknown };
  exceptionDetails?: { text: string; exception?: { description?: string } };
};

export function expressionResult(reply: ExpressionReply): boolean {
  const error = reply?.exceptionDetails;
  if (error) {
    const reason = (error.exception?.description ?? error.text).split('\n')[0];
    if (/side.effect/i.test(reason)) {
      throw new Error('只读表达式被拒绝，当前读取可能有副作用。请改用元素、文本或同步 DOM 读取条件');
    }
    throw new Error('只读表达式读取失败：' + reason);
  }
  if (reply?.result?.type !== 'boolean' || typeof reply.result.value !== 'boolean') {
    throw new Error('只读表达式未返回有效的同步判断结果');
  }
  return reply.result.value;
}

const missing = () => new Error('只读表达式所在的页面已变化或无法确认默认执行上下文');

/** Resolve identical siblings by their live frame element. Do not call methods
 * the application may have installed on Array or Window, or follow a parent proxy. */
async function framePath(frame: Frame) {
  const route = await frame.evaluate(() => {
    const indices: number[] = [];
    let current: Window = window;
    while (current.frameElement) {
      const owner: Window | null = current.frameElement.ownerDocument.defaultView;
      if (!owner || owner === current || indices.length >= 32) return;
      let index = 0;
      while (index < owner.length && owner[index] !== current) index++;
      if (index === owner.length) return;
      indices[indices.length] = index;
      current = owner;
    }
    return indices;
  });
  if (!route?.length || !route.every(index => Number.isSafeInteger(index) && index >= 0)) throw missing();
  return route.reverse().map(index => `.frames[${index}]`).join('');
}

async function childDocument(session: CDPSession, frame: Frame) {
  const path = await framePath(frame);
  beforeRead();
  const owner = await session.send('Runtime.evaluate', {
    expression: `window${path}.frameElement`,
    throwOnSideEffect: true, returnByValue: false, timeout: 2000,
  });
  if (owner.exceptionDetails || !owner.result.objectId) throw missing();
  beforeRead();
  const { node } = await session.send('DOM.describeNode', { objectId: owner.result.objectId, depth: 0 });
  return { frameId: node.frameId, path };
}

async function defaultWorld(session: CDPSession, frame?: Frame) {
  const worlds = new Map<string, string>();
  const created = ({ context }: { context: { auxData?: Record<string, unknown>; uniqueId: string } }) => {
    const { auxData, uniqueId } = context;
    if (auxData?.isDefault && typeof auxData.frameId === 'string') worlds.set(auxData.frameId, uniqueId);
  };
  session.on('Runtime.executionContextCreated', created);
  try {
    const [doc] = await Promise.all([
      frame ? childDocument(session, frame) :
        session.send('Page.getFrameTree').then(({ frameTree }) => ({ frameId: frameTree.frame.id, path: '' })),
      session.send('Runtime.enable'),
    ]);
    const uniqueContextId = doc.frameId && worlds.get(doc.frameId);
    if (!uniqueContextId) throw missing();
    if (doc.path) {
      beforeRead();
      const identity = await session.send('Runtime.evaluate', {
        uniqueContextId, ...expressionRequest(`window === top${doc.path}`),
      });
      // Removing a preceding sibling can hand the same index to a different
      // document without detaching the requested frame. Recheck from both ends.
      beforeRead();
      if (!expressionResult(identity) || !frame || await framePath(frame) !== doc.path) throw missing();
    }
    return uniqueContextId;
  } finally {
    session.off('Runtime.executionContextCreated', created);
  }
}

// Do not accumulate unresolved attaches when an unresponsive renderer is polled again.
const reading = new WeakSet<Frame>();

/** A Page/Frame survives same-URL navigation. Bind to a document and reject a
 * late result even if the replacement has the same address and numeric ID. */
export async function readPageExpression(page: Page, source: string, frame?: Frame, confirmHost?: () => Promise<unknown>): Promise<boolean> {
  const selected = frame ?? page.mainFrame();
  if (reading.has(selected)) throw new UnansweredObservation('该页面的前一次表达式读取仍未结束');
  const outer = beforeRead();
  reading.add(selected);
  let session: CDPSession | undefined;
  let invalid = false;
  const changed = (item: Frame) => { if (item === selected) invalid = true; };
  const check = () => {
    beforeRead();
    if (invalid || page.isClosed() || selected.isDetached()) throw missing();
  };
  const release = () => {
    const current = session;
    session = undefined;
    return current?.detach().catch(() => undefined);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = async () => {
    try {
      if (confirmHost) await confirmHost();
      check();
      session = await page.context().newCDPSession(page);
      check();
      const uniqueContextId = await defaultWorld(session, frame);
      check();
      const reply = await session.send('Runtime.evaluate', { uniqueContextId, ...expressionRequest(source) });
      check();
      const value = expressionResult(reply);
      if (confirmHost) await confirmHost();
      return value;
    } finally {
      await release();
      reading.delete(selected);
    }
  };
  page.on('framenavigated', changed);
  try {
    // A condition wait owns the entire read. Only standalone checks need a fallback clock.
    const result = outer ? await cancellableRead(read) : await Promise.race([read(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        invalid = true;
        reject(new UnansweredObservation('只读表达式读取超时，未重试'));
      }, 4500);
    })]);
    check();
    return result;
  } finally {
    clearTimeout(timer);
    page.off('framenavigated', changed);
    void release();
  }
}
