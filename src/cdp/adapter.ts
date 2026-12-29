// CDP 适配层：基于 Playwright connectOverCDP 控制 Electron 应用。
// 设计依据：docs/design/design.md §5；错误需带明确错误码，不静默崩溃（§8-5）。

import { PickBinding, pickOwner, PICK_READY_MS } from './pick-binding';
import { actionReceipt } from './action-outcome';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { chromium, type Browser, type Frame, type Page } from 'playwright';
import WebSocket from 'ws';
import type { Locator, Script } from '../types/step';
import { DEFAULT_WAIT_UNTIL_TIMEOUT_MS } from '../types/step';
import type { RunResult } from '../types/run';
import { runCli } from '../cli';
export type { Locator } from '../types/step';
import type { InteractionEvent, RecordingUpdate } from '../recorder/recorder';
import { appendRecordingEvent, emitRecordingEvent, isCapturedInteraction } from '../recorder/recorder';
import {
  timedRecordDrain, REC_STATS_DRAIN,
  REC_ACTIVE_OFF, highlightPaintSource, CLICK_HIGHLIGHT_PAINT, HIGHLIGHT_CLEAR, HIGHLIGHT_ALIGNED, sanitizeLocator,
  normalizeHighlightResult, type HighlightPaintResult,
} from '../recorder/inject';
import { buildCoverage, normalizeStats, type RecordingCoverage, type TargetCoverage } from '../recorder/coverage';
import {
  enumerateTargets,
  uniqueRunPage,
  type RawCdpTarget,
  findTarget,
  mainTarget,
  resolveImageLocator,
  locatorToSelector,
  clickOnPage,
  hoverOnPage,
  withClickOnPage,
  type ClickAttempt,
  fillOnPage,
  type TargetEntry,
  type TargetInfo,
} from './targets.js';
import { PlaywrightFrameTarget, PlaywrightPageTarget, WebviewCdpTarget } from './webview-session';
import { hasLongExactCaption } from './long-caption';
import { frameResolver } from './frame-target';
import { assertEmbeddedAccess } from './embedded-frames';
import { RecordingFrames } from './recording-frames';
import { hasExactClickSubject, hasRecordedButtonPosition, readElementSource, SNAPSHOT_COLLECT, textConditionSource, textObservationSource } from './dom-query';
import { textConditionResult, type TextRequest, type TextObservation } from './text-observation';
import { nativeClickPointReader, nativeClickSubjectSource } from './native-click';
import { REQUIRE_VISIBLE_FRAME_HOSTS } from './frame-hit-point';
import { captureFrameViewport, FrameLayerInspectionRequired } from './frame-screenshot';
import { captureReconnectedFrame } from './reconnected-frame';
import { bindActionSubject, pinScreenshotDocument, type ActionSubject } from './screenshot-document';
import { bindGuestOperation, guestScope } from './guest-owner';
import { nativeFillSource } from './native-fill';
import { nativeSelectSource, nativeOptionsSource } from './native-select';
import type { RestoreWindowRequest, WindowState } from './window-restore';
import { restoreNativeWindow } from './native-window';
import type { OptionsRequest, OptionsPage } from './option-observation';
import { selectFileOnPage } from './native-file';
import { acquireActivity, assertIdle } from '../session/activity';
import { currentRunTarget, currentStepResources, insideRootRun, registerRunTargets, selectRunTarget, stepTargetVerifier } from '../session/run-context';
import { probeLiveCdpPort, parseCdpProbeList } from '../ui/cdp-port';
import { resolveHostJudge } from '../vision/host';
import { chooseFreePort, ownedBrowserEndpoint, requireRunningLauncher, spawnTargetProcess, TargetReadinessTimeout, waitForTargetReady } from './launch-process';

export type { TargetInfo, TargetType } from './targets.js';

export const DEFAULT_CDP_PORT = 9222;

/** 错误转短消息（只用于诊断输出，不改变控制流）。 */
function errMsg(err: unknown): string {
  return err instanceof Error ? (err.message || err.name) : String(err);
}

/** A native guest captures its own viewport. An unknown surface must never fall back to the host. */
export function highlightLayerMismatch(entry: { page?: unknown; target?: unknown } | undefined): boolean {
  return !!entry && !entry.page && !(entry.target instanceof WebviewCdpTarget);
}

/** 快照节点：可交互元素清单（UC-02 雏形）。 */
export type SerializedNode = {
  role?: string;
  name?: string;
  text?: string;
  tag?: string;
  testId?: string;
  enabled?: boolean;
  visible?: boolean;
  /** 视觉 rect（M2）：渲染坐标与尺寸，DOM 树无此信息。 */
  rect?: { x: number; y: number; width: number; height: number };
};

/** 视觉位置：基于渲染进程的 bounding box + 视口判定（M2 §3.2）。 */
export type VisualRect = {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  /** 元素整体是否落在视口内（M2 视觉断言用）。 */
  inViewport: boolean;
  /** CSS 视口宽（给预览 overlay 做 object-fit 映射）。 */
  viewportWidth?: number;
  /** CSS 视口高。 */
  viewportHeight?: number;
  devicePixelRatio?: number;
};

export type ScreenshotOptions = {
  target?: string;
  element?: Locator;
  fullPage?: boolean;
  /**
   * 落盘路径（可选）：提供则将截图写入该文件并返回其路径（除 Buffer 外）。
   * 不提供则仅返回 Buffer。用于人工验证（见 test/reports/ 或自定义目录）。
   */
  savePath?: string;
  /** 拍摄前在靶机上画出定位框，高亮成为 PNG 像素（舞台缩放不再映射坐标）。 */
  highlight?: Locator;
};

/**
 * 可视化能力派生接口（ISP：避免让所有 CdpAdapter 强制实现截图/视觉定位）。
 * 仅"可视化场景"的实现（如 PlaywrightCdpAdapter）实现本接口（M2 §4 偿还 ISP 债）。
 */
export interface VisualCapable {
  screenshot(opts?: ScreenshotOptions): Promise<Buffer>;
  locateVisual(loc: Locator): Promise<VisualRect>;
  /** 上一次 screenshot 的高亮绘制结果（画没画上、为什么没画上）。可选：旧实现无此能力。 */
  lastHighlightStatus?(): HighlightPaintResult | null;
}

/**
 * 录制能力派生接口（ISP：仅"录制场景"的实现才需具备）。
 * M3 可视化 UI 编辑壳的内置录制功能依赖此能力；非录制适配器无需实现。
 */
export interface Recordable {
  /** 在当前 target 注入交互监听，开始捕获用户操作。 */
  startRecording(): void;
  /** 停止监听并异步收集期间捕获的交互事件（抽象 InteractionEvent，与具体事件源解耦）。 */
  stopRecording(): Promise<InteractionEvent[]>;
  /** 立刻对账一次：把各 target 的注入层统计与「哪些 target 已注入」合成覆盖率结论。可选：旧实现无此能力。 */
  collectRecordingCoverage?(): Promise<RecordingCoverage>;
  /**
   * 上一次 stopRecording 时的覆盖率结论（未录制/未收集为 null）。
   * 允许同步或 Promise：本地内核直接返回，WS 桥内核要跨进程取（与其它内核方法同一处差异）。
   */
  lastRecordingCoverage?(): RecordingCoverage | null | Promise<RecordingCoverage | null>;
}

/**
 * 点选能力派生接口（ISP，spec §2.3）：仅"点选场景"的实现才需具备。
 * waitUntil/assert/选择组条件共用一套点选子模式，命中后回调一次性触发。
 * 旧内核可不实现，UI 侧点选按钮据此降级为禁用。
 */
export interface Pickable {
  /** 进入点选态：注入一次性监听，用户在靶机点击元素后回调 onPick 并自动停止。 */
  startPick(onPick: (locator: Locator, targetId?: string) => void, onUnavailable?: () => void): void | Promise<void>;
  /** 取消点选：移除监听，丢弃未命中的会话。 */
  cancelPick(): void | Promise<void>;
}

export type ConnectOptions = {
  port?: number;
  appPath?: string;
  launchArgs?: string[];
};
export type SelectOptions = { by?: 'value' | 'label' };

/** Runtime identity of the committed CDP connection, independent of launch requests. */
export type CdpConnectionState = { connected: boolean; connectedPort?: number };

export interface CdpAdapter {
  // opts 可选：默认端口 9222（测试契约 test/cdp.test.ts 以无参形式调用）。
  connect(opts?: ConnectOptions): Promise<void>;
  disconnect(): Promise<void>;
  getConnectionState?(): CdpConnectionState;
  onConnectionChanged?(listener: (state: CdpConnectionState) => void): () => void;
  listTargets(): TargetInfo[];
  selectTarget(id: string): void;
  click(loc: Locator): Promise<void>;
  fill(loc: Locator, value: string): Promise<void>;
  select(loc: Locator, option: string, options?: SelectOptions): Promise<void>;
  /** Only the local executor passes preflighted absolute paths to the browser owner. */
  selectFile?(locator: Locator, files: readonly string[]): Promise<void>;
  hover(loc: Locator): Promise<void>;
  wait(opts: { text?: string; durationMs?: number }): Promise<void>;
  eval(code: string, intent?: 'action'): Promise<unknown>;
  /** Guarded, synchronous condition. A missing capability must not fall back to eval. */
  readExpression?(source: string): Promise<boolean>;
  snapshot(): Promise<SerializedNode[]>;
  /** Remote adapters select and capture on the process that owns the renderer. */
  snapshotTarget?(id: string): Promise<SerializedNode[]>;
  /** Read a single explicit renderer without changing the cursor used by other clients. */
  readText?(request: TextRequest): Promise<TextObservation>;
  restoreWindow?(request: RestoreWindowRequest): Promise<WindowState>;
  readOptions?(request: OptionsRequest): Promise<OptionsPage>;
  /** A complete query returns null for no match or a node with boolean visibility. */
  readonly completeElementQuery?: true;
  /** A remote owner can evaluate these conditions with its local adapter's actual capabilities. */
  checkElement?(kind: 'visible' | 'exists', loc: Locator): Promise<boolean>;
  query(loc: Locator): Promise<unknown>;
  /**
   * 整页可读文本（含非交互元素，如无 role 的 div/p/span 里的状态提示）。
   *
   * 为什么单独开一个语义方法而不是让断言层自己 eval：snapshot() 的 SELECTOR 只收可交互
   * 元素，而"操作后出现的新结果"最常见的载体恰恰是不可交互的纯文本节点。文本查询属于
   * 适配层的职责（怎么取值、走哪个 context），断言层只该消费语义结果。
   *
   * selector 给出时只取该子树；底层取不到（如 webview context 未就绪）返回 null，
   * 由调用方决定降级，不抛。
   */
  pageText?(selector?: string): Promise<string | null>;
}

const pendingSnapshotReads = new WeakMap<CdpAdapter, Promise<void>>();

/** Legacy injected adapters may consult their selected target after an asynchronous operation. */
export async function readTargetSnapshot(adapter: CdpAdapter, id: unknown): Promise<SerializedNode[]> {
  if (typeof id !== 'string' || !id.trim()) throw new Error('目标界面 ID 必须是非空字符串');
  if (adapter.snapshotTarget) return adapter.snapshotTarget(id);
  const previous = pendingSnapshotReads.get(adapter) ?? Promise.resolve();
  const read = previous.then(async () => {
    await adapter.selectTarget(id);
    return adapter.snapshot();
  });
  const settled = read.then(() => {}, () => {});
  pendingSnapshotReads.set(adapter, settled);
  try { return await read; }
  finally {
    if (pendingSnapshotReads.get(adapter) === settled) pendingSnapshotReads.delete(adapter);
  }
}

/** 带错误码的适配层异常，便于上层区分处理（design.md §8-5）。 */
export class CdpError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public override readonly cause?: unknown,
  ) {
    super(`${code}: ${message}`);
    this.name = 'CdpError';
  }
}

type RecordingCycle = {
  frames: RecordingFrames;
  pendingReads: Set<string>;
  history: RecordingUpdate[];
  lastFillToken?: string;
  incomplete?: string;
  flushReady?: () => void;
  merged: Map<string, number>;
  interrupted: Promise<void>;
  interrupt: () => void;
};

/** A departed host has no parent to receive its undrained buffer. Wrappers can
 * change on refresh, so compare the underlying page or guest session. */
function reconcileRecordingHosts(
  cycle: RecordingCycle, previous: TargetEntry[], targets: TargetEntry[], injected: Set<string>,
) {
  if (targets === previous) return;
  const current = new Map(targets.filter(t => !t.frame).map(t => [t.info.id, t.page ?? t.target]));
  for (const old of previous) {
    if (old.frame || !injected.has(old.info.id)) continue;
    if (current.get(old.info.id) !== (old.page ?? old.target)) {
      cycle.incomplete ??= '录制期间原界面已关闭或被替换，无法确认最后的操作';
      injected.delete(old.info.id);
    }
  }
}

type PickCycle = {
  preparation: AbortController;
  ready: boolean;
  onUnavailable?: () => void;
  owner: ReturnType<typeof pickOwner>;
  active: boolean;
  listener: ((locator: Locator, targetId?: string) => void) | null;
  release: () => void;
  targets: Map<string, PickBinding>;
  timer?: ReturnType<typeof setInterval>;
  stopping?: Promise<void>;
};

/** Raw guest connections belong to the published list; repeated enumeration can retain the same handle. */
function releaseTargets(entries: TargetEntry[], keep: TargetEntry[] = []): void {
  const retained = new Set(keep.map(entry => entry.target));
  for (const { target } of entries) {
    if (!retained.has(target)) {
      try { target.dispose?.(); } catch { /* A retired transport can already be closed. */ }
    }
  }
}

export class PlaywrightCdpAdapter implements CdpAdapter, VisualCapable, Recordable, Pickable {
  private browser?: Browser;
  private child?: ChildProcess;
  private targets: TargetEntry[] = [];
  private current?: TargetEntry;
  private port = DEFAULT_CDP_PORT;
  private lastSuccessfulPort?: number;
  private connectionGeneration = 0;
  private refreshing?: { generation: number; task: Promise<TargetInfo[]> };
  private connectionListeners = new Set<(state: CdpConnectionState) => void>();
  /** 同一连接的宿主可能合成内嵌页的画面。所有截图依次完成绘框、捕获和清理。 */
  private screenshotTail?: Promise<void>;

  constructor() {
    registerRunTargets(this, async () => {
      const browser = this.browser;
      const generation = this.connectionGeneration;
      const entries = new Map(this.targets.map(entry => [entry.info.id, entry]));
      const defaultEntry = browser ? await uniqueRunPage(browser, this.targets) : undefined;
      const liveEntry = (entry: TargetEntry): TargetEntry => {
        if (entry.page?.isClosed()) throw new CdpError('CDP_TARGET_CLOSED', `运行目标 ${entry.info.id} 已关闭`);
        return entry;
      };
      return {
        validate: () => {
          if (this.browser !== browser || this.connectionGeneration !== generation) {
            throw new CdpError('CDP_RUN_CONNECTION_CHANGED', '运行期间连接已改变，不能继续操作旧界面');
          }
        },
        ...frameResolver(defaultEntry),
        validateTimerTarget: async (id) => {
          const entry = entries.get(id);
          if (entry?.frame) await assertEmbeddedAccess(entry.frame, entry.frameDocument);
        },
        defaultTarget: () => {
          if (!defaultEntry) throw new CdpError('CDP_DEFAULT_TARGET_UNAVAILABLE', '无法确认唯一默认软件界面，请由Agent绑定此步骤的实际界面');
          return liveEntry(defaultEntry);
        },
        resolveTarget: (id) => {
          const entry = entries.get(id);
          if (!entry) throw new CdpError('CDP_TARGET_NOT_FOUND', `本次运行未找到目标 ${id}`);
          return liveEntry(entry);
        },
      };
    });
  }

  getConnectionState(): CdpConnectionState {
    return this.browser ? { connected: true, connectedPort: this.port } : { connected: false };
  }

  onConnectionChanged(listener: (state: CdpConnectionState) => void): () => void {
    this.connectionListeners.add(listener);
    return () => { this.connectionListeners.delete(listener); };
  }

  private publishConnection(): void {
    const state = this.getConnectionState();
    for (const listener of this.connectionListeners) {
      try { listener(state); } catch { /* A subscriber must not undo a committed connection. */ }
    }
  }

  private browserDisconnected(browser: Browser): void {
    // A retired browser can close after its replacement is already serving requests.
    if (this.browser !== browser) return;
    this.connectionGeneration += 1;
    this.browser = undefined;
    const targets = this.targets;
    this.targets = [];
    this.current = undefined;
    this.interruptRecording();
    void this.clearPickResources();
    releaseTargets(targets);
    this.publishConnection();
  }

  // M3 录制：累积当前 target 捕获的交互事件（仅在 startRecording 后生效）。
  private recording = false;
  private recorded: InteractionEvent[] = [];
  /** 录制实时回调（边操作边长步骤）：startRecording 传入，stop 时置空。 */
  private recordingListener: ((e: InteractionEvent) => void) | null = null;
  /** 增量 drain 定时器句柄。 */
  private recordingTimer: number | null = null;
  /** Serialize buffer reads so stop cannot overtake an incremental drain. */
  private recordingDrain: Promise<void> | null = null;
  private recordingCycle?: RecordingCycle;
  private recordingIssueText?: string;
  recordingIssue() { return this.recordingIssueText; }
  private targetWatchGeneration = 0;
  private targetWatchAbort?: AbortController;
  private targetWatchRetries = new Set<ReturnType<typeof setTimeout>>();
  private recordingLease?: () => void;
  /** 浏览器级 CDP 会话（监听 Target.targetCreated，捕捉录制中途动态新增的 webview）。 */
  private recordBrowserWs?: WebSocket;
  /** 本轮录制已注入监听器的 target id 集合，避免重复注入。 */
  private injectedTargets = new Set<string>();
  /** 上一次 stopRecording 时的覆盖率结论（供 CLI/UI 在录制结束时报漏点）。 */
  private lastCoverage: RecordingCoverage | null = null;
  /** 上一次 screenshot 的高亮绘制结果（画没画上、为什么没画上）。 */
  private lastHighlight: HighlightPaintResult | null = null;
  /** 单个 target drain 的硬超时：evaluate 既不 resolve 也不 reject（注入层卡死/上下文失效）
   * 时，.catch 捕获不到，必须靠 race 一个定时器把它判死，否则整体串行 await 会卡死。 */
  private static readonly drainTimeoutMs = 3000;

  async connect(opts?: ConnectOptions): Promise<void> {
    // WS 边界：opts 可能是 null；已连接时 playback/runCli 会再调 connect() 且不带 port，
    // 不得回落到默认 9222 把用户刚连上的活口冲掉。
    const o = opts ?? {};
    const port = o.port ?? (this.browser ? this.port : DEFAULT_CDP_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new CdpError('CDP_INVALID_PORT', `非法调试端口：${port}`);
    }
    if (this.browser && !o.appPath && port === this.port) {
      // 已连同一端口：runCli/playback 会再调 connect() 且不带 port。
      // 录制过程中 refreshTargets 可能把 current 冲掉，这里补回主目标，避免回放 CDP_NO_TARGET。
      if (!this.current && !insideRootRun(this)) {
        assertIdle(this);
        await this.refreshTargets();
        this.current = mainTarget(this.targets);
      }
      return;
    }
    const release = acquireActivity(this, 'connecting');
    const previous = { browser: this.browser, child: this.child };
    let nextBrowser: Browser | undefined;
    let nextChild: ChildProcess | undefined;
    let nextTargets: TargetEntry[] = [];
    let nextDisconnected = false;
    let committed = false;
    try {
      let selectedPort = port;
      let endpoint = `http://127.0.0.1:${port}`;
      if (o.appPath) {
        nextChild = await this.launchApp(o.appPath, port, o.launchArgs);
        await waitForTargetReady(nextChild, port, 15_000);
        const verified = nextChild.pid && await ownedBrowserEndpoint(nextChild.pid, port);
        requireRunningLauncher(nextChild);
        if (!verified) throw new Error(`CDP 端口 ${port} 不属于本次启动的进程`);
        endpoint = verified;
      }
      try {
        // Existing Electron contexts own their download, focus and media settings.
        nextBrowser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
      } catch (err) {
        // 显式端口与本次启动的应用都有确定身份，不能用其他应用的活口掩盖失败。
        const live = o.port !== undefined || o.appPath ? undefined : await probeLiveCdpPort({
          skip: port, preferred: port, lastSuccessful: this.lastSuccessfulPort,
          extra: parseCdpProbeList(process.env.CDP_PROBE_PORTS),
        });
        if (live === undefined) throw new CdpError('CDP_CONNECT_FAILED', `无法连接 ${endpoint}`, err);
        selectedPort = live;
        try {
          nextBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${live}`, { noDefaults: true });
        } catch (cause) {
          throw new CdpError('CDP_CONNECT_FAILED', `无法连接 ${endpoint}，探测端口 ${live} 也无法连接`, cause);
        }
      }
      const candidate = nextBrowser;
      candidate.on('disconnected', () => { nextDisconnected = true; this.browserDisconnected(candidate); });
      // Enumerate the candidate locally so concurrent read-only requests still see the old identity.
      const raw = await this.fetchRawTargets(selectedPort).catch(() => undefined);
      nextTargets = await enumerateTargets(candidate, raw);
      const nextCurrent = mainTarget(nextTargets);
      if (nextChild) requireRunningLauncher(nextChild);
      if (nextDisconnected || !candidate.isConnected()) throw new CdpError('CDP_CONNECT_FAILED', `调试连接在准备目标期间断开（${selectedPort}）`);
      if (!nextCurrent) throw new CdpError('CDP_NO_TARGET', `连接成功但未发现任何 page/webview 目标（${selectedPort}）`);
      // The old browser may have acquired different guest connections during this preparation.
      const retiredTargets = this.targets;
      this.connectionGeneration += 1;
      this.browser = candidate;
      this.port = selectedPort;
      this.targets = nextTargets;
      this.current = nextCurrent;
      this.child = nextChild;
      this.lastSuccessfulPort = selectedPort;
      committed = true;
      this.publishConnection();
      releaseTargets(retiredTargets);
      if (previous.browser !== candidate) await previous.browser?.close().catch(() => {});
      try { if (previous.child && !previous.child.killed) previous.child.kill(); } catch { /* Already exited. */ }
    } catch (error) {
      if (!committed) {
        releaseTargets(nextTargets);
        await nextBrowser?.close().catch(() => {});
        try { if (nextChild && !nextChild.killed) nextChild.kill(); } catch { /* Already exited. */ }
      }
      if (o.appPath && !(error instanceof CdpError)) {
        const code = error instanceof TargetReadinessTimeout ? 'CDP_PORT_TIMEOUT' : 'CDP_LAUNCH_FAILED';
        throw new CdpError(code, `启动应用失败：${o.appPath}（${error instanceof Error ? error.message : String(error)}）`, error);
      }
      throw error;
    } finally { release(); }
  }

  async disconnect(): Promise<void> {
    if (this.recordingLease) await this.stopRecording();
    await this.clearPickResources();
    assertIdle(this);
    try {
      await this.browser?.close();
    } catch {
      // 关闭失败不应掩盖主流程结果。
    }
    this.recording = false;
    this.stopTargetWatch();
    this.cancelPick();
    releaseTargets(this.targets);
    const wasConnected = this.browser !== undefined;
    this.connectionGeneration += 1;
    this.browser = undefined;
    this.targets = [];
    this.current = undefined;
    if (wasConnected) this.publishConnection();
    await this.killChild();
  }

  /**
   * 回放能力（UiKernel.playback）：编排 runCli 按脚本驱动本适配器。
   * UI 壳只调用此方法，不直接依赖执行器/playwright 链（DIP）。
   */
  async playback(
    script: Script,
    onStep?: import('../executor/executor').StepProgress,
    fromStepId?: string,
  ): Promise<RunResult> {
    // onStep 仅在同进程内调用（bridge-server 传入以转推给浏览器端）；
    // 跨 WS 的 WsKernel 不传此参数——函数不可序列化，详见 CODEBUDDY.md §4.1。
    // ctx 同理只在服务端进程内构造：apikey 从不出服务端，更不会进 Script JSON。
    return runCli({ adapter: this, script, onStep, fromStepId, ctx: { judge: resolveHostJudge() } });
  }

  listTargets(): TargetInfo[] {
    return this.targets.map((t) => t.info);
  }

  selectTarget(id: string): void {
    if (selectRunTarget(this, id)) return;
    const found = findTarget(this.targets, id);
    if (!found) {
      throw new CdpError(
        'CDP_TARGET_NOT_FOUND',
        `未找到目标 ${id}；可用：${this.targets.map((t) => t.info.id).join(', ') || '(空)'}`,
      );
    }
    this.current = found;
  }

  /** 重新枚举目标（窗口/webview 可能动态增减）。 */
  refreshTargets(): Promise<TargetInfo[]> {
    return this.queueTargetRefresh();
  }

  private async queueTargetRefresh(preparation?: AbortSignal): Promise<TargetInfo[]> {
    const browser = this.requireBrowser();
    const generation = this.connectionGeneration;
    const refresh = () => this.refreshBrowserTargets(browser, generation, preparation);
    // Preserve explicit request order. An aborted preparation must release the queue even if
    // a renderer or an unresponsive transport has not returned its original reply.
    const pending = this.refreshing;
    const request = pending?.generation === generation ? pending.task.then(refresh, refresh) : refresh();
    let retire: (() => void) | undefined;
    const task = preparation ? new Promise<TargetInfo[]>((resolve, reject) => {
      retire = () => resolve(this.listTargets());
      preparation.addEventListener('abort', retire, { once: true });
      request.then(resolve, reject);
    }) : request;
    this.refreshing = { generation, task };
    try { return await task; }
    finally {
      if (retire) preparation?.removeEventListener('abort', retire);
      if (this.refreshing?.task === task) this.refreshing = undefined;
    }
  }

  private async refreshBrowserTargets(browser: Browser, generation: number, preparation?: AbortSignal): Promise<TargetInfo[]> {
    const stillCurrent = () => !preparation?.aborted && this.browser === browser && generation === this.connectionGeneration;
    if (!stillCurrent()) return this.listTargets();
    let raw: RawCdpTarget[] | undefined;
    try {
      raw = await this.fetchRawTargets(this.port, preparation);
    } catch (error) {
      if (!stillCurrent()) return this.listTargets();
      // A failed discovery request proves nothing about availability of an existing native renderer.
      if (this.targets.some(entry => entry.target instanceof WebviewCdpTarget)) throw error;
      raw = undefined;
    }
    if (!stillCurrent()) return this.listTargets();
    const previous = this.targets;
    const targets = await enumerateTargets(browser, raw, undefined, previous, !!preparation);
    // A delayed refresh must not repopulate targets after disconnect or a successful switch.
    if (!stillCurrent()) {
      releaseTargets(targets, previous);
      return this.listTargets();
    }
    const prevId = this.current?.info.id;
    // A recording drain can publish a new document while enumeration is in flight.
    // Preserve that complete entry. A sibling publication does not give an unchanged
    // old ID permission to act on a different document now occupying the same Frame.
    if (previous !== this.targets) {
      const before = new Set(previous.map(entry => entry.info.id));
      const published = new Map<Frame, TargetEntry>();
      for (const entry of this.targets) {
        if (entry.frame && !before.has(entry.info.id) && !entry.frame.isDetached()) published.set(entry.frame, entry);
      }
      for (const [index, entry] of targets.entries()) {
        if (!entry.frame) continue;
        const latest = published.get(entry.frame);
        if (!latest) continue;
        targets[index] = latest;
        published.delete(entry.frame);
      }
      for (const entry of published.values()) targets.push(entry);
    }
    const cycle = this.recordingCycle;
    if (this.recording && cycle) {
      reconcileRecordingHosts(cycle, this.targets, targets, this.injectedTargets);
      cycle.frames.trackHosts(targets);
    }
    this.targets = targets;
    // 重新枚举会产生全新的 TargetEntry 对象；把 this.current 重新指向同 id 的新条目，
    // 避免其悬空在旧列表上（录制中途 refresh 若悬空，后续 fill/click 会作用于失效目标）。
    if (prevId) {
      const same = findTarget(this.targets, prevId);
      this.current = same ?? mainTarget(this.targets);
    } else {
      this.current = mainTarget(this.targets);
    }
    releaseTargets(previous, targets);
    return this.listTargets();
  }

  /** 从 CDP /json 拉取原始 target 列表（保留 iframe 等真实类型）。 */
  private async fetchRawTargets(port = this.port, signal?: AbortSignal): Promise<RawCdpTarget[]> {
    try {
      const url = `http://127.0.0.1:${port}/json`;
      const res = await (signal ? fetch(url, { signal }) : fetch(url));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list: unknown = await res.json();
      if (!Array.isArray(list)) throw new Error('返回值不是界面列表');
      return list;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new CdpError('CDP_TARGET_DISCOVERY_FAILED', `无法读取调试端口 ${port} 上的界面列表：${reason}`, error);
    }
  }

  /** Navigation can replace a document during hover, focus or file preparation. */
  private actionVerifier(entry: TargetEntry) {
    const verify = stepTargetVerifier(this);
    const frame = entry.frame;
    const check = currentStepResources<ActionSubject>(this)?.verifySubject;
    if (!frame && !check) return verify;
    return async () => {
      await verify?.();
      if (frame) await assertEmbeddedAccess(frame, entry.frameDocument);
      await check?.(entry.target);
    };
  }

  async click(loc: Locator): Promise<void> {
    const entry = this.operationEntry();
    // 主窗口：Playwright 真实指针。许多 Electron 壳只认鼠标，DOM e.click() 会「调用成功、界面不动」。
    if (entry.page) {
      if (entry.frame) await assertEmbeddedAccess(entry.frame, entry.frameDocument);
      await clickOnPage(entry.frame || entry.page, loc, currentStepResources<ClickAttempt>(this), this.actionVerifier(entry));
      return;
    }
    if (entry.target instanceof WebviewCdpTarget) {
      const scope = await guestScope(entry);
      const source = nativeClickPointReader(loc);
      await entry.target.clickWithPointReader(scope?.bind(source) ?? source, hasRecordedButtonPosition(loc), scope?.verify);
      return;
    }
    const sel = locatorToSelector(loc);
    await this.currentTarget().evaluate(
      `(() => { const e = ${this.queryExpr(sel)}; if(!e) throw new Error('CLICK: 未找到元素'); e.click(); })()`,
    );
  }

  async fill(loc: Locator, value: string): Promise<void> {
    const entry = this.operationEntry();
    if (entry.page) {
      if (entry.frame) await assertEmbeddedAccess(entry.frame, entry.frameDocument);
      await fillOnPage(entry.frame || entry.page, loc, value, this.actionVerifier(entry));
      return;
    }
    if (entry.target instanceof WebviewCdpTarget) {
      await this.evaluateAction(await bindGuestOperation(entry, nativeFillSource(loc, value)), entry);
      return;
    }
    const sel = locatorToSelector(loc);
    await entry.target.fill(this.selectorString(sel), value);
  }

  private async evaluateAction(source: string, entry = this.operationEntry()): Promise<void> {
    const verifyTarget = stepTargetVerifier(this);
    if (verifyTarget) await verifyTarget();
    const check = currentStepResources<ActionSubject>(this)?.verifySubject;
    // A pinned operation still has a read-only context lookup before it can send the write.
    if (check) return check(entry.target, source);
    if (entry.target instanceof WebviewCdpTarget) return entry.target.evaluateAction<void>(source);
    await actionReceipt(entry.target.evaluate(source));
  }

  async select(loc: Locator, option: string, options?: SelectOptions): Promise<void> {
    const entry = this.operationEntry();
    const source = nativeSelectSource(loc, option, options ?? undefined);
    await this.evaluateAction(await bindGuestOperation(entry, source), entry);
  }

  async selectFile(locator: Locator, files: readonly string[]): Promise<void> {
    const entry = this.operationEntry();
    if (entry.frame) await assertEmbeddedAccess(entry.frame, entry.frameDocument);
    if (entry.page) return selectFileOnPage(entry.frame ?? entry.page, locator, files, this.actionVerifier(entry));
    if (entry.target instanceof WebviewCdpTarget) {
      const scope = await guestScope(entry);
      const attempt = currentStepResources<ActionSubject>(this);
      await attempt?.verifySubject?.(entry.target);
      return entry.target.selectFile(locator, files, scope, attempt?.originalGuest);
    }
    throw new CdpError('SELECT_FILE', '该界面不支持直接选择文件');
  }

  async hover(loc: Locator): Promise<void> {
    const entry = this.operationEntry();
    if (entry.page) {
      if (entry.frame) await assertEmbeddedAccess(entry.frame, entry.frameDocument);
      return hoverOnPage(entry.frame ?? entry.page, loc, this.actionVerifier(entry));
    }
    if (entry.target instanceof WebviewCdpTarget) {
      const scope = await guestScope(entry);
      const attempt = currentStepResources<ActionSubject>(this);
      await attempt?.verifySubject?.(entry.target);
      return entry.target.hover(loc, scope, attempt?.originalGuest);
    }
    throw new CdpError('HOVER', '该界面不支持真实鼠标悬停');
  }

  async wait(opts: { text?: string; durationMs?: number }): Promise<void> {
    if (opts.text !== undefined) {
      const entry = this.operationEntry();
      const timeout = opts.durationMs ?? DEFAULT_WAIT_UNTIL_TIMEOUT_MS;
      const deadline = Date.now() + timeout;
      // Observe rendered page text once per poll. Hidden elements can expose their raw text through innerText.
      const check = textConditionSource(opts.text);
      const interval = Math.min(200, Math.max(1, Math.floor(timeout / 2)));
      do {
        const result = textConditionResult(await entry.target.evaluate(await bindGuestOperation(entry, check)));
        const verifyTarget = stepTargetVerifier(this);
        if (verifyTarget) await verifyTarget();
        const remaining = deadline - Date.now();
        if (result.matchesText) {
          if (timeout === 0 || remaining >= 0) return;
          throw new CdpError('CDP_WAIT_TIMEOUT', `等待文本「${opts.text}」超时，匹配在时限过后才返回`);
        }
        if (remaining <= 0) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(interval, remaining)));
      } while (Date.now() <= deadline);
      throw new CdpError('CDP_WAIT_TIMEOUT', `等待文本「${opts.text}」超时，正文中未出现该文本`);
    }
    if (opts.durationMs !== undefined) {
      await new Promise((r) => setTimeout(r, opts.durationMs));
      return;
    }
    throw new CdpError('CDP_WAIT_INVALID', 'wait 需提供 text 或 durationMs');
  }

  async eval(code: string, intent?: 'action'): Promise<unknown> {
    const entry = this.operationEntry();
    const source = await bindGuestOperation(entry, `(() => (${code}))()`);
    if (intent !== 'action') return entry.target.evaluate(source);
    return entry.target instanceof WebviewCdpTarget
      ? entry.target.evaluateAction(source)
      : actionReceipt(entry.target.evaluate(source));
  }

  async readExpression(source: string): Promise<boolean> {
    const entry = this.operationEntry();
    if (!entry.target.readExpression) throw new Error('当前界面不支持只读表达式');
    const scope = await guestScope(entry);
    const result = await entry.target.readExpression(source);
    if (scope) {
      await entry.target.evaluate(scope.bind('true'));
      await scope.verify();
    }
    return result;
  }

  async snapshot(): Promise<SerializedNode[]> {
    const entry = this.operationEntry();
    const scope = await guestScope(entry);
    if (entry.frame) {
      // A modal affects actionability, but only a hidden host makes its frame unreadable.
      return entry.target.evaluate<SerializedNode[]>(`(() => { ${REQUIRE_VISIBLE_FRAME_HOSTS} return (${SNAPSHOT_COLLECT}); })()`);
    }
    if (!scope) return entry.target.snapshot();
    const nodes = await entry.target.evaluate<SerializedNode[]>(scope.bind(SNAPSHOT_COLLECT));
    await scope.verify();
    return nodes;
  }

  async restoreWindow({ targetId, maximize = false }: RestoreWindowRequest): Promise<WindowState> {
    const release = acquireActivity(this, 'restoring');
    try {
      const browser = this.requireBrowser();
      const entry = this.operationEntry(targetId);
      if (entry.info.type !== 'page' || !entry.page || entry.frame || entry.page.isClosed()) {
        throw new Error('恢复窗口需要普通页面的目标标识，不能指定内嵌页');
      }
      const stillUnique = async () => {
        const current = await uniqueRunPage(browser, this.targets);
        return this.browser === browser && !!current && current.page === entry.page && current.info.id === targetId;
      };
      if (!await stillUnique()) throw new Error('未找到唯一匹配的普通页面，请重新观察窗口');
      return await restoreNativeWindow(browser, this.port, maximize, stillUnique);
    } finally { release(); }
  }

  /** Bind the physical renderer without moving the observation cursor used by other clients. */
  async readOptions({ targetId, locator, offset }: OptionsRequest): Promise<OptionsPage> {
    const entry = this.operationEntry(targetId);
    const source = await bindGuestOperation(entry, nativeOptionsSource(locator, offset));
    const result = await entry.target.evaluate<OptionsPage | { readError: string }>(source);
    if (result && 'readError' in result) throw new CdpError('CDP_READ_OPTIONS', result.readError);
    return result;
  }

  async readText({ targetId, locator }: TextRequest): Promise<TextObservation> {
    const entry = this.operationEntry(targetId);
    const source = await bindGuestOperation(entry, textObservationSource(locator));
    const result = await entry.target.evaluate<TextObservation | { readError: string }>(source);
    if (result && 'readError' in result) throw new CdpError('CDP_READ_TEXT', result.readError);
    return result;
  }

  /** 整页/子树可读文本。转发给当前 CdpTarget，取不到返回 null（不抛）。 */
  async pageText(selector?: string): Promise<string | null> {
    const entry = this.operationEntry();
    if (typeof entry.target.pageText !== 'function') return null;
    const scope = await guestScope(entry);
    const text = await entry.target.pageText(selector);
    if (scope) await scope.verify();
    return text;
  }

  snapshotTarget(id: string): Promise<SerializedNode[]> {
    this.selectTarget(id);
    // Capture the renderer synchronously, before another client can move the observation cursor.
    return this.snapshot();
  }

  readonly completeElementQuery = true;

  /** Return serializable current element state; both page and webview use the same DOM query. */
  async query(loc: Locator): Promise<unknown> {
    const entry = this.operationEntry();
    return entry.target.evaluate(await bindGuestOperation(entry, readElementSource(loc)));
  }

  /**
   * M3 录制：对所有已枚举 target（主 page + 每个 webview）注入交互监听器。
   * 与顶栏「当前窗口」下拉无关：用户不必先切下拉再去软件里点。
   * 事件累积在各自的 window.__recBuf，drain 时带上该 target id 写入步骤。
   * 同时开启浏览器级 Target 监听，录制中途动态新增的 webview 也会被自动注入。
   * @param onEvent 可选实时回调：录制中每捕获一个增量事件即调用（支撑"边操作边长步骤"）。
   */
  startRecording(onEvent?: (e: InteractionEvent) => void): void | Promise<void> {
    this.requireBrowser();
    this.recordingLease = acquireActivity(this, 'recording');
    let interrupt!: () => void;
    const interrupted = new Promise<void>(resolve => { interrupt = resolve; });
    const cycle: RecordingCycle = {
      frames: new RecordingFrames(), pendingReads: new Set(), history: [], merged: new Map(), interrupted, interrupt,
    };
    this.recordingIssueText = undefined;
    this.recordingCycle = cycle;
    // 先清理可能残留的监听 ws（防止连续两次 startRecording 未 stop 时句柄泄漏）。
    this.stopTargetWatch();
    this.recording = true;
    this.lastCoverage = null;
    this.recorded = cycle.history;
    this.injectedTargets.clear();
    this.recordingListener = onEvent ?? null;
    this.recordingTimer = null;
    // Only the renderer that granted this recording may reset its previous buffer.
    cycle.frames.trackHosts(this.targets);
    const initial: Promise<void>[] = [];
    this.injectRecorderIntoTargets(initial);
    // 再开启动态监听：中途新开的 webview 也能被录到。
    this.startTargetWatch();
    // 实时增量轮询：周期性 drain 各 target 缓冲，把新增事件通过 onEvent 推给订阅者。
    // 同时重试尚未注入成功的 webview（聊天面板 iframe 常比 startRecording 更晚才有 UI context）。
    if (this.recordingListener) {
      this.recordingTimer = setInterval(() => {
        if (!this.recording || this.recordingCycle !== cycle) return;
        this.injectRecorderIntoTargets();
        void this.drainIncremental();
      }, 250) as unknown as number;
    }
    return cycle.frames.settle(initial).then(() => {
      if (this.recordingCycle === cycle && this.recording) {
        if (cycle.incomplete) this.recordingIssueText = '录制准备失败，' + cycle.incomplete;
        else if (!this.targets.some(t => !t.frame && this.injectedTargets.has(t.info.id))) {
          this.recordingIssueText = '录制准备失败，未确认任何可采集的界面，请检查应用连接后重试';
        }
        this.targets = cycle.frames.publish(this.targets, this.injectedTargets);
      }
    });
  }

  /** Invalidate local recording work synchronously; a closed CDP request need not settle first. */
  private interruptRecording(): void {
    if (this.recordingCycle) this.recordingIssueText = '录制不完整，应用连接中断，无法确认最后的操作';
    // Preserve the already delivered part of a parallel read even when another window is offline.
    this.recordingListener = null;
    void this.recordingCycle?.frames.stop();
    this.recordingCycle?.flushReady?.();
    this.recordingCycle?.interrupt();
    this.recordingCycle = undefined;
    this.recording = false;
    if (this.recordingTimer !== null) clearInterval(this.recordingTimer);
    this.recordingTimer = null;
    this.recordingDrain = null;
    this.recordingLease?.();
    this.recordingLease = undefined;
    this.stopTargetWatch();
  }

  /** Serialize drains within one recording; an interrupted older drain cannot own a newer slot. */
  private async drainIncremental(): Promise<void> {
    if (this.recordingDrain) return this.recordingDrain;
    const cycle = this.recordingCycle;
    if (!cycle || !this.recording || !this.recordingListener) return;
    this.targets = cycle.frames.publish(this.targets, this.injectedTargets);
    // Stopping clears the live set while this read may still own undelivered events.
    const drain = this.drainRecordingTargets(cycle, this.targets, new Set(this.injectedTargets));
    this.recordingDrain = drain;
    try { await drain; }
    finally { if (this.recordingDrain === drain) this.recordingDrain = null; }
  }

  /** Bound each remote read independently. A settled read must not leave its timer running. */
  private async withDrainTimeout<T>(read: () => Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        read(),
        new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), PlaywrightCdpAdapter.drainTimeoutMs);
        }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A batch is ordered by capture time. Ties and legacy buffers use stable target and DOM order. */
  private async drainRecordingTargets(cycle: RecordingCycle, targets: TargetEntry[], injected: ReadonlySet<string>): Promise<void> {
    type Captured = InteractionEvent & { capturedAt?: number; __atgFrameToken?: string; __atgFillToken?: string };
    const batches: Captured[][] = [];
    // A slow window may read after the next click in a faster one. Leave new events in
    // every window until the next shared cutoff, then take the entire tail on stop.
    const polling = this.recording;
    const cutoff = polling ? cycle.frames.cutoff ?? (targets.length > 1 ? Date.now() : undefined) : undefined;
    // A sole remaining host can hold earlier actions from a child it just removed.
    const source = cycle.frames.command('drain', timedRecordDrain(cutoff), polling);
    const flush = () => {
      if (cycle.flushReady !== flush) return;
      cycle.flushReady = undefined;
      const events = batches.flat();
      if ((batches.length > 1 || events.some(e => e.target !== targets[0]?.info.id)) && events.every(e => Number.isFinite(e.capturedAt))) {
        events.sort((a, b) => a.capturedAt! - b.capturedAt!);
      }
      for (const { capturedAt: _time, __atgFillToken, ...ev } of events) {
        if (this.recordingCycle !== cycle) return;
        const before = cycle.history.length;
        const last = cycle.history[before - 1];
        // Keep renderer identities local. Only consecutive fills can need a
        // slot to distinguish a new field from a correction to the last row.
        const update: RecordingUpdate = ev;
        if (ev.type === 'fill' && last?.type === 'fill') {
          const slot = cycle.lastFillToken === __atgFillToken ? last.__atgFillSlot : before;
          if (slot !== undefined) update.__atgFillSlot = slot;
        }
        const accepted = appendRecordingEvent(cycle.history, update);
        if (!accepted) {
          cycle.incomplete ??= '录制的操作缺少可用的定位信息';
          continue;
        }
        cycle.lastFillToken = __atgFillToken;
        if (cycle.history.length === before && ev.target) {
          cycle.merged.set(ev.target, (cycle.merged.get(ev.target) ?? 0) + 1);
        }
        emitRecordingEvent(this.recordingListener, accepted);
      }
    };
    cycle.flushReady = flush;
    await Promise.all(targets.map(async (t, index) => {
      // Same-origin children transfer their tails into this host batch, including on pagehide.
      if (t.frame || (polling && cycle.pendingReads.has(t.info.id))) return;
      const buf = await this.withDrainTimeout(async () => {
        // Timing out locally cannot cancel an evaluation in a frozen renderer.
        // Keep this host reserved until the transport settles, scoped to this recording.
        if (polling) cycle.pendingReads.add(t.info.id);
        try { return await t.target.evaluate<Captured[]>(source); }
        finally { if (polling) cycle.pendingReads.delete(t.info.id); }
      });
      if (cycle.flushReady !== flush) return;
      if (!Array.isArray(buf)) {
        if (injected.has(t.info.id)) cycle.incomplete ??= '未收到原界面的操作记录';
        return;
      }
      // Only events recorded in the host have no frame token. Never turn a
      // damaged child identifier into an instruction for a same-named host control.
      const valid = buf.filter(event => isCapturedInteraction(event) &&
        (event.__atgFillToken === undefined || (event.type === 'fill'
          && typeof event.__atgFillToken === 'string' && event.__atgFillToken.trim().length > 0)) &&
        (!Object.hasOwn(event, '__atgFrameToken') ||
          (typeof event.__atgFrameToken === 'string' && event.__atgFrameToken.trim().length > 0)));
      if (valid.length !== buf.length && injected.has(t.info.id)) cycle.incomplete ??= '收到无法识别的操作记录';
      batches[index] = valid.map(({ __atgFrameToken, ...event }) => {
        const target = typeof __atgFrameToken === 'string' ? cycle.frames.departedTarget(__atgFrameToken) : t.info.id;
        return { ...event, target };
      });
    }));
    flush();
  }

  /** Collect the undrained tail on normal stop, but return received history immediately on CDP loss. */
  async stopRecording(): Promise<InteractionEvent[]> {
    const cycle = this.recordingCycle;
    if (!cycle) return this.recorded ?? [];
    const lease = this.recordingLease;
    const drain = this.recordingDrain;
    // Snapshot attribution before stopping discovery clears the live set.
    const injected = new Set(this.injectedTargets);
    const atStop = this.targets;
    this.recording = false;
    const framesStopped = cycle.frames.stop();
    this.stopTargetWatch();
    if (this.recordingTimer !== null) clearInterval(this.recordingTimer);
    this.recordingTimer = null;
    this.recordingListener = null;
    try {
      const collect = async () => {
        await framesStopped;
        if (this.recordingCycle !== cycle) return;
        // An enumeration already in progress can finish while frame preloads are removed.
        reconcileRecordingHosts(cycle, atStop, this.targets, injected);
        this.targets = cycle.frames.publish(this.targets, injected);
        const stop = cycle.frames.command('stop', REC_ACTIVE_OFF);
        const targets = [...this.targets];
        // Preserve each responsive window's tail before a stalled incremental read can exhaust
        // its remaining grant. Only the final read must wait for the earlier batch to finish.
        await Promise.all([drain, ...targets.map(async t => {
          if (t.frame) return;
          const stopped = await this.withDrainTimeout(() => t.target.evaluate(stop));
          if (injected.has(t.info.id) && stopped !== true) {
            if (stopped === 'missing-submitter') cycle.incomplete = '表单已触发提交，但没有可记录的提交按钮';
            else cycle.incomplete ??= '无法确认原界面已完整停录';
          }
        })]);
        if (this.recordingCycle !== cycle) return;
        // Deactivation flushes pending edits. Read stats after this flush so the final fill is counted.
        const [coverage] = await Promise.all([
          this.readRecordingCoverage(targets, injected, cycle.frames),
          this.drainRecordingTargets(cycle, targets, injected),
        ]);
        if (this.recordingCycle === cycle) {
          // Renderer counters precede cross-window merging. Reconcile only known merges,
          // preserving independent stats and missing-target diagnostics.
          for (const target of coverage.targets) {
            if (target.stats) target.stats.emitted = Math.max(0, target.stats.emitted - (cycle.merged.get(target.id) ?? 0));
          }
          this.lastCoverage = buildCoverage(coverage.targets);
          if (cycle.incomplete) this.recordingIssueText = '录制不完整，' + cycle.incomplete;
        }
      };
      await Promise.race([collect(), cycle.interrupted]);
      return cycle.history;
    } finally {
      lease?.();
      if (this.recordingLease === lease) this.recordingLease = undefined;
      if (this.recordingCycle === cycle) {
        cycle.interrupt();
        this.recordingCycle = undefined;
        this.recordingDrain = null;
      }
    }
  }

  collectRecordingCoverage(): Promise<RecordingCoverage> {
    return this.readRecordingCoverage(this.targets, this.injectedTargets, this.recordingCycle?.frames);
  }

  /** A failed or unresponsive guest contributes no stats, while all other windows remain accountable. */
  private async readRecordingCoverage(targets: TargetEntry[], injected: Set<string>, frames?: RecordingFrames): Promise<RecordingCoverage> {
    const source = frames?.command('stats', REC_STATS_DRAIN) ?? REC_STATS_DRAIN;
    const list = await Promise.all(targets.map(async t => {
      const raw = await this.withDrainTimeout(() => t.target.evaluate(source));
      return {
        id: t.info.id,
        title: t.info.title,
        type: t.info.type,
        injected: injected.has(t.info.id),
        stats: raw ? normalizeStats(raw) : null,
      } satisfies TargetCoverage;
    }));
    return buildCoverage(list);
  }

  /** 取上一次 stopRecording 的覆盖率结论；没录制过为 null（调用方据此跳过播报）。 */
  lastRecordingCoverage(): RecordingCoverage | null {
    return this.lastCoverage;
  }

  // ---- 点选（spec §2.3）----
  /** 目标引用与在途读取归本轮所有，清理结束前保留租约，不让旧 STOP 影响下一轮。 */
  private pickCycle?: PickCycle;

  /**
   * 进入点选态：向**全部**已枚举 target 注入一次性 click 监听，命中后构造完整 locator。
   * 不必先在工作台切「当前窗口」再去软件里点；哪个窗口收到点击就用哪个。
   * 手动 snapshot() 仍看当前下拉（多 webview 点选快照才需要切窗口）。
   */
  startPick(onPick: (locator: Locator, targetId?: string) => void, onUnavailable?: () => void): Promise<void> {
    this.requireBrowser();
    const cycle: PickCycle = {
      preparation: new AbortController(),
      ready: false, onUnavailable,
      owner: pickOwner(),
      active: true,
      listener: onPick,
      release: acquireActivity(this, 'picking'),
      targets: new Map(),
    };
    this.pickCycle = cycle;
    // The user can open a new page or add a frame after connecting. Bind the current documents
    // within the same readiness deadline, without arming a cancelled cycle on a late refresh.
    const initial = this.queueTargetRefresh(cycle.preparation.signal).then(async () => {
      if (!cycle.active || this.pickCycle !== cycle) return;
      if (!this.targets.length) throw new Error('未找到可点选的页面');
      this.pollPickTargets(cycle);
      await Promise.all([...cycle.targets.values()].map(state => state.pending));
      if (!cycle.active || this.pickCycle !== cycle) return;
      cycle.ready = true;
      cycle.timer = setInterval(() => { this.pollPickTargets(cycle); }, 200);
    });
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('等待点选监听准备超时')), PICK_READY_MS);
    });
    return Promise.race([initial, timeout]).catch(async error => {
      await this.finishPickCycle(cycle);
      throw new Error('点选未就绪，请勿点击软件界面。' + (error instanceof Error ? error.message : String(error)));
    }).finally(() => clearTimeout(timer));
  }

  /** 取消立即作废本轮；远端监听异步清理，清理完成前新操作仍会收到忙状态。 */
  cancelPick(): Promise<void> {
    return this.clearPickResources();
  }

  private pollPickTargets(cycle: PickCycle): void {
    if (!cycle.active || this.pickCycle !== cycle) return;
    for (const entry of this.targets) {
      let state = cycle.targets.get(entry.info.id);
      if (!state) {
        // Keep the exact handle that this session uses; a later target refresh cannot redirect STOP.
        state = new PickBinding(entry.target, cycle.owner);
        cycle.targets.set(entry.info.id, state);
      }
      if (state.pending) {
        // An in-flight read cannot renew the renderer lease forever. Retire all invitations together.
        if (cycle.ready && Date.now() - state.started >= PICK_READY_MS) {
          this.losePick(cycle);
          return;
        }
        continue;
      }
      const bound = state;
      // One scan per target bounds work and orders its inject/drain before the final STOP.
      const pending = bound.poll();
      bound.pending = pending;
      void pending.then((result) => {
        if (bound.pending === pending) bound.pending = undefined;
        if (!cycle.active || this.pickCycle !== cycle || !result) return;
        void this.finishPickCycle(cycle, { locator: sanitizePickLocator(result), targetId: entry.info.id });
      }, () => {
        if (bound.pending === pending) bound.pending = undefined;
        if (cycle.ready) this.losePick(cycle);
      });
    }
  }

  private losePick(cycle: PickCycle): void {
    if (!cycle.active || this.pickCycle !== cycle) return;
    void this.finishPickCycle(cycle).then(() => cycle.onUnavailable?.());
  }

  private clearPickResources(): Promise<void> {
    const cycle = this.pickCycle;
    if (!cycle) return Promise.resolve();
    cycle.listener = null;
    return this.finishPickCycle(cycle);
  }

  private finishPickCycle(cycle: PickCycle, hit?: { locator: Locator; targetId: string }): Promise<void> {
    if (cycle.stopping) return cycle.stopping;
    cycle.active = false;
    cycle.preparation.abort();
    if (cycle.timer !== undefined) clearInterval(cycle.timer);
    cycle.timer = undefined;
    const complete = () => {
      const listener = cycle.listener;
      cycle.listener = null;
      cycle.targets.clear();
      if (this.pickCycle === cycle) this.pickCycle = undefined;
      cycle.release();
      if (hit && listener) {
        try { listener(hit.locator, hit.targetId); } catch { /* A subscriber cannot restore a finished session. */ }
      }
    };
    if (cycle.targets.size === 0) {
      complete();
      cycle.stopping = Promise.resolve();
      return cycle.stopping;
    }
    cycle.stopping = Promise.all([...cycle.targets.values()].map(state => state.close())).then(complete);
    return cycle.stopping;
  }

  /**
   * 把录制监听器注入到「本轮尚未注入」的 target（page + webview）。
   * 注意：本方法只注入，不排空缓冲——排空只在 startRecording 会话开始时做一次，
   * 否则录制中途 refreshTargets 触发的重复注入会清空已捕获的事件（见 targetCreated 处理）。
   * 仅依赖 CdpTarget.evaluate（保持抽象一致，不引入 exposeFunction）。
   */
  private injectRecorderIntoTargets(initial?: Promise<void>[]): void {
    const cycle = this.recordingCycle;
    if (!cycle || !this.recording) return;
    let known: Set<Frame | undefined> | undefined;
    for (const t of this.targets) {
      if (t.frame) continue;
      if (this.injectedTargets.has(t.info.id)) continue;
      known ??= new Set(this.targets.map(entry => entry.frame));
      const setup = cycle.frames.install(t, known)
        ?.then(ready => {
          if (!this.recording || this.recordingCycle !== cycle) return;
          if (ready === true) this.injectedTargets.add(t.info.id);
          if (ready === 'busy') cycle.incomplete ??= '目标界面正由另一工作台录制';
        })
        .catch((err) => {
          // 失败不得写入 injectedTargets：VS Code 右侧聊天常是 iframe webview，
          // 第一次 evaluate 会 WEBVIEW_NO_CONTEXT，250ms 后再试才能装上监听。
          if (!this.recording || this.recordingCycle !== cycle) return;
          console.warn('[adapter] 录制注入失败', t.info.id, err instanceof Error ? err.message : err);
        });
      if (setup) initial?.push(setup);
    }
  }

  /**
   * 开启浏览器级 CDP 监听：录制中途若应用动态新增 webview（Target.targetCreated），
   * 重新枚举并自动注入录制监听器。这样「操作触发新开 webview」的用例也能录到。
   * 仅监听事件、不改动核心录制逻辑（OCP）。静默容错：建连/订阅失败不影响既有录制。
   */
  private startTargetWatch(): void {
    this.stopTargetWatch();
    const cycle = this.recordingCycle;
    if (!this.recording || !cycle || !this.browser) return;
    const generation = this.targetWatchGeneration;
    const connection = this.connectionGeneration;
    const abort = new AbortController();
    this.targetWatchAbort = abort;
    void fetch(`http://127.0.0.1:${this.port}/json/version`, { signal: abort.signal })
      .then(response => response.ok ? response.json() : null)
      .then((version: { webSocketDebuggerUrl?: string } | null) => {
        if (!version?.webSocketDebuggerUrl || !this.isWatchCurrent(cycle, generation, connection)) return;
        this.openTargetWatch(version.webSocketDebuggerUrl, cycle, generation, connection);
      })
      .catch(() => undefined);
  }

  private isWatchCurrent(cycle: RecordingCycle, generation: number, connection: number): boolean {
    return this.recording && this.recordingCycle === cycle && this.targetWatchGeneration === generation && this.connectionGeneration === connection;
  }

  /** Bind discovery and retries to the recording and connection that created this owned WebSocket. */
  private openTargetWatch(wsUrl: string, cycle: RecordingCycle, generation: number, connection: number): void {
    if (!this.isWatchCurrent(cycle, generation, connection)) return;
    try {
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
      this.recordBrowserWs = ws;
      ws.on('open', () => {
        if (!this.isWatchCurrent(cycle, generation, connection) || this.recordBrowserWs !== ws) { ws.terminate(); return; }
        ws.send(JSON.stringify({ id: 1, method: 'Target.setDiscoverTargets', params: { discover: true } }));
      });
      ws.on('message', (data: WebSocket.RawData) => {
        if (!this.isWatchCurrent(cycle, generation, connection) || this.recordBrowserWs !== ws) return;
        let message: any;
        try { message = JSON.parse(data.toString()); } catch { return; }
        const info = message.params?.targetInfo;
        if (message.method !== 'Target.targetCreated' || !info || !['page', 'iframe', 'webview'].includes(info.type)) return;
        void this.refreshTargets().then(() => {
          if (this.isWatchCurrent(cycle, generation, connection)) this.injectRecorderIntoTargets();
        }).catch(() => undefined);
        const newId = info.targetId as string;
        for (let i = 1; i <= 5; i++) {
          const timer = setTimeout(() => {
            this.targetWatchRetries.delete(timer);
            if (!this.isWatchCurrent(cycle, generation, connection) || this.recordBrowserWs !== ws || this.injectedTargets.has(newId)) return;
            void this.refreshTargets().then(() => {
              if (this.isWatchCurrent(cycle, generation, connection)) this.injectRecorderIntoTargets();
            }).catch(() => undefined);
          }, i * 300);
          this.targetWatchRetries.add(timer);
        }
      });
      ws.on('close', () => { if (this.recordBrowserWs === ws) this.recordBrowserWs = undefined; });
      ws.on('error', () => { /* Discovery may degrade while the primary connection still records existing targets. */ });
    } catch { /* Discovery is optional; the existing-target recording timer remains available. */ }
  }

  /** Stop owned discovery resources immediately and invalidate fetches or callbacks already in flight. */
  private stopTargetWatch(): void {
    this.targetWatchGeneration += 1;
    this.targetWatchAbort?.abort();
    this.targetWatchAbort = undefined;
    for (const timer of this.targetWatchRetries ?? []) clearTimeout(timer);
    this.targetWatchRetries?.clear();
    try { this.recordBrowserWs?.terminate(); } catch { /* Already closed. */ }
    this.recordBrowserWs = undefined;
    this.injectedTargets.clear();
  }

  /** Locator 转 querySelector/Document.evaluate 调用表达式（供 evaluate 内使用）。 */
  private queryExpr(sel: { selector: string; useXpath: boolean }): string {
    if (sel.useXpath) {
      return `document.evaluate(${JSON.stringify(sel.selector)}, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue`;
    }
    return `document.querySelector(${JSON.stringify(sel.selector)})`;
  }

  private selectorString(sel: { selector: string; useXpath: boolean }): string {
    return sel.selector;
  }

  /**
   * 截图：整窗 / 指定 webview(target) / 指定元素(element) 三种粒度（M2 §3.1）。
   * 若提供 opts.savePath，则额外把 PNG 写入该路径（用于人工验证），文件已存在则覆盖。
   */
  async screenshot(opts?: ScreenshotOptions): Promise<Buffer> {
    // 注意：经 WS 桥调用时，undefined 参数会被 JSON 序列化为 null，导致默认参数 = {} 失效。
    // 故不能用默认参数，而要在函数体内兜底（opts 可能为 null/undefined）。
    return this.captureScreenshot(opts ?? {}, 'requested');
  }

  /** Bound automatic step and failure evidence separately from an explicitly requested screenshot. */
  async captureRunScene(opts?: Pick<ScreenshotOptions, 'target' | 'highlight'>, framing?: 'required' | 'editor'): Promise<Buffer> {
    return this.captureScreenshot(opts ?? {}, framing ?? 'step');
  }

  /** Server-local evidence capability; ordinary screenshot callers retain best-effort highlighting. */
  async captureClickScene(locator: Locator, target?: string): Promise<Buffer> {
    return this.captureScreenshot({ target, highlight: locator }, 'click');
  }

  private async captureScreenshot(o: ScreenshotOptions, purpose: 'requested' | 'step' | 'required' | 'editor' | 'click'): Promise<Buffer> {
    const isClick = purpose === 'click';
    const strict = purpose === 'required' || purpose === 'editor';
    if (!o.target) this.requireBrowser();
    const entry = this.operationEntry(o.target);
    if (entry.frame) await assertEmbeddedAccess(entry.frame, entry.frameDocument);
    const page = entry.page;
    const guest = entry.target instanceof WebviewCdpTarget ? entry.target : undefined;
    if (highlightLayerMismatch(entry)) {
      if (o.highlight) this.noteHighlight({ ok: false, reason: 'layer-mismatch' });
      throw new CdpError('CDP_SCREENSHOT_WEBVIEW_UNSUPPORTED', '当前界面没有可确认的截图来源');
    }
    // Pin before queuing. A replacement with the same URL and controls must
    // receive neither this request's drawing nor its cleanup.
    const capturedContext = await guest?.pinScreenshotDocument();
    const pinned = page && (entry.target instanceof PlaywrightPageTarget || entry.target instanceof PlaywrightFrameTarget)
      ? await pinScreenshotDocument(entry.frame ?? page) : undefined;
    const paint = <T>(source: string) => guest && capturedContext
      ? guest.evaluateInDocument<T>(capturedContext, source)
      : pinned ? pinned.evaluate<T>(source) : entry.target.evaluate<T>(source);
    const document = pinned ?? capturedContext;
    const attempt = strict && document ? currentStepResources<ActionSubject>(this) : undefined;
    const bound = (source: string, use: 'subject' | 'action' = 'subject') => guest && capturedContext
      ? guest.evaluateInDocument(capturedContext, source, use)
      : pinned!.evaluate(source, true);
    let retained = false;
    return this.withScreenshotTransaction(async () => {
      // An older request can be waiting for another screenshot while this Frame navigates.
      if (entry.frame) await assertEmbeddedAccess(entry.frame, entry.frameDocument);
      await pinned?.verify();
      const scope = guest && await guestScope(entry, paint);
      const frameDeadline = performance.now() + (purpose === 'requested' ? 10_000 : 4_000);
      const isolated = guest && entry.screenshotFrame &&
        await guest.evaluateInDocument<boolean>(capturedContext!, 'window.top !== window && window.frameElement === null')
        ? await entry.screenshotFrame() : undefined;
      try {
        if (o.highlight) {
          const loc = o.highlight;
          const clickSubject = isClick || (!attempt && (hasLongExactCaption(loc) || hasRecordedButtonPosition(loc)));
          const painted = await this.paintHighlight(attempt ? bound : paint, loc, clickSubject ? async () => {
            if (page) {
              return withClickOnPage(entry.frame ?? page, loc, el => el.evaluate(
                (element, { source, owner }) => {
                  if (owner && (owner.doc !== element.ownerDocument || owner.root !== owner.doc.documentElement)) {
                    throw new Error('截图文档已变化');
                  }
                  return (0, eval)(source)(element);
                }, { source: CLICK_HIGHLIGHT_PAINT, owner: pinned?.world },
              ), isClick ? 'preview' : 'inspect', isClick ? currentStepResources<ClickAttempt>(this) : undefined);
            }
            return paint<boolean>(nativeClickSubjectSource(loc, `return (${CLICK_HIGHLIGHT_PAINT})(el);`));
          } : undefined, attempt ? 'pin' : strict ? 'strict' : 'ordinary', purpose === 'editor');
          if ((isClick || strict) && !painted) {
            throw new CdpError('CDP_SCREENSHOT_HIGHLIGHT_MISSING', `${isClick ? '点击' : '步骤'}对象未能确认绘框，未采集本步配图`);
          }
          if (attempt && document) {
            Object.assign(attempt, bindActionSubject(entry.target, loc, bound, document.release, purpose === 'editor'));
            if (capturedContext) attempt.originalGuest = capturedContext;
            retained = true;
          }
        }
        let png: Buffer;
        if (isolated) {
          const remaining = Math.ceil(frameDeadline - performance.now());
          if (remaining <= 0) throw new Error('FRAME_SCREENSHOT: 隔离页面配图超时');
          if (isolated.frame) {
            const host = isolated.frame.page();
            try {
              png = await this.pagePixels(host, isolated.frame, o, purpose !== 'requested', remaining);
            } catch (error) {
              if (!(error instanceof FrameLayerInspectionRequired)) throw error;
              png = await captureReconnectedFrame([host], entry.info.id, guest!, capturedContext!, o,
                Math.ceil(frameDeadline - performance.now()));
            }
          } else {
            png = await captureReconnectedFrame(isolated.hosts, entry.info.id, guest!, capturedContext!, o, remaining);
          }
        } else {
          png = page ? await this.pagePixels(page, entry.frame, o, purpose !== 'requested')
            : await guest!.captureViewport(o, capturedContext!);
        }
        if (isolated) {
          await guest!.evaluateInDocument(capturedContext!, 'true');
        }
        if (scope) await scope.verify();
        // The application can switch records while a capture is queued or painted.
        const verifyTarget = this.actionVerifier(entry);
        if (verifyTarget) await verifyTarget();
        await pinned?.verify();
        if ((strict || isClick) && document && o.highlight && !await paint<boolean>(HIGHLIGHT_ALIGNED)) {
          this.noteHighlight({ ok: false, reason: 'not-visible' });
          throw new CdpError('CDP_SCREENSHOT_HIGHLIGHT_MISSING', '截图期间高亮框与目标位置不再一致，未保存本步配图');
        }
        if (o.savePath) {
          mkdirSync(dirname(o.savePath), { recursive: true });
          writeFileSync(o.savePath, png);
        }
        return png;
      } finally {
        if (o.highlight) {
          const clear = guest && capturedContext
            ? guest.evaluateInDocument(capturedContext, HIGHLIGHT_CLEAR, 'cleanup')
            : paint(HIGHLIGHT_CLEAR);
          await clear.catch(() => undefined);
        }
      }
    }).finally(() => retained ? undefined : document?.release());
  }

  /**
   * 画高亮框并记住结果。原来这里是 `.catch(() => false)`：evaluate 的异常与「没找到元素」
   * 被吞成同一个 false，宿主侧既不知道画没画上，也不知道为什么。
   */
  private async paintHighlight(evaluate: (source: string) => Promise<unknown>, loc: Locator,
    paintClick?: () => Promise<boolean>, mode: 'ordinary' | 'strict' | 'pin' = 'ordinary', editing = false): Promise<boolean> {
    let res: HighlightPaintResult;
    try {
      if (paintClick) {
        res = await paintClick() === true ? { ok: true, via: 'click' } : { ok: false, reason: 'no-match' };
      } else {
        res = normalizeHighlightResult(await evaluate(highlightPaintSource(loc, mode, editing)));
      }
    } catch (err) {
      res = { ok: false, reason: 'evaluate-failed', detail: errMsg(err) };
    }
    this.noteHighlight(res);
    return res.ok;
  }

  /** 记住高亮结果；没画上时走 stderr 留痕（「有图无框」和「整页截图」在视觉上完全一样，不能无感消失）。 */
  private noteHighlight(res: HighlightPaintResult): void {
    this.lastHighlight = res;
    if (!res.ok) {
      console.warn(
        `[screenshot] 高亮未画上：${res.reason}${res.detail ? ' — ' + res.detail : ''}`,
      );
    }
  }

  /** 上一次 screenshot 的高亮绘制结果；没画过为 null（调用方据此跳过提示）。 */
  lastHighlightStatus(): HighlightPaintResult | null {
    return this.lastHighlight;
  }

  private async pagePixels(page: Page, frame: Frame | undefined, o: ScreenshotOptions, runEvidence: boolean, isolatedBudget?: number): Promise<Buffer> {
    // A window may stop painting while still reporting visible. Only automatic evidence is time-limited.
    const isolated = isolatedBudget !== undefined;
    const timeout = isolatedBudget ?? (runEvidence ? 4_000 : undefined);
    if (frame) {
      if (!o.element) return captureFrameViewport(frame, o.fullPage, undefined, timeout, isolated);
      return hasExactClickSubject(o.element)
        ? withClickOnPage(frame, o.element, el => captureFrameViewport(frame, false, el, timeout, isolated))
        : captureFrameViewport(frame, false, await resolveImageLocator(frame, o.element), timeout, isolated);
    }
    if (o.element) {
      try {
        if (hasExactClickSubject(o.element)) return await withClickOnPage(page, o.element, el => el.screenshot());
        const subject = await resolveImageLocator(page, o.element);
        return await subject.screenshot();
      } catch (err) {
        throw new CdpError('CDP_SCREENSHOT_ELEMENT', '元素截图失败（可能不可见或不在 DOM）', err);
      }
    }
    try {
      if (runEvidence) return await page.screenshot({ timeout });
      return await page.screenshot(o.fullPage ? { fullPage: true } : {});
    } catch (err) {
      throw new CdpError('CDP_SCREENSHOT_FAILED', '整窗/视口截图失败', err);
    }
  }

  /** 只保留活跃队列的尾门；失败不传给后继，且清理结束后才放行下一次捕获。 */
  private async withScreenshotTransaction<T>(capture: () => Promise<T>): Promise<T> {
    const previous = this.screenshotTail;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    this.screenshotTail = pending;
    try {
      await previous;
      return await capture();
    } finally {
      release();
      if (this.screenshotTail === pending) this.screenshotTail = undefined;
    }
  }

  /** 视觉定位：从当前 renderer 读取实际 rect/可见性与视口，和条件查询共用定位语义。 */
  async locateVisual(loc: Locator): Promise<VisualRect> {
    // Older recordings used the test id as a display name. Keep both structural clues for the
    // preview without treating that duplicate as an accessible name or relaxing action matching.
    const visual = loc.css && loc.testId && loc.testId === loc.name && !loc.textExact && !loc.text && !loc.xpath
      ? { ...loc, name: undefined } : loc;
    const entry = this.operationEntry();
    const state = await entry.target.evaluate<{
      node: SerializedNode | null; w: number; h: number; dpr: number;
    }>(await bindGuestOperation(entry, `(() => { ${REQUIRE_VISIBLE_FRAME_HOSTS} return { node: (${readElementSource(visual)}), w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 }; })()`));
    const box = state.node?.rect;
    if (!box) {
      return { x: 0, y: 0, width: 0, height: 0, visible: false, inViewport: false };
    }
    // 视口判定：元素四角均落在 window 视口范围内。
    const vp = state;
    const inViewport =
      box.x >= 0 &&
      box.y >= 0 &&
      box.x + box.width <= vp.w &&
      box.y + box.height <= vp.h;
    const visible = state.node?.visible === true && box.width > 0 && box.height > 0;
    return {
      x: box.x, y: box.y, width: box.width, height: box.height,
      visible, inViewport,
      viewportWidth: vp.w, viewportHeight: vp.h, devicePixelRatio: vp.dpr,
    };
  }

  // ---- 内部辅助 ----

  private requireBrowser(): Browser {
    if (!this.browser) {
      throw new CdpError('CDP_NOT_CONNECTED', '尚未 connect()，无可用 CDP 连接');
    }
    return this.browser;
  }

  /** 当前操作的统一 CdpTarget（page 或 webview）。 */
  private currentTarget(): import('./webview-session').CdpTarget {
    return this.operationEntry().target;
  }

  /** Run lookups use the captured entry; ordinary observations use the existing selection cursor. */
  private operationEntry(id?: string): TargetEntry {
    const bound = currentRunTarget<TargetEntry>(this);
    if (bound) {
      if (id && id !== bound.info.id) throw new CdpError('CDP_RUN_TARGET_MISMATCH', '取证对象与本次操作界面不一致');
      return bound;
    }
    const target = id ? findTarget(this.targets, id) : this.current ?? mainTarget(this.targets);
    if (!target) {
      throw new CdpError(id ? 'CDP_TARGET_NOT_FOUND' : 'CDP_NO_TARGET', id ? `未找到目标 ${id}` : '无当前目标，请先 connect()/selectTarget()');
    }
    return target;
  }

  private async launchApp(appPath: string, port: number, launchArgs?: string[]): Promise<ChildProcess> {
    await chooseFreePort(port, true);
    return spawnTargetProcess(appPath, [`--remote-debugging-port=${port}`, ...(launchArgs ?? [])]);
  }

  private async killChild(): Promise<void> {
    if (this.child && !this.child.killed) {
      this.child.kill();
    }
    this.child = undefined;
  }
}

/** 跨 CDP/JSON 边界兜底：页面内构造的 locator 经 JSON 序列化后 undefined 字段被丢弃，但 null 不会；
 *  把 null 字段还原为 undefined，避免下游 `loc.name ?? ''` 之类兜底失效（§4.1）。 */
function sanitizePickLocator(loc: unknown): Locator {
  const l = (loc ?? {}) as Record<string, unknown>;
  const out: Locator = {};
  if (l.role) out.role = String(l.role);
  if (l.name) out.name = String(l.name);
  if (l.text) out.text = String(l.text);
  if (l.testId) out.testId = String(l.testId);
  if (l.css) out.css = String(l.css);
  if (l.xpath) out.xpath = String(l.xpath);
  return sanitizeLocator(out) ?? out;
}

/** 便捷入口：创建并连接一个适配器。 */
export async function connectCdp(opts: ConnectOptions = {}): Promise<PlaywrightCdpAdapter> {
  const adapter = new PlaywrightCdpAdapter();
  await adapter.connect(opts);
  return adapter;
}
