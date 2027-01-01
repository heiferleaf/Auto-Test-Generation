import type { PickScope } from '../types/pick';
import type { Locator } from '../types/step';
import type { InteractionEvent } from '../recorder/recorder';
import type { RecordingCoverage } from '../recorder/coverage';
import type { HighlightPaintResult } from '../recorder/inject';
import type { TargetInfo } from './targets';
import type { TextRequest, TextObservation } from './text-observation';
import type { OptionsRequest, OptionsPage } from './option-observation';
import type { RestoreWindowRequest, WindowState } from './window-restore';

export type { Locator } from '../types/step';
export type { TargetInfo, TargetType } from './targets';

export const DEFAULT_CDP_PORT = 9222;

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
  /** When frameText is set, accept the click only inside that unique live detail document. */
  startPick(onPick: (locator: Locator, targetId?: string) => void, onUnavailable?: () => void, scope?: PickScope): void | Promise<void>;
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
  selectTarget(id: string): void | Promise<void>;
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
  /** Use the physical step binding when the executor omits an ID. Public reads always supply an ID. */
  snapshotRegion?(targetId: string | undefined, locator: Locator): Promise<SerializedNode[]>;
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
