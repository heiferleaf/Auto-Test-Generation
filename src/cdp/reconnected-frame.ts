import type { CDPSession, Page } from 'playwright';
import type { Locator } from '../types/step';
import { beforeRead, cancellableRead, UnansweredObservation } from '../util/observation';
import { imageElementSource } from './dom-query';
import { captureMeasuredViewport, measureFrameViewport } from './frame-screenshot';
import type { GuestScreenshotDocument, WebviewCdpTarget } from './webview-session';

type HostRead = CDPSession['send'];
type Owner = { page: Page; session: CDPSession; read: HostRead; backendNodeId: number };
type Viewport = Awaited<ReturnType<typeof measureFrameViewport>>;

async function ownerNode(read: HostRead, frameId: string) {
  const { backendNodeId } = await read('DOM.getFrameOwner', { frameId });
  const { node } = await read('DOM.describeNode', { backendNodeId, depth: 0 });
  if (node.frameId !== frameId || node.nodeName !== 'IFRAME' || node.backendNodeId !== backendNodeId) {
    throw new Error('FRAME_SCREENSHOT: 隔离页面的框架归属不一致');
  }
  return backendNodeId;
}

// Keep observation state on a private remote handle. Page timers can be
// suspended even while CDP is live, so cancellation comes from the driver.
async function retainHost({ read, backendNodeId }: Owner) {
  const { object } = await read('DOM.resolveNode', { backendNodeId });
  if (!object.objectId) throw new Error('FRAME_SCREENSHOT: 无法保留隔离页面的原宿主');
  const { result, exceptionDetails } = await read('Runtime.callFunctionOn', {
    objectId: object.objectId,
    functionDeclaration: `function () {
      return { host: this, doc: document, root: document.documentElement, controller: new AbortController(), layers: [] };
    }`,
  });
  if (exceptionDetails || !result.objectId) throw new Error('FRAME_SCREENSHOT: 无法保留隔离页面的宿主文档');
  return result.objectId;
}

/** Check only the exact boxes retained by the measurement, never the entire application DOM. */
async function inspectLayers(read: HostRead, objectId: string, count: number) {
  const blocked = new Error('FRAME_SCREENSHOT: 无法确认宿主浮层是否遮挡内页');
  const { result } = await read('Runtime.callFunctionOn', {
    objectId, functionDeclaration: 'function () { return this.layers }',
  });
  if (!result.objectId || result.subtype !== 'array') throw blocked;
  const list = await read('Runtime.getProperties', { objectId: result.objectId, ownProperties: true });
  const elements = list.result.filter(property => property.enumerable);
  if (elements.length !== count) throw blocked;
  await Promise.all(elements.map(async ({ value }) => {
    if (value?.subtype !== 'node' || !value.objectId) throw blocked;
    const { node } = await read('DOM.describeNode', { objectId: value.objectId, depth: 0, pierce: true });
    if (node.nodeName !== 'DIV' || node.shadowRoots?.length || node.pseudoElements?.length) throw blocked;
  }));
}

async function measureOwner(owner: Owner, frameId: string, objectId: string, local: Viewport) {
  if (await ownerNode(owner.read, frameId) !== owner.backendNodeId) {
    throw new Error('FRAME_SCREENSHOT: 隔离页面的宿主已更换');
  }
  const { result, exceptionDetails } = await owner.read('Runtime.callFunctionOn', {
    objectId, awaitPromise: true, returnByValue: true,
    arguments: [{ value: local.clip.width }, { value: local.clip.height }],
    functionDeclaration: `function (innerWidth, innerHeight) {
      if (this.doc !== document || this.root !== document.documentElement) throw new Error('FRAME_SCREENSHOT: 宿主文档已更换');
      return (${measureFrameViewport.toString()})(this, {
        fullPage: false, element: null, embedded: { host: this.host, innerWidth, innerHeight }
      });
    }`,
  });
  if (exceptionDetails || !result.value) {
    throw new Error(exceptionDetails?.exception?.description ?? 'FRAME_SCREENSHOT: 无法确认隔离页面的可见范围');
  }
  const outer = result.value as Viewport;
  return { ...outer, elementBox: local.elementBox, offsets: [...local.offsets, ...outer.offsets] };
}

/** Reattaching to an already populated app can omit a cross-process child from
 * page.frames(). The browser still associates that exact frame ID with a DOM node.
 * Never infer the owner from names, URLs, geometry or the order of open pages. */
export async function captureReconnectedFrame(
  hosts: readonly Page[], frameId: string, guest: WebviewCdpTarget, doc: GuestScreenshotDocument,
  options: { element?: Locator; fullPage?: boolean }, budgetMs: number,
): Promise<Buffer> {
  if (doc.world.auxData?.frameId !== frameId) throw new Error('FRAME_SCREENSHOT: 无法确认隔离子页的原文档');
  if (budgetMs <= 0) throw new UnansweredObservation('FRAME_SCREENSHOT: 隔离页面配图超时');
  const deadline = performance.now() + budgetMs;
  const sessions = new Set<CDPSession>();
  let finished = false;
  let cancelObservation: (() => Promise<unknown>) | undefined;
  let timer: ReturnType<typeof setTimeout>;
  const remaining = () => {
    beforeRead();
    const ms = Math.ceil(deadline - performance.now());
    if (finished || ms <= 0) throw new UnansweredObservation('FRAME_SCREENSHOT: 隔离页面配图超时');
    return ms;
  };
  const find = async (page: Page): Promise<Owner | undefined> => {
    if (page.isClosed()) return;
    remaining();
    const session = await page.context().newCDPSession(page);
    if (finished) { void session.detach().catch(() => undefined); return; }
    sessions.add(session);
    // Every host query shares the observation deadline. Cleanup uses the raw session.
    const read: HostRead = (method, params) => {
      remaining();
      return session.send(method, params);
    };
    // Other windows normally have no owner for this frame.
    const backendNodeId = await ownerNode(read, frameId).catch(() => undefined);
    if (backendNodeId !== undefined) return { page, session, read, backendNodeId };
  };
  const capture = async () => {
    const matches = (await Promise.all(hosts.map(find))).filter((owner): owner is Owner => !!owner);
    remaining();
    if (matches.length !== 1) throw new Error('FRAME_SCREENSHOT: 无法确认隔离页面的唯一宿主');
    const owner = matches[0];
    const objectId = await retainHost(owner);

    const crop = options.element ? imageElementSource(options.element, `
      if (!el || !visibleOf(el)) throw new Error('FRAME_SCREENSHOT: 未找到可见的截图元素');
      return el;`) : 'null';
    const source = `evidence => {
      const element = ${crop};
      if (evidence.crop && evidence.crop !== element) throw new Error('FRAME_SCREENSHOT: 截图元素已变化');
      evidence.crop = element;
      evidence.controller ??= new AbortController();
      return (${measureFrameViewport.toString()})(evidence,
        { element, localOnly: true, fullPage: ${!!options.fullPage} });
    }`;
    return captureMeasuredViewport(owner.page, async () => {
      remaining();
      cancelObservation = () => guest.cancelScreenshotObservation(doc);
      const local = await guest.evaluateInDocument<Viewport>(doc, source, 'subject');
      remaining();
      cancelObservation = () => owner.session.send('Runtime.callFunctionOn', {
        objectId, functionDeclaration: 'function () { this.controller.abort() }',
      });
      const viewport = await measureOwner(owner, frameId, objectId, local);
      cancelObservation = undefined;
      return viewport;
    }, remaining, count => inspectLayers(owner.read, objectId, count));
  };
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new UnansweredObservation('FRAME_SCREENSHOT: 隔离页面配图超时')), budgetMs);
    });
    return await cancellableRead(() => Promise.race([capture(), timeout]));
  } finally {
    finished = true;
    clearTimeout(timer!);
    // Queue cancellation before releasing the handles on the same transport.
    // A missing detach acknowledgement must not hold up the business result.
    void cancelObservation?.().catch(() => undefined);
    for (const session of sessions) void session.detach().catch(() => undefined);
  }
}
