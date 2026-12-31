import { beforeRead, releaseObservation } from '../util/observation';
// 方案 C 核心：沙箱 webview 的独立 CDP 会话（native WebSocket）。
// VS Code 系 Electron webview 的 UI 在 webview 的"内层 iframe execution context"中，
// Playwright 的 page.frames() 拿不到。本模块直连 webview 的 webSocketDebuggerUrl，
// 维护 execution contexts，并把 evaluate/fill 转发到内层 UI context。
//
// 设计：Adapter（原生 CDP → 统一 CdpTarget 接口）+ 内部 context 策略选择。
// 依据：docs/design/m2-webview-cdp.md §3。

import { randomUUID } from 'node:crypto';
import { actionReceipt, MissingReplyError, pageWriteReceipt, UnconfirmedActionError } from './action-outcome';
import WebSocket from 'ws';
import type { TargetType } from './targets';
import type { SerializedNode } from './contracts';
import type { Page, Frame, JSHandle } from 'playwright';
import { asPlaywrightExpression } from '../recorder/inject';
import { expressionRequest, expressionResult, readPageExpression } from './expression-read';
import { RENDERED_TEXT_SOURCE } from './rendered-text';
import { hoverSubjectReader, imageElementSource, READ_PAGE_TEXT_SOURCE, SNAPSHOT_COLLECT } from './dom-query';
import { cropViewport, type CssBox } from './viewport-image';
import { GUEST_VIEWPORT_SOURCE, projectElement, type GuestViewport } from './guest-viewport';
import { bindFrameOperation, type GuestScope } from './guest-owner';
import { GUEST_FRAME_SOURCE, NESTED_GUEST_POINT, requireGuestDocument } from './guest-document';
import { nativeFillSource } from './native-fill';
import { dispatchFileSelection, prepareFileSelection } from './native-file';
import type { Locator } from '../types/step';
import { acquireClickSubject, ELEMENT_CLICK_POINT_SOURCE, hoverOwnedPoint, type ClickPoint } from './click-handler';

export { SNAPSHOT_COLLECT };

// CDP Runtime.RemoteObject.type. An unknown type cannot acknowledge an evaluated action.
const remoteTypes = new Set(['object', 'function', 'undefined', 'string', 'number', 'boolean', 'symbol', 'bigint']);

function rendererResult(reply: {
  result: { type: string; value?: unknown; objectId?: string };
  exceptionDetails?: { text: string; exception?: { description?: string } };
}) {
  if (reply.exceptionDetails) throw new Error('WEBVIEW_EVAL: ' + (reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text));
  // CDP still returns a typed RemoteObject for a successful expression with no value.
  if (!reply.result || !remoteTypes.has(reply.result.type)) {
    throw new MissingReplyError('WEBVIEW_CDP_INVALID_REPLY: 未能读取求值响应，结果类型缺失或无效');
  }
  return reply.result;
}

/** 一个执行上下文（含 webview host 默认 context 与内层 iframe context）。 */
export type ExecContext = {
  id: number;
  uniqueId?: string;
  auxData?: { isDefault?: boolean; frameId?: string };
};

export type GuestScreenshotDocument = {
  world: ExecContext;
  objectId: string;
  release(): Promise<void>;
};

type DocumentUse = 'visible' | 'cleanup' | 'subject' | 'action';

/** 判定是否为构造器（类/函数），用于区分"ws 实例"与"ws 构造器"。 */
function isConstructor(fn: unknown): boolean {
  if (typeof fn !== 'function') return false;
  try {
    // 类/构造器有 prototype；实例（如 EventEmitter）prototype 链不同但仍有 prototype。
    // 用更稳妥的判据：有 prototype 且 prototype 含 constructor 指向自身。
    return !!(fn as any).prototype && (fn as any).prototype.constructor === fn;
  } catch {
    return false;
  }
}

/** 断言与等待复用同一可见文本规则，包括开放 ShadowRoot 和隐藏节点过滤。 */
export const PAGE_TEXT_COLLECT = READ_PAGE_TEXT_SOURCE;
export const subtreeTextExpr = (selector: string): string =>
  `(() => {
    ${RENDERED_TEXT_SOURCE}
    const root = document.querySelector(${JSON.stringify(selector)});
    return root ? renderedTextOf(root) : '';
  })()`;

/**
 * pageText 的默认实现：三个 CdpTarget 实现的取值方式完全一样（各自 evaluate 到自己的
 * 作用域），差别只在 evaluate 走哪条路，已由各自的 evaluate 封装掉。
 * 故在此共用一份，避免三处复制。取不到一律返回 null 交上层降级，不抛——
 * webview 内层 context 未就绪时会 WEBVIEW_NO_CONTEXT，那是"暂时取不到"而非故障。
 */
const readPageText = async (
  target: { evaluate<T = unknown>(expr: string, ctxId?: number): Promise<T> },
  selector?: string,
): Promise<string | null> => {
  const expr = selector ? subtreeTextExpr(selector) : PAGE_TEXT_COLLECT;
  try {
    const t = await target.evaluate<unknown>(expr);
    return t == null ? null : String(t);
  } catch {
    return null;
  }
};

/** 统一目标操作接口（ISP）：page 与 webview 各自实现，避免 fat adapter。 */
export interface CdpTarget {
  readonly id: string;
  readonly type: TargetType;
  listContexts(): ExecContext[];
  /** One main world per reachable guest frame, including currently inactive panels. */
  pickContexts?(): Promise<number[]>;
  /** 在目标作用域内求值；webview 默认转发到内层 UI context。 */
  evaluate<T = unknown>(expr: string, ctxId?: number): Promise<T>;
  /** The target knows where preparation ends and the write starts. */
  evaluateAction?<T = unknown>(expr: string): Promise<T>;
  readExpression?(source: string): Promise<boolean>;
  snapshot(): Promise<SerializedNode[]>;
  /**
   * 整页可读文本（含非交互元素）。断言层搜文本时的兜底视野。
   * selector 给出时只取该子树；目标不支持时返回 null 让上层降级。
   */
  pageText(selector?: string): Promise<string | null>;
  fill(locatorExpr: string, value: string): Promise<void>;
  /** 断开底层会话（webview 关 ws，page 关浏览器上下文由 Playwright 管）。 */
  dispose?(): void;
}

/** 原生 CDP 会话封装：发请求、收响应、监听事件（executionContextCreated）。 */
class CdpSession {
  private ws: WebSocket;
  private msgId = 0;
  private pending = new Map<number, {
    resolve: (v: any) => void;
    reject: (e: Error) => void;
    method: string;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private eventListeners: Array<(m: any) => void> = [];
  private closeListeners: Array<(error: Error) => void> = [];
  private opened = false;
  private terminal?: { code: string; detail?: string };
  private ready: Promise<void>;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private connectTimer?: ReturnType<typeof setTimeout>;

  // 期限只约束客户端观察，不取消服务端执行，也不触发输入重发。
  private static readonly CONNECT_TIMEOUT_MS = 5_000;
  private static readonly REQUEST_TIMEOUT_MS = 10_000;

  constructor(
    wsUrl: string,
    wsOrCtor?: WebSocket | (new (url: string, opts?: any) => WebSocket),
  ) {
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // 连接可能在首次调用之前失败，保留失败给调用者但不产生未处理拒绝。
    void this.ready.catch(() => undefined);
    // 允许测试直接注入现成 ws 实例（mock）；生产走真实 ws 构造器。
    if (wsOrCtor && typeof (wsOrCtor as WebSocket).on === 'function' && !isConstructor(wsOrCtor)) {
      this.ws = wsOrCtor as WebSocket;
    } else {
      const Ctor = (wsOrCtor as new (url: string, opts?: any) => WebSocket) ?? WebSocket;
      // 兼容箭头函数工厂（如测试 mock）：箭头不可 new，改为直接调用。
      const constructed = isConstructor(Ctor)
        ? new Ctor(wsUrl, { perMessageDeflate: false })
        : (Ctor as any)(wsUrl, [], { perMessageDeflate: false });
      this.ws = constructed as WebSocket;
    }
    this.ws.on('message', this.handleMessage);
    this.ws.on('open', this.handleOpen);
    this.ws.on('error', this.handleError);
    this.ws.on('close', this.handleClose);
    if (this.ws.readyState === WebSocket.OPEN) {
      // 已打开的注入连接也须在目标订阅 context 事件之后启用 Runtime。
      queueMicrotask(this.handleOpen);
    } else if (this.ws.readyState === WebSocket.CONNECTING) {
      this.connectTimer = setTimeout(() => this.end('CONNECT_TIMEOUT'), CdpSession.CONNECT_TIMEOUT_MS);
    } else {
      this.end('CLOSED');
    }
  }

  private failure(code: string, method?: string, sent = false, detail?: string): Error {
    const delivery = sent
      ? '未能读取软件响应'
      : '请求未发出，连接不可用';
    const Failure = sent ? MissingReplyError : Error;
    return new Failure(`WEBVIEW_CDP_${code}${method ? ` (${method})` : ''}: ${delivery}${detail ? `; ${detail}` : ''}`);
  }

  private handleOpen = () => {
    if (this.terminal || this.opened || this.ws.readyState !== WebSocket.OPEN) return;
    this.opened = true;
    clearTimeout(this.connectTimer);
    this.connectTimer = undefined;
    this.ws.off('open', this.handleOpen);
    // The first contextCreated can describe the shell. Do not bind a
    // screenshot or action until the initial document list has arrived.
    void this.send('Runtime.enable').then(this.resolveReady, error => {
      this.rejectReady(error);
      this.end('INIT_FAILED', error instanceof Error ? error.message : String(error));
    });
    void this.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
  };

  private handleMessage = (data: WebSocket.RawData) => {
    if (this.terminal) return;
    let m: any;
    try { m = JSON.parse(data.toString()); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (typeof m.id === 'number') {
      const request = this.pending.get(m.id);
      if (!request) return;
      // A matching id alone cannot acknowledge an action. CDP commands without data return {}.
      const hasError = Object.hasOwn(m, 'error');
      if (hasError && !Object.hasOwn(m, 'result') && typeof m.error?.message === 'string' && m.error.message.trim()) {
        this.settle(m.id, new Error(`${m.error.message} (${m.error.data ?? ''})`));
      } else if (hasError || !m.result || typeof m.result !== 'object' || Array.isArray(m.result)) {
        this.settle(m.id, this.failure('INVALID_REPLY', request.method, true, '响应格式无效'));
      } else {
        this.settle(m.id, undefined, m.result);
      }
      return;
    }
    if (typeof m.method === 'string') {
      for (const listener of this.eventListeners) {
        try { listener(m); } catch { /* 一个订阅者不能阻断其他事件或请求结算。 */ }
      }
    }
  };

  private handleError = (error: Error) => this.end('ERROR', error.message);
  private handleClose = () => {
    this.end('CLOSED', undefined, false);
    this.removeSocketListeners();
  };

  private removeSocketListeners() {
    this.ws.off('open', this.handleOpen);
    this.ws.off('message', this.handleMessage);
    this.ws.off('error', this.handleError);
    this.ws.off('close', this.handleClose);
  }

  private settle(id: number, error?: Error, result?: unknown) {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (error) entry.reject(error);
    else entry.resolve(result);
  }

  private end(code: string, detail?: string, stopSocket = true) {
    if (this.terminal) return;
    this.terminal = { code, detail };
    clearTimeout(this.connectTimer);
    this.connectTimer = undefined;
    const error = this.failure(code, undefined, false, detail);
    this.rejectReady(error);
    for (const [id, entry] of this.pending) {
      this.settle(id, this.failure(code, entry.method, true, detail));
    }
    for (const listener of this.closeListeners) {
      try { listener(error); } catch { /* 清理一个目标失败不能留下其他等待者。 */ }
    }
    this.closeListeners = [];
    this.eventListeners = [];
    this.ws.off('open', this.handleOpen);
    this.ws.off('message', this.handleMessage);
    if (!stopSocket || this.ws.readyState === WebSocket.CLOSED) {
      this.removeSocketListeners();
      return;
    }
    try {
      // CONNECTING 下 terminate 会异步发 error 再 close；保留这两个监听到 close，
      // 既接住 Node 的 error 事件，又不等待 ws.close 的关闭握手计时器。
      this.ws.terminate();
    } catch {
      this.removeSocketListeners();
    }
  }

  on(fn: (m: any) => void) {
    if (!this.terminal) this.eventListeners.push(fn);
  }

  onClose(fn: (error: Error) => void) {
    if (this.terminal) fn(this.failure(this.terminal.code, undefined, false, this.terminal.detail));
    else this.closeListeners.push(fn);
  }

  assertActive() {
    if (this.terminal) throw this.failure(this.terminal.code, undefined, false, this.terminal.detail);
  }

  canReuse(): boolean {
    return !this.terminal && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING);
  }

  async waitUntilReady(): Promise<void> {
    this.assertActive();
    await this.ready;
    this.assertActive();
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (!this.opened) await this.waitUntilReady();
    this.assertActive();
    if (this.ws.readyState !== WebSocket.OPEN) {
      this.end('CLOSED');
      this.assertActive();
    }
    // Only read budgets are scoped here. Cleanup must still release CDP handles.
    if (method !== 'Runtime.releaseObject' && method !== 'Runtime.releaseObjectGroup') beforeRead();
    const id = ++this.msgId;
    const payload = JSON.stringify({ id, method, params: params ?? {} });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settle(id, this.failure('REQUEST_TIMEOUT', method, true));
      }, CdpSession.REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, method, timer });
      try {
        this.ws.send(payload, (error?: Error) => {
          if (error) this.settle(id, this.failure('SEND_FAILED', method, true, error.message));
        });
      } catch (error) {
        // 已调用 send 的失败不能证明对端没有执行，禁止自动再发。
        this.settle(id, this.failure('SEND_FAILED', method, true, error instanceof Error ? error.message : String(error)));
      }
    });
  }

  close() {
    this.end('CLOSED');
  }
}

export class WebviewCdpTarget implements CdpTarget {
  readonly id: string;
  readonly type: TargetType = 'webview';
  private session: CdpSession;
  private contexts = new Map<number, ExecContext>();
  private uiContextId?: number;
  private contextWait?: {
    promise: Promise<void>;
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };

  constructor(
    id: string,
    private readonly wsUrl: string,
    wsCtor?: new (url: string, opts?: any) => WebSocket,
  ) {
    this.id = id;
    this.session = new CdpSession(wsUrl, wsCtor);
    this.session.on((m) => {
      if (m.method === 'Runtime.executionContextCreated') {
        const context = m.params?.context as ExecContext | undefined;
        if (typeof context?.id !== 'number') return;
        this.contexts.set(context.id, context);
        this.uiContextId = undefined;
        this.settleContextWait();
      } else if (m.method === 'Runtime.executionContextDestroyed') {
        const id = m.params?.executionContextId;
        this.contexts.delete(id);
        this.uiContextId = undefined;
      } else if (m.method === 'Runtime.executionContextsCleared') {
        this.contexts.clear();
        this.uiContextId = undefined;
      }
    });
    this.session.onClose((error) => {
      this.contexts.clear();
      this.uiContextId = undefined;
      this.settleContextWait(error);
    });
    // 注意：Runtime.enable 改由 CdpSession 在 ws 'open' 后发送，
    // 避免真机下"未 open 就发指令被丢弃"导致内层 context 永不抵达。
  }

  listContexts(): ExecContext[] {
    return [...this.contexts.values()];
  }

  canReuse(wsUrl: string): boolean {
    return wsUrl === this.wsUrl && this.session.canReuse();
  }

  private settleContextWait(error?: Error) {
    const wait = this.contextWait;
    if (!wait) return;
    this.contextWait = undefined;
    clearTimeout(wait.timer);
    if (error) wait.reject(error);
    else wait.resolve();
  }

  private waitForContext(): Promise<void> {
    if (this.contexts.size > 0) return Promise.resolve();
    if (!this.contextWait) {
      let resolve!: () => void, reject!: (error: Error) => void;
      const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
      const timer = setTimeout(() => {
        this.settleContextWait(new Error('WEBVIEW_NO_CONTEXT: 该 webview 暂无可用执行上下文'));
      }, 2_000);
      // 并发读取共享一次有界观察，context 到达或连接关闭时一并释放。
      this.contextWait = { promise, resolve, reject, timer };
    }
    return this.contextWait.promise;
  }

  /** Resolve by frame identity, never by the order in which execution worlds arrived.
   * Re-evaluate multiple frames on every operation: CSS can swap visibility without a navigation.
   */
  async pickContexts(): Promise<number[]> {
    await this.session.waitUntilReady();
    await this.waitForContext();
    this.session.assertActive();
    const frames = this.frameContexts();
    if (frames.size === 0) return [await this.resolveContext()];
    return [...frames.values()].map(context => context.id);
  }

  private frameContexts(): Map<string, ExecContext> {
    const frames = new Map<string, ExecContext>();
    for (const context of this.listContexts()) {
      const frame = context.auxData?.frameId;
      if (frame && (!frames.has(frame) || context.auxData?.isDefault)) frames.set(frame, context);
    }
    return frames;
  }

  private async resolveContext(hint?: number): Promise<number> {
    if (hint === undefined) return (await this.resolveWorld()).id;
    await this.session.waitUntilReady();
    return hint;
  }

  // Resolve the creation event once. Re-looking it up by number after any
  // await (including releaseObjectGroup) may substitute a different document.
  private async resolveWorld(): Promise<ExecContext> {
    await this.session.waitUntilReady();
    const cached = this.uiContextId === undefined ? undefined : this.contexts.get(this.uiContextId);
    if (cached) return cached;

    // 内层 UI 可能延迟创建；事件唤醒避免轮询，并允许关闭立即打断等待。
    await this.waitForContext();
    this.session.assertActive();
    const frames = this.frameContexts();
    if (frames.size > 1) return this.documentContext(frames);
    const contexts = this.listContexts();
    // Older peers expose world IDs but no distinct frame metadata.
    const inner = contexts.find((c) => !c.auxData?.isDefault);
    const chosen = inner ?? contexts[0];
    if (!chosen) throw new Error('WEBVIEW_NO_CONTEXT: 该 webview 暂无可用执行上下文');
    this.uiContextId = chosen.id;
    return chosen;
  }

  private async documentContext(frames: Map<string, ExecContext>): Promise<ExecContext> {
    // The target's default world is the outer document. Retain the actual element
    // during lookup so identical names/URLs and frame tree order are irrelevant.
    const group = 'atg-frame-' + randomUUID();
    try {
      const frame = rendererResult(await this.session.send('Runtime.evaluate', {
        expression: GUEST_FRAME_SOURCE, objectGroup: group, returnByValue: false, timeout: 2_000,
        contextId: (frames.get(this.id) ?? frames.values().next().value)?.id,
      }));
      let frameId = this.id;
      if (frame.objectId) {
        const { node } = await this.session.send('DOM.describeNode', { objectId: frame.objectId, depth: 0 });
        frameId = node?.frameId;
      }
      const context = frames.get(frameId);
      if (!context || this.contexts.get(context.id) !== context) throw new Error('内嵌页面已变化，请重新观察');
      return context;
    } finally {
      await this.session.send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => undefined);
    }
  }

  private scopedExpression(ctx: number, expression: string): string {
    // Recorder and picker installs contain multiple statements. Preserve their script completion value.
    return this.uiContextId === ctx ? expression : requireGuestDocument(asPlaywrightExpression(expression));
  }

  /** 暴露给测试/上层：返回当前内层 UI context id（无则解析并缓存）。 */
  async findUiContext(): Promise<number> {
    return this.resolveContext();
  }

  /** A numeric ID may be reused after navigation. Keep the creation event itself. */
  async screenshotContext(): Promise<ExecContext> {
    const world = await this.resolveWorld();
    this.screenshotRealm(world);
    return world;
  }

  private screenshotRealm(world: ExecContext) {
    return this.liveRealm(world, 'CDP_SCREENSHOT_FAILED: 截图文档已变化');
  }

  /** Called immediately before dispatch, including after releasing lookup objects. */
  private liveRealm(world: ExecContext, changed = '内嵌页面已变化，请重新观察') {
    if (this.contexts.get(world.id) !== world) throw new Error(changed);
    return world.uniqueId ? { uniqueContextId: world.uniqueId } : { contextId: world.id };
  }

  /** document.open() can keep the execution context and Document, but replace its entire tree. */
  async pinScreenshotDocument(): Promise<GuestScreenshotDocument> {
    const world = await this.screenshotContext();
    const objectGroup = 'atg-document-' + randomUUID();
    const release = async () => {
      await this.session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    };
    try {
      const { objectId } = rendererResult(await this.session.send('Runtime.evaluate', {
        expression: '({ doc: document, root: document.documentElement })',
        ...this.screenshotRealm(world), objectGroup, returnByValue: false, timeout: 2_000,
      }));
      this.screenshotRealm(world);
      if (!objectId) throw new Error('CDP_SCREENSHOT_FAILED: 无法确认内嵌文档');
      return { world, objectId, release };
    } catch (error) {
      await release();
      this.screenshotRealm(world);
      throw error;
    }
  }

  /** A hidden original document can still need cleanup. Its replacement must never be touched. */
  async evaluateInDocument<T>(doc: GuestScreenshotDocument, source: string, mode: DocumentUse = 'visible'): Promise<T> {
    if (mode !== 'cleanup' && await this.screenshotContext() !== doc.world) {
      throw new Error('CDP_SCREENSHOT_FAILED: 绘制高亮前内嵌文档已变化');
    }
    const expression = mode === 'cleanup' ? source : this.scopedExpression(doc.world.id, source);
    return this.callDocument<T>(doc, expression, mode);
  }

  /** Cancel on the original handle even when the guest is now hidden. */
  async cancelScreenshotObservation(doc: GuestScreenshotDocument) {
    await releaseObservation(() =>
      this.callDocument(doc, '(evidence => (evidence.controller ??= new AbortController()).abort())', 'subject'));
  }

  private async callDocument<T>(doc: GuestScreenshotDocument, expression: string, mode: DocumentUse = 'visible'): Promise<T> {
    this.screenshotRealm(doc.world);
    const bindSubject = mode === 'subject' || mode === 'action';
    const result = this.session.send('Runtime.callFunctionOn', {
      objectId: doc.objectId, returnByValue: true, awaitPromise: true,
      functionDeclaration: `function () {
        if (this.doc !== document || this.root !== document.documentElement) throw new Error('截图文档已变化');
        return ${asPlaywrightExpression(expression)}${bindSubject ? '(this)' : ''};
      }`,
    }).then(reply => {
      this.releaseException(reply);
      return rendererResult(reply).value as T;
    });
    // Only a read needs the same document after the call. A write can legitimately
    // navigate. Losing its connection also clears contexts before its promise settles.
    if (mode === 'action') return actionReceipt(result);
    try {
      return await result;
    } finally {
      this.screenshotRealm(doc.world);
    }
  }

  private async expressionWorld() {
    await this.session.waitUntilReady();
    await this.waitForContext();
    this.session.assertActive();
    // Recorder worlds can see the DOM, but not the page's own JS state. Never
    // substitute one for a missing default world, even for a single document.
    const frames = this.frameContexts();
    const world = frames.size > 1 ? await this.documentContext(frames) : frames.values().next().value;
    if (!world?.auxData?.isDefault || !world.uniqueId || this.contexts.get(world.id) !== world) {
      throw new Error('无法确认内嵌页面的默认执行上下文，未读取表达式');
    }
    return world;
  }

  async readExpression(source: string): Promise<boolean> {
    const world = await this.expressionWorld();
    const reply = await this.session.send('Runtime.evaluate', { uniqueContextId: world.uniqueId, ...expressionRequest(source) });
    try {
      const passed = expressionResult(reply);
      if (this.contexts.get(world.id) !== world || await this.expressionWorld() !== world) {
        throw new Error('只读表达式读取期间内嵌页面的执行上下文已变化');
      }
      return passed;
    } finally {
      this.releaseException(reply);
    }
  }

  async evaluate<T = unknown>(expr: string, ctxId?: number): Promise<T> {
    if (ctxId !== undefined) return this.evaluateValue<T>(await this.resolveContext(ctxId), expr);
    const world = await this.resolveWorld();
    return this.evaluateValue<T>(world, this.scopedExpression(world.id, expr));
  }

  /** Resolving a document may itself query the renderer. Only the final request can write. */
  async evaluateAction<T = unknown>(expr: string): Promise<T> {
    const world = await this.resolveWorld();
    return actionReceipt(this.evaluateValue<T>(world, this.scopedExpression(world.id, expr)));
  }

  private async evaluateValue<T>(world: ExecContext | number, expression: string): Promise<T> {
    const ctx = typeof world === 'number' ? world : world.id;
    const r = await this.session.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      ...(typeof world === 'number' ? { contextId: ctx } : this.liveRealm(world)),
      // Limit synchronous work in a multi-frame renderer, including host-defined property accessors.
      ...(this.uiContextId === ctx ? {} : { timeout: 3_000 }),
    });
    this.releaseException(r);
    return rendererResult(r).value as T;
  }

  // By-value reads can still retain error handles. Release both without waiting
  // for another reply or replacing the original error.
  private releaseException(reply: {
    result?: { objectId?: string };
    exceptionDetails?: { exception?: { objectId?: string } };
  }): void {
    if (!reply?.exceptionDetails) return;
    const handles = new Set([reply.result?.objectId, reply.exceptionDetails.exception?.objectId]);
    for (const objectId of handles) {
      if (objectId) void this.session.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
    }
  }

  async hover(loc: Locator, scope?: GuestScope, original?: GuestScreenshotDocument): Promise<void> {
    const reader = `(expected => {
      const read = ${hoverSubjectReader(loc)};
      const node = read();
      if (expected && node !== expected) throw new Error('预拍后悬停对象已变化，未执行操作');
      node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      return () => (${ELEMENT_CLICK_POINT_SOURCE})(read());
    })`;
    const source = original ? reader : reader + '()';
    await this.withPointReader(scope?.bind(source) ?? source, false, scope?.verify, undefined, original);
  }

  async clickWithPointReader(
    source: string, waitForAppearance = false, verifyOwner?: () => Promise<void>, original?: GuestScreenshotDocument,
  ): Promise<void> {
    await this.withPointReader(source, waitForAppearance, verifyOwner, point => this.mouseClick(point.x, point.y), original);
  }

  /** Retain the original renderer subject through hover. Explicit hover never supplies a press callback. */
  private async withPointReader(
    source: string, waitForAppearance: boolean, verifyOwner?: () => Promise<void>,
    press?: (point: Pick<ClickPoint, 'x' | 'y'>) => Promise<void>,
    original?: GuestScreenshotDocument,
  ): Promise<void> {
    const world = await this.resolveWorld();
    const objectGroup = 'atg-click-' + randomUUID();
    let releaseGroup = true;
    try {
      const result = await acquireClickSubject(async () => {
        const value = await this.retainLookup(world, objectGroup, source, original);
        return value.value === null ? null : value;
      }, waitForAppearance);
      // A primitive crosses CDP by value even with returnByValue:false, without allocating a handle.
      if (typeof result.value === 'string') {
        releaseGroup = false;
        if (!press) throw new Error('WEBVIEW_HOVER: 无法保留悬停对象');
        const point = JSON.parse(result.value) as Pick<ClickPoint, 'x' | 'y'>;
        if (verifyOwner) await verifyOwner();
        this.liveRealm(world);
        await press(point);
        return;
      }
      const objectId = result.objectId;
      if (!objectId) throw new Error(press ? 'WEBVIEW_CLICK: 无法保留点击对象' : 'WEBVIEW_HOVER: 无法保留悬停对象');
      const readPoint = async () => {
        // Hover can hide the host tab even when the old guest DOM remains intact.
        if (verifyOwner) await verifyOwner();
        this.liveRealm(world);
        const reply = await this.session.send('Runtime.callFunctionOn', {
          objectId, objectGroup,
          functionDeclaration: this.uiContextId === world.id ? 'function () { return this(); }' : NESTED_GUEST_POINT,
          returnByValue: true,
        });
        return rendererResult(reply).value as ClickPoint;
      };
      const point = await hoverOwnedPoint(readPoint, p => {
        this.liveRealm(world);
        return this.mouseMove(p.x, p.y);
      });
      this.liveRealm(world);
      await press?.(point);
    } finally {
      // CDP also creates handles for thrown renderer exceptions, including failed initial lookups.
      if (releaseGroup) await this.session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  async snapshot(): Promise<SerializedNode[]> {
    return this.evaluate<SerializedNode[]>(SNAPSHOT_COLLECT);
  }

  async pageText(selector?: string): Promise<string | null> {
    return readPageText(this, selector);
  }

  /** A native guest's top-level surface has its own pixels even while the host owns keyboard focus. */
  async captureViewport(options: { element?: Locator; fullPage?: boolean }, doc: GuestScreenshotDocument): Promise<Buffer> {
    const context = await this.screenshotContext();
    if (context !== doc.world) {
      throw new Error('CDP_SCREENSHOT_FAILED: 高亮期间内嵌文档已变化');
    }
    const measure = () => this.callDocument<GuestViewport>(doc, GUEST_VIEWPORT_SOURCE);
    const viewport = await measure();
    if (options.fullPage && !options.element && !viewport.whole) {
      throw new Error('CDP_SCREENSHOT_FULLPAGE_UNSUPPORTED: 内嵌页面超过视口，无法确认完整文档的像素');
    }
    const capture = async () => {
      // captureBeyondViewport can tile or omit objects in Electron. Crop the guest's actual viewport.
      const reply = await this.session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      if (typeof reply.data !== 'string' || !reply.data) throw new Error('CDP_SCREENSHOT_FAILED: 内嵌页未返回 PNG');
      // A preloaded inner document can replace the visible shell without navigation.
      const current = await measure();
      if (JSON.stringify(current) !== JSON.stringify(viewport)) {
        throw new Error('CDP_SCREENSHOT_FAILED: 拍摄期间内层文档或视口已变化');
      }
      return Buffer.from(reply.data, 'base64');
    };
    if (!options.element) {
      const png = await capture();
      return viewport.root ? png : cropViewport(png, viewport.viewport, viewport.clip);
    }

    const expression = imageElementSource(options.element, `
      if (!el || !visibleOf(el)) throw new Error('CDP_SCREENSHOT_ELEMENT: 未找到可见的截图元素');
      const measure = () => {
        if (!el.isConnected || el.ownerDocument !== document || !visibleOf(el)) return null;
        const { x, y, width, height } = el.getBoundingClientRect();
        const visual = window.visualViewport;
        if (x < 0 || y < 0 || x + width > innerWidth || y + height > innerHeight ||
            (visual && (visual.scale !== 1 || visual.offsetLeft || visual.offsetTop))) return null;
        return { box: {x, y, width, height}, viewport: {width: innerWidth, height: innerHeight},
          scrollX, scrollY, dpr: devicePixelRatio, visualWidth: visual?.width, visualHeight: visual?.height };
      };
      const original = measure();
      if (!original) throw new Error('CDP_SCREENSHOT_ELEMENT: 元素未完整显示在可确认的视口中');
      const signature = JSON.stringify(original);
      // Observe every rendered frame. A periodic movement can return to its starting position by the final read.
      return new Promise((ready, reject) => {
        let samples = 0, frame, changed = false;
        const failure = () => new Error('CDP_SCREENSHOT_ELEMENT: 截图期间元素、位置或视口发生变化，无法确认像素');
        const stop = () => { cancelAnimationFrame(frame); clearTimeout(timer); };
        const invalidate = () => { changed = true; stop(); reject(failure()); };
        const finish = () => {
          stop();
          if (changed || JSON.stringify(measure()) !== signature) throw failure();
          return original;
        };
        const tick = () => {
          if (JSON.stringify(measure()) !== signature) return invalidate();
          if (++samples === 2) ready(finish);
          frame = requestAnimationFrame(tick);
        };
        // If the CDP peer goes away the renderer still releases its observer.
        const timer = setTimeout(invalidate, 5000);
        frame = requestAnimationFrame(tick);
      });
    `);
    const objectGroup = 'atg-screenshot-' + randomUUID();
    try {
      const { objectId } = rendererResult(await this.session.send('Runtime.evaluate', {
        expression, ...this.screenshotRealm(context), objectGroup, awaitPromise: true, returnByValue: false,
      }));
      if (!objectId) throw new Error('CDP_SCREENSHOT_ELEMENT: 无法保留截图对象');
      const finish = () => this.session.send('Runtime.callFunctionOn', {
        objectId, functionDeclaration: 'function () { return this(); }', returnByValue: true,
      });
      const png = await capture().catch(async error => {
        await finish().catch(() => undefined);
        throw error;
      });
      const proof = rendererResult(await finish()).value as { viewport: { width: number; height: number }; box: CssBox };
      return cropViewport(png, viewport.viewport, projectElement(viewport, proof.viewport, proof.box));
    } finally {
      await this.session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  /** 保留已经确认的副作用阶段，避免后续请求未发送被误解为整个动作可安全重发。 */
  private partialActionFailure(action: string, confirmed: string, error: unknown): Error {
    const reason = error instanceof Error ? error.message : String(error);
    return new UnconfirmedActionError(
      `WEBVIEW_${action}: ${confirmed}；动作部分派发且未完整完成，整体执行结果未确认，不可安全重发；后续请求失败：${reason}`,
      { cause: error },
    );
  }

  async fill(locator: Locator | string, value: string): Promise<void> {
    // Low-level callers may still supply a selector; Script and MCP keep their complete locator.
    const target = typeof locator === 'string'
      ? (locator.startsWith('xpath=') ? { xpath: locator } : { css: locator })
      : locator;
    await this.evaluateAction(nativeFillSource(target, value));
  }

  /** A retained lookup runs synchronously against the pinned document. Resolving
   * a fresh handle after a separate identity check could select its replacement. */
  private async retainLookup(world: ExecContext, objectGroup: string, source: string, original?: GuestScreenshotDocument) {
    const expression = this.scopedExpression(world.id, source);
    const options = { objectGroup, returnByValue: false };
    if (!original) {
      return rendererResult(await this.session.send('Runtime.evaluate', {
        ...this.liveRealm(world), expression, ...options, ...(this.uiContextId === world.id ? {} : { timeout: 3_000 }),
      }));
    }
    this.screenshotRealm(original.world);
    if (world !== original.world) throw new Error('预拍后操作界面已变化，未执行操作');
    const result = await this.session.send('Runtime.callFunctionOn', {
      objectId: original.objectId, ...options,
      functionDeclaration: `function () {
        if (this.doc !== document || this.root !== document.documentElement || !this.subject?.isConnected)
          throw new Error('预拍后操作对象已变化，未执行操作');
        return ${asPlaywrightExpression(expression)}(this.subject, this);
      }`,
    });
    this.screenshotRealm(original.world);
    return rendererResult(result);
  }

  async selectFile(locator: Locator, files: readonly string[], scope?: GuestScope, original?: GuestScreenshotDocument): Promise<void> {
    const { expression: lookup, paths, confirm } = prepareFileSelection(locator, files);
    const expression = scope?.bind(lookup) ?? lookup;
    const world = await this.resolveWorld();
    const objectGroup = 'atg-file-' + randomUUID();
    try {
      // Keep the object in this UI context. Only the browser command receives the host paths.
      const source = original ? `expected => {
        const input = (${expression});
        if (input !== expected) throw new Error('预拍后文件输入控件已变化，未执行操作');
        return input;
      }` : expression;
      const { objectId } = await this.retainLookup(world, objectGroup, source, original);
      if (!objectId) throw new Error('SELECT_FILE: 无法保留文件输入控件');
      if (scope) {
        await scope.verify();
        this.liveRealm(world);
        rendererResult(await this.session.send('Runtime.callFunctionOn', {
          objectId, objectGroup, returnByValue: true,
          functionDeclaration: `function () { (${confirm})(this); }`,
        }));
      }
      this.liveRealm(world);
      await dispatchFileSelection(async () => {
        const reply = await this.session.send('DOM.setFileInputFiles', { objectId, files: paths });
        if (!reply || typeof reply !== 'object') throw new Error('缺少浏览器确认');
      });
    } finally {
      // Failed renderer lookups may also hold an exception object in the group.
      await this.session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  dispose() {
    this.session.close();
  }

  /** Establish hover before rechecking which action owns the raw webview pointer position. */
  async mouseMove(x: number, y: number): Promise<void> {
    await this.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  }

  /** webview 内层没有 Playwright 指针，用 CDP Input 在坐标点一下。 */
  async mouseClick(x: number, y: number): Promise<void> {
    await actionReceipt(this.session.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    }));
    try {
      await this.session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        clickCount: 1,
      });
    } catch (error) {
      throw this.partialActionFailure('CLICK', '已确认按下鼠标', error);
    }
  }
}

/**
 * page 目标的 CdpTarget 实现：委托 Playwright Page 的 evaluate。
 * 保持 page 路径稳定（Playwright 对主窗口控制成熟），仅 webview 走 native CDP。
 * 这是 OCP 的体现：新增目标类型只需新增一个 CdpTarget 实现，操作核心不变。
 */
export class PlaywrightPageTarget implements CdpTarget {
  readonly id: string;
  readonly type: TargetType = 'page';
  private page: Page;

  constructor(id: string, page: Page) {
    this.id = id;
    this.page = page;
  }

  listContexts(): ExecContext[] {
    // Playwright Page 默认单一主 context。
    return [{ id: 0, auxData: { isDefault: true } }];
  }

  readExpression(source: string): Promise<boolean> {
    return readPageExpression(this.page, source);
  }

  async evaluate<T = unknown>(expr: string, _ctxId?: number): Promise<T> {
    // Playwright 把 string 当表达式。注入脚本是多段语句，必须经 asPlaywrightExpression
    // 才能在 VS Code 主窗口（page 目标，含右侧聊天）装上监听。
    return this.page.evaluate(asPlaywrightExpression(expr)) as Promise<T>;
  }

  evaluateAction<T = unknown>(expr: string): Promise<T> {
    return pageWriteReceipt(this.evaluate<T>(expr));
  }

  async snapshot(): Promise<SerializedNode[]> {
    return this.evaluate<SerializedNode[]>(SNAPSHOT_COLLECT);
  }

  async pageText(selector?: string): Promise<string | null> {
    return readPageText(this, selector);
  }

  async fill(locatorExpr: string, value: string): Promise<void> {
    await this.page.evaluate(
      ({ locatorExpr, value }) => {
        const e = document.querySelector(locatorExpr) as HTMLElement | null;
        if (!e) throw new Error(`PAGE_FILL: 未找到元素 ${locatorExpr}`);
        e.focus();
        const tag = e.tagName.toLowerCase();
        if (tag === 'input' || tag === 'textarea') {
          const proto = Object.getPrototypeOf(e);
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(e, value);
          else (e as HTMLInputElement).value = value;
        } else {
          e.textContent = value;
        }
        e.dispatchEvent(new Event('input', { bubbles: true }));
        e.dispatchEvent(new Event('change', { bubbles: true }));
      },
      { locatorExpr, value },
    );
  }

  dispose() {
    /* Page 生命周期由 Playwright Browser 管理，这里不关。 */
  }
}

/** 回退路径 B 的子 frame webview：委托 Playwright Frame 的 evaluate。 */
export class PlaywrightFrameTarget implements CdpTarget {
  readonly id: string;
  readonly type: TargetType = 'webview';
  private frame: Frame;

  constructor(id: string, frame: Frame, private readonly confirmAccess?: () => Promise<void>) {
    this.id = id;
    this.frame = frame;
  }

  listContexts(): ExecContext[] {
    return [{ id: 0, auxData: { isDefault: true } }];
  }

  readExpression(source: string): Promise<boolean> {
    // Keep the existing visibility and modal checks inside the read deadline.
    const verifyHost = () => this.evaluate(bindFrameOperation('true'));
    return readPageExpression(this.frame.page(), source, this.frame, verifyHost);
  }

  // Frame survives navigation. A plain JSHandle belongs to its original world
  // and cannot be adopted into a replacement document like a DOM element.
  private async inDocument<T>(run: (world: JSHandle<{ doc: Document }>) => Promise<T>): Promise<T> {
    const world = await this.frame.evaluateHandle(() => ({ doc: document }));
    try {
      beforeRead();
      await this.confirmAccess?.();
      beforeRead();
      return await run(world);
    } finally {
      await world.dispose().catch(() => undefined);
    }
  }

  async evaluate<T = unknown>(expr: string, _ctxId?: number): Promise<T> {
    return this.inDocument(world => world.evaluate(asPlaywrightExpression(expr)) as Promise<T>);
  }

  evaluateAction<T = unknown>(expr: string): Promise<T> {
    return this.inDocument(world => pageWriteReceipt(world.evaluate(asPlaywrightExpression(expr)) as Promise<T>));
  }

  async snapshot(): Promise<SerializedNode[]> {
    return this.evaluate<SerializedNode[]>(SNAPSHOT_COLLECT);
  }

  async pageText(selector?: string): Promise<string | null> {
    return readPageText(this, selector);
  }

  async fill(locatorExpr: string, value: string): Promise<void> {
    await this.inDocument(world => world.evaluate(
      ({ doc }, { locatorExpr, value }) => {
        const e = doc.querySelector(locatorExpr) as HTMLInputElement | null;
        if (!e) throw new Error(`FRAME_FILL: 未找到元素 ${locatorExpr}`);
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value')?.set;
        if (setter) setter.call(e, value);
        else (e as unknown as HTMLDivElement).textContent = value;
        e.dispatchEvent(new Event('input', { bubbles: true }));
        e.dispatchEvent(new Event('change', { bubbles: true }));
      },
      { locatorExpr, value },
    ));
  }

  dispose() {
    /* Frame 生命周期由 Playwright 管理。 */
  }
}
