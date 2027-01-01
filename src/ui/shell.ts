// 可视化蒙版 UI 壳（M3.3）：控制台样式面板的内核编排层。
//
// 职责边界（SRP）：
//  - 本文件只做「UI 状态管理 + 内核编排 + DOM 渲染」，不实现任何 CDP/录制/执行细节。
//  - 所有内核能力通过构造注入（CdpAdapter & VisualCapable & Recordable & Player），满足 DIP：
//    单测可注入 MockKernel，真机注入 PlaywrightCdpAdapter；浏览器演示可注入 DemoKernel。
//  - 关键解耦：UI 壳不 import 执行器/playwright 链（否则浏览器无法加载本模块）。
//    回放交由内核的 playback() 能力，UI 壳只负责编排与结果展示。
//
// 设计依据：docs/plan/plan.md §M3.3；docs/test/visual-overlay-ui.md（UI 规格）。

import type { CdpAdapter, VisualCapable, Recordable, ConnectOptions, Locator, VisualRect } from '../cdp/contracts';
import type {
  Script, Step, StepType, Assertion, AssertionKind,
  StepRunStatus, StepProgressEvent,
} from '../types/step';
import { Recorder, type InteractionEvent, type RecordingUpdate, sameRecordingFill, shouldKeepRecordingEvent } from '../recorder/recorder';
import { isIncompleteRecording } from '../session/recording-status';
import { checkedRecording } from '../session/recording-status';
import { formatCoverage } from '../recorder/coverage';
import { RecordingBuffer, type PreviousTail } from '../editor/recording-buffer';
import { ScriptEditor, isAtomicGroup, wrapEditorSelection } from '../editor/editor';
import { findStep, flattenSteps, unpackSelection } from '../script/edit';
import { parseShotsMap, readScriptText, shotToBase64, shotToDataUrl } from '../script/io';
import { StepImageRequests } from './step-image-requests';
import { reopenWorkbench, type WorkbenchIdentity } from './workbench-reconnect';
import { DEFAULT_WAIT_UNTIL_TIMEOUT_MS, isLeafStep, isLoopCount, isPureTimer, SCRIPT_SCHEMA, stepLocator } from '../types/step';
import { CfgView, SHOT_HINT_NONE } from './cfg-view';
import { TYPE_LABEL, atomicGroupName, compactLabel, describeLocator, describeStepBrief, stepAssertion } from './step-label';
import { mapHighlightRect, viewportFromRect } from './highlight-map';
import {
  createStore,
  commit as vCommit,
  branch as vBranch,
  switchTo as vSwitchTo,
  cherryPick as vCherryPick,
  tag as vTag,
  getBranches,
  getCurrentScript,
  type VersionStore,
} from '../script/version-store';
import { VersionPanel } from './version-panel';
import { WORDMARK_TEXT } from './wordmark';
import { durationField, editField, editSelect, fieldChanged, type EditorField } from './editor-fields';
import { locatorFields, normalizeCheck, updateClue } from './locator-fields';
import { actionError, ActionFields, applyActionField } from './action-fields';
import type { PickScope } from '../types/pick';
import { insertMenu, isActionKind, isActionStep, isCheckStep, manualStep, sharesPickTarget } from './manual-step';
import { readSessionUpdate, type SessionSnapshot, type SharedRun, type RecordingPreview } from '../session/shared-state';
import { syncActivityFields, syncProbeNotice } from './session-activity';
import { RecordingPreviewView } from './recording-preview';
import type { RunResult } from '../types/run';
import type { RunSceneOptions } from '../session/kernel-adapter';

/** 回放结果（与 cli.CliResult 同构，但由内核产生，UI 壳不依赖 cli 模块）。 */
export type PlaybackResult = RunResult;

/**
 * 逐步高亮截图计划：stepId → 该步截图参数。随 playback 一起交给内核，
 * 由内核（桥端）在**执行该步之前**拍这一张 —— 拍完才放行执行（executor 会 await running 上报）。
 *
 * 为什么不能等浏览器收到 running 事件后再补拍：那样截图请求会和该步的点击/输入赛跑，
 * 真机上往往拍到执行**之后**的画面，而这一步要操作的元素那时可能已经变了或没了，
 * 高亮框必然画不上（且全程静默不报错）。这正是"Agent 脚本没有高亮、录制的有"的根因。
 *
 * 必须 JSON 可序列化：UiKernel 会被 WsKernel 跨 WebSocket 实现。
 */
export type StepShotPlan = Record<string, RunSceneOptions>;

// 只记录工作台亲自收到的来源。Script.shots 只保存图片，重新导入不能恢复采集历史。
const shotSourceLabel = {
  file: '文件导入配图',
  observation: '当前画面补拍',
  recording: '录制配图',
  preview: '本轮执行预览',
  run: '本轮执行配图',
  history: '此前执行配图',
  unknown: '配图来源未确认',
};
type ShotSource = keyof typeof shotSourceLabel;
type StoredShot = { png: string; source: ShotSource; unreadable?: boolean };
type FailureScene = {
  stepId: string;
  state: 'capturing' | 'ready' | 'unavailable';
  shot?: StoredShot;
  rect?: VisualRect;
  error?: string;
};

/** 预演单步结论。**只有两种**：找到了 / 当前状态下不存在。后者不是失败。 */
export type DryRunOutcome = 'found' | 'notYetPresent';

export type DryRunStepResult = {
  stepId: string;
  outcome: DryRunOutcome;
  /** 人读（也给 Agent 读）的结论说明，`notYetPresent` 时必须说清"为什么没有"。 */
  message: string;
  rect?: VisualRect;
};

export type DryRunReport = {
  /** false = 预演根本没跑（未连接 / 内核不支持定位），此时看 notice。 */
  ran: boolean;
  notice?: string;
  results: DryRunStepResult[];
  foundCount: number;
  notYetCount: number;
};

type PickField = 'action-locator' | 'assertion-locator' | 'condition-locator';
const STRUCTURAL_EDITS = new Set(['import', 'clear', 'wrap-sequence', 'wrap-if', 'wrap-while', 'pack-choice', 'unpack', 'add-else', 'remove-else', 'add-loop-condition', 'remove-loop-condition']);
type PendingAction = { step: Step; after?: string; placement: string };

/** 详情/打包簇出现与消失的时长，与 index.html 的 180ms 动画对齐。 */
const UI_MOTION_MS = 180;

/** 静态线形图标不参与可访问名称，也不替代按钮文案。 */
function workbenchIcon(action: string, className = 'ui-shell-action-icon'): SVGSVGElement {
  const paths: Record<string, string> = {
    flow: 'M5 19L12 5L19 19M12 5L18 3M8 19a3 3 0 1 1-6 0a3 3 0 1 1 6 0M15 5a3 3 0 1 1-6 0a3 3 0 1 1 6 0M22 19a3 3 0 1 1-6 0a3 3 0 1 1 6 0',
    'toggle-record': 'M21 12a9 9 0 1 1-18 0a9 9 0 1 1 18 0M15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0',
    'run-all': 'M7 4L20 12L7 20Z',
    import: 'M12 3V15M7 10L12 15L17 10M4 15V21H20V15',
    export: 'M12 16V3M7 8L12 3L17 8M4 15V21H20V15',
    clear: 'M4 6H20M9 6V3H15V6M6 6L7 21H17L18 6M10 10V17M14 10V17',
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className); svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', paths[action] ?? ''); svg.appendChild(path);
  return svg;
}

// 运行态类型定义已迁至 `src/types/step.ts`（与 StepType/ControlKind 同处真相源），
// 因同级视图组件 cfg-view 也需要它，从 shell 引入会形成"子组件反向依赖编排者"。
// 此处 re-export 保持既有引用路径可用（向后兼容，不破坏既有 import）。
export type { StepRunStatus, StepProgressEvent } from '../types/step';

/**
 * UI 壳所需的完整内核能力（抽象接口并集）。
 *
 * 重要约束（CODEBUDDY.md §4.1）：本接口会被 `WsKernel` 跨 WebSocket 实现，
 * 因此**所有方法参数必须 JSON-可序列化**。逐步进度不能以回调函数入参传递
 * （`JSON.stringify(fn)` → undefined，真机上必然丢失），只能走 `on/off` 推送通道。
 */
export type UiKernel = CdpAdapter & VisualCapable & Recordable & {
  /** Restore the same service and application on an explicit user request. */
  reconnect?(expected: WorkbenchIdentity): Promise<SessionSnapshot>;
  /** Retire this page's socket without disconnecting the shared application. */
  retireConnection?(): void;
  /** 按脚本回放（内核职责：真机驱动 adapter / 演示返回假结果）。
   *  fromStepId 可选「从此处运行」起点（spec §2.7），不传为从头跑（向后兼容）。
   *  shotPlan 可选逐步截图计划（见 StepShotPlan）：执行到某步、**执行该步之前**拍一张。 */
  playback(script: Script, fromStepId?: string, shotPlan?: StepShotPlan): Promise<PlaybackResult>;
  /** 订阅服务端主动推送事件（'recording' / 'step-progress' / 'pick' / 'load-script'）；可选。 */
  on?(event: string, cb: (data: unknown) => void): void;
  /** 退订；与 on 配对，供单次运行结束后清理。可选（旧内核可不实现）。 */
  off?(event: string, cb: (data: unknown) => void): void;
  /** 进入点选态（spec §2.3）。可选：旧内核不实现时 UI 侧「在软件中点选」按钮禁用。 */
  startPick?(scope?: PickScope): Promise<void>;
  /** 取消点选态。可选，与 startPick 配对。 */
  cancelPick?(): Promise<void>;
};

export type UiShellOptions = {
  kernel: UiKernel;
  /** 挂载根节点（测试可注入 detached div，宿主可注入页面 #app）。 */
  mount: HTMLElement;
  /** 初始脚本（可选，如从文件载入）。 */
  script?: Script;
  /** 是否挂载 Git 版本面板（可选插件，默认隐藏；主体生成流程不依赖）。 */
  enableVersionPanel?: boolean;
};

/** Keep the original identifier or error available for diagnosis, outside the everyday description. */
function technicalDetails(label: string, value: string): HTMLDetailsElement {
  const details = document.createElement('details');
  details.className = 'ui-shell-locator-path';
  const summary = document.createElement('summary');
  summary.textContent = label;
  const code = document.createElement('code');
  code.textContent = value;
  details.append(summary, code);
  return details;
}

/** 预览和编辑都按脚本顺序只读展示原始引用，文件目录由执行服务解析。 */
function fileReferences(files: string[]): HTMLDetailsElement {
  const details = technicalDetails(`测试文件（相对路径，共 ${files.length} 个）`, files.join('\n'));
  details.classList.add('ui-shell-file-references');
  details.open = true;
  return details;
}

/** 沿用已导入条件所在字段，避免编辑低优先级副本导致执行结果仍是旧条件。 */
function assertionEditPatch(step: Step, assertion: Assertion): Partial<Step> {
  return !isLeafStep(step) || (step.type !== 'waitUntil' && step.expect !== undefined)
    ? { expect: assertion } : { params: { ...step.params, assertion } };
}

/** 配图单独同步；执行结果只能归属于同一份应用/步骤稿，不能借旧 run 给改稿着色。 */
function scriptEvidenceKey(script: Script): string {
  return JSON.stringify({ app: script.app, steps: script.steps });
}

/** A session may publish updated preview images without replacing the editable document. */
function sharedDraftKey({ shots: _shots, ...draft }: Script): string {
  return JSON.stringify(draft);
}

/** 断言序号计数器（生成稳定唯一 id）。 */
let assertSeq = 0;

/**
 * 断言 kind 的行为描述（单一真相源）：新增断言类型只改这里，
 * 标签、选择菜单、详情区显隐全部跟随。OCP：扩展而非在调用处堆 if-else。
 *
 * - needsValue：要不要填「期望值」；`multiline` 时用 textarea（提示词是一段话）。
 * - valueLabel / valuePlaceholder：值字段的标签与占位（visionPrompt 填的是提示词，不是"期望值"）。
 * - showsPick：要不要显示「在软件中点选」；判整张截图的不点选。
 */
export type AssertionKindSpec = {
  kind: AssertionKind;
  label: string;
  needsValue: boolean;
  /** 值字段用多行输入（长文本/提示词）。 */
  multiline?: boolean;
  /** 值字段的标签，缺省为「期望值」。 */
  valueLabel?: string;
  /** 值字段的占位提示。 */
  valuePlaceholder?: string;
  /** 显示「在软件中点选」；缺省 true（多数断言有目标元素）。 */
  showsPick?: boolean;
  /** 类型下方的说明文案。 */
  help?: string;
};

export const ASSERTION_KINDS: AssertionKindSpec[] = [
  { kind: 'exists', label: '出现新元素', needsValue: false, help: 'exists：在 DOM 里即可，被隐藏也算存在' },
  { kind: 'visible', label: '元素可见', needsValue: false, help: 'visible：在屏幕上可见、未被隐藏' },
  {
    kind: 'textContains', label: '值包含内容', needsValue: true,
    help: '有点选则只搜该节点文本；无点选则搜整页（如点击后弹出）',
  },
  { kind: 'titleIs', label: '窗口标题等于', needsValue: true, showsPick: false },
  { kind: 'urlMatches', label: 'URL 匹配', needsValue: true, showsPick: false },
  { kind: 'elementVisibleInViewport', label: '元素在视口内可见', needsValue: false },
  { kind: 'screenshotMatches', label: '截图匹配', valueLabel: '基线名称', needsValue: true, showsPick: false },
  { kind: 'expr', label: '表达式成立', needsValue: true, showsPick: false },
  {
    kind: 'visionPrompt',
    label: '视觉判定（截图 + 提示词）',
    needsValue: true,
    // 提示词通常是一句话甚至多句，单行 input 装不下且没法换行分段。
    multiline: true,
    valueLabel: '提示词',
    valuePlaceholder: '例：截图里是否出现了红色的错误提示？',
    // 判定对象是整张截图，不是某个元素，点选没有意义。
    showsPick: false,
    help: 'visionPrompt：截图后交给视觉模型按提示词判定；未配置 apikey 会判失败（不会静默跳过）',
  },
];

/** 取某 kind 的行为描述；未知 kind 退回「需要值、可点选」的保守默认。 */
function assertionSpec(kind: AssertionKind): AssertionKindSpec {
  return ASSERTION_KINDS.find((k) => k.kind === kind)
    ?? { kind, label: kind, needsValue: false };
}

/**
 * 详情区「类型」下拉里出现的 kind（人可编辑的子集）。
 * titleIs/urlMatches/expr/screenshotMatches 留给 Agent/MCP：
 * 它们要么要写代码、要么要准备基线图，塞进人工菜单只会让人选错。
 */
const UI_EDITABLE_KINDS: AssertionKind[] = [
  'visible', 'exists', 'textContains', 'visionPrompt',
];

/** 断言 kind → 用户友好标签（M3 补全：把内核断言语义翻译为产品语言）。 */
export function assertionKindLabel(kind: AssertionKind): string {
  return ASSERTION_KINDS.find((k) => k.kind === kind)?.label ?? kind;
}

/** spec §2.5：每条新步骤自身即一个顺序组，组名默认为封装文案。 */
function asAtomicGroup(step: Step): Step {
  if (step.control) return step;
  return {
    ...step,
    control: { kind: 'sequence', name: atomicGroupName(step) },
  };
}

/** 跨 WS 的截图可能是 Node Buffer，也可能是 { __base64 }。 */
function pngBase64(buf: unknown): string {
  if (buf == null) return '';
  if (typeof buf === 'string') return buf;
  if (typeof buf === 'object' && buf !== null && '__base64' in buf) {
    const b64 = (buf as { __base64?: unknown }).__base64;
    return typeof b64 === 'string' ? b64 : '';
  }
  if (typeof Buffer !== 'undefined' && typeof (Buffer as { isBuffer?: (x: unknown) => boolean }).isBuffer === 'function' && Buffer.isBuffer(buf)) {
    return buf.toString('base64');
  }
  return '';
}

/**
 * 详情区暴露给用户的断言类型子集（spec §2.3：断言元素可见/存在文本）。
 * 完整 AssertionKind 含 titleIs/urlMatches/expr/screenshotMatches 等，留给 Agent/MCP 用；
 * UI 只给人可编辑的常用几类，避免把不适用的人工选项塞给用户。
 *
 * visionPrompt 在此列：它是给人用的（填一句提示词即可），不像 expr 那样要写代码。
 * 由 UI_EDITABLE_KINDS 选出可新增的类型，导入的其他类型在对应表单中保留。
 */
const ASSERTION_UI_KINDS: { value: AssertionKind; label: string }[] = ASSERTION_KINDS
  .filter((k) => UI_EDITABLE_KINDS.includes(k.kind))
  .map((k) => ({ value: k.kind, label: `${k.label}(${k.kind})` }));

/** 该断言类型需要用户填写值（textContains 的文本 / visionPrompt 的提示词）。 */
function assertionNeedsValue(kind: AssertionKind): boolean {
  return assertionSpec(kind).needsValue;
}

/** 是否显示「在软件中点选」：判整张截图/整页文本的不点选。 */
function assertionShowsPick(kind: AssertionKind): boolean {
  return assertionSpec(kind).showsPick !== false;
}

/** 值字段是否用多行输入（提示词是一段话，单行装不下）。 */
function assertionValueMultiline(kind: AssertionKind): boolean {
  return assertionSpec(kind).multiline === true;
}

function assertionKindHelp(kind: AssertionKind): string {
  return assertionSpec(kind).help ?? '';
}

/** locator 是否带了任一可查询字段（空对象 `{}` 经 JSON 往返后仍算「未选取」）。 */
function locatorIsPresent(loc?: Locator): loc is Locator {
  if (!loc) return false;
  return !!(loc.role || loc.name || loc.text || loc.testId || loc.css || loc.xpath);
}

/**
 * 点选状态给人看的文案。
 * textContains/expr 等无 locator 时执行器搜整页文本，不是漏了必填点选；
 * 「尚未选取」只留给 exists/visible 这类必须有目标节点的断言。
 */
function assertionPickHint(assertion?: Assertion): string {
  if (locatorIsPresent(assertion?.locator)) return describeLocator(assertion!.locator) || '尚未选取';
  if (assertion?.kind === 'textContains') return '整页文本，无需点选';
  if (assertion && assertionNeedsValue(assertion.kind) && !assertionShowsPick(assertion.kind)) {
    return '整页文本，无需点选';
  }
  return '尚未选取';
}

function defaultGroupName(kind: 'sequence' | 'if' | 'while'): string {
  if (kind === 'if') return '选择组';
  if (kind === 'while') return '循环组';
  return '顺序组';
}

/** 补拍/录制高亮用的 locator：步骤自身 → 断言 → 选择组条件。 */
function shotLocatorOf(step: Step): Locator | undefined {
  const loc = stepLocator(step);
  return locatorIsPresent(loc) ? loc : undefined;
}

export type FloatBox = { left: number; top: number; right: number; bottom: number };

/** 轴对齐盒是否相交（含边重叠）。用来保证详情/浮动钮不盖住步骤节点。 */
export function boxesIntersect(a: FloatBox, b: FloatBox): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * 把浮动钮/详情锚在选区包围盒外侧。
 * 为什么不钉画布 (12,12)：那是 CFG 原点，选中节点在别处时按钮会看起来「停在栏左上」。
 * 详情优先右侧，不够则左侧，再不行上下外侧，避免盖住节点本身。
 */
export function floatingChromePosition(
  node: FloatBox,
  canvas: { width: number; height: number },
  overlay: { width: number; height: number },
  kind: 'toolbar' | 'detail',
  pad = 8,
): { left: number; top: number } {
  const nw = Math.max(1, overlay.width);
  const nh = Math.max(1, overlay.height);
  const maxL = Math.max(pad, canvas.width - nw - pad);
  const maxT = Math.max(pad, canvas.height - nh - pad);
  const rightX = node.right + pad;
  const leftX = node.left - nw - pad;
  const fitsRight = rightX + nw <= canvas.width - pad + 0.5;
  const fitsLeft = leftX >= pad - 0.5;

  let x: number;
  let y: number;
  if (kind === 'toolbar') {
    if (fitsRight) {
      x = rightX;
      y = node.top;
    } else {
      // 顶右：贴在包围盒上方、右对齐，仍算「步骤旁边」。
      x = Math.min(maxL, Math.max(pad, node.right - nw));
      y = node.top - nh - pad;
      if (y < pad) y = node.bottom + pad;
    }
  } else if (fitsRight) {
    x = rightX;
    y = node.top;
  } else if (fitsLeft) {
    x = leftX;
    y = node.top;
  } else {
    const roomR = canvas.width - node.right;
    const roomL = node.left;
    x = roomR >= roomL ? Math.min(rightX, maxL) : Math.max(pad, leftX);
    y = node.top;
  }

  x = Math.min(maxL, Math.max(pad, x));
  y = Math.min(maxT, Math.max(pad, y));

  const placed = { left: x, top: y, right: x + nw, bottom: y + nh };
  if (boxesIntersect(placed, node)) {
    y = node.top - nh - pad;
    if (y < pad) y = node.bottom + pad;
    y = Math.min(maxT, Math.max(pad, y));
    const retry = { left: x, top: y, right: x + nw, bottom: y + nh };
    if (boxesIntersect(retry, node)) {
      x = Math.min(maxL, Math.max(pad, node.right + pad));
      y = Math.min(maxT, Math.max(pad, node.top));
    }
  }

  return { left: Math.min(maxL, Math.max(pad, x)), top: Math.min(maxT, Math.max(pad, y)) };
}

export class UiShell {
  private kernel: UiKernel;
  private mount: HTMLElement;
  private script: Script;
  private connected = false;
  private recording = false;
  private recorder = new Recorder();
  /** 当前选中的目标（窗口/webview）；缺省=主目标。 */
  private currentTargetId?: string;
  private targetSelection = 0;
  /** 截图流定时器句柄（Node 用 Timeout，浏览器用 number；用 any 兼容二者）。 */
  private frameTimer: any = undefined;
  /** 步骤列表容器缓存（增量 append 用，避免录制高频全量重渲染）。 */
  private stepsEl?: HTMLElement;
  /** CFG 图形化视图（M3-R4）：SRP 独立组件，仅依赖 Script/Step 类型（DIP）。 */
  private cfgView?: CfgView;
  /** CFG 视图挂载区（render 时创建，update 复用）。 */
  private cfgMount?: HTMLElement;
  /** 画布尺寸变化时重算浮动钮/详情位置（只在真实有宽高时启用，避免 jsdom 空盒冲掉测试坐标）。 */
  private chromeObserver?: ResizeObserver;
  /**
   * Git 式版本库（M3-R5）：版本状态在 UI 侧/本地，UiKernel 不上提版本（DIP）。
   * UiShell 持有 store 并编排版本操作（调 version-store 纯函数），再把新 store
   * 喂给 VersionPanel 重绘。版本库以"当前编辑脚本"初始化首个提交。
   */
  private versionStore: VersionStore;
  /** 版本面板（SRP 组件，仅消费 store + 回调，不依赖内核）。 */
  private versionPanel?: VersionPanel;
  /** 版本面板挂载区（render 时创建，update 复用）。 */
  private versionMount?: HTMLElement;
  /**
   * 选中态唯一真相源：列表视图与 CFG 视图都订阅它（兄弟视图互不依赖）。
   * 避免两个兄弟视图互相同步产生的双向耦合与状态分叉。
   */
  private selectedStepId?: string;
  /** 多选态（建组用）：收集用户勾选/连选的步骤 id，调 wrap 时整体包成组。 */
  private selectedIds = new Set<string>();
  /** 橡皮筋松手后待打包的 id；有值时渲染 [data-pack-menu]。 */
  private packMenuIds?: string[];
  /** 正在播放离开动画，到期后再全量 render，避免打包钮/详情瞬切。 */
  private motionTimer: ReturnType<typeof setTimeout> | undefined;
  /** 详情叠加层是否打开。点节点默认只查看截图；点「编辑」才打开。 */
  private detailOpen = false;
  /** 表单草稿仅供当前编辑，关闭丢弃，确定时才更新 Script。 */
  private editorDraft?: Step;
  private inserting?: PendingAction;
  private actionFields?: ActionFields;
  // Rebuilding the condition form must not convert uncommitted input into a rounded number.
  private loopCountDraft?: { stepId: string; value: string };
  /** 点选/框选后流图主栏；点空白后截图主栏。录制中始终流图主栏。 */
  private cfgPrimary = false;
  /** 舞台当前预览的 stepId（悬停可切，离开不撤回）。 */
  private previewStepId?: string;
  /** 预览来自悬停：render 时不要用选中组把图清成空白。 */
  private previewFromHover = false;
  /** 刚保存成功：给详情一条可见确认，避免点了保存像没反应。 */
  private saveNotice = false;
  private saveNoticeTimer?: number;
  /** 插入菜单展开态：点击「插入步骤」切换，按动作与检查分组。 */
  private insertMenuOpen = false;
  private insertAtEnd = false;
  /** Git 版本面板是否挂载（可选插件，默认隐藏）。 */
  private enableVersionPanel: boolean;
  /** 顶部提示横幅文本（演示模式说明 / 未连接真机录制警告）。render 会据此重建，故不会被后续 render 冲掉。 */
  private bannerText?: string;
  /** 横幅样式变体：true=琥珀色（显式演示），false=红色（降级/错误）。 */
  private bannerDemo = false;
  /** 每步一张靶机截图（不进 Step JSON）。key = step.id。 */
  private stepShots = new Map<string, StoredShot>();
  /** Only an accepted run image belongs to the script. The current action may still be rejected. */
  private actionPreview?: { stepId: string; shot: StoredShot };
  private displayedShots = new WeakMap<HTMLImageElement, StoredShot>();
  private invalidatedShots = new Map<string, string>();
  private missingRunShots = new Set<string>();
  private previewSteps = new Map<string, Step>();
  private indexedScript?: Script;
  private renderedScriptKey?: string;

  // ---- 嵌入式点选录制（spec §2.3）----
  /** 当前是否处于点选态（waitUntil/assert/选择组条件共用一套）。 */
  private pickMode = false;
  private cancellingPick = false;
  /** 点选回写目标：哪个步骤的哪个 locator 字段。 */
  private pickTarget?: { stepId: string; field: PickField; ready: boolean; observed: boolean };
  /** 'pick' 事件回调：把靶机点到的完整 locator 写回当前编辑步骤。 */
  private onPick = (data: unknown): void => {
    // 跨 WS 边界兜底：不依赖解构默认值，显式 ?? {}（§4.1）。
    const d = (data ?? {}) as { locator?: Locator; targetId?: string };
    const loc = d.locator;
    if (!loc) return;
    this.applyPick(loc, d.targetId);
  };

  /**
   * 桥/MCP 把一份 Script JSON 推进当前工作台。坏数据只出横幅，不让 render 白屏。
   * 入参经 JSON 可能是 null，不能依赖默认参数。
   */
  private onLoadScript = (data: unknown): void => {
    // The paired session snapshot carries the run and draft identity needed for recovery.
    if (this.reconnecting || this.recoveryConflict || this.interrupted || this.initialPortConflict) return;
    try {
      this.loadScript(data);
      if (this.connected && this.externalMode === 'idle') void this.backfillStepShots();
      // load-script 后紧随同稿 session-state，不能重复导入而作废正在补拍的请求。
      this.sharedScriptKey = sharedDraftKey(this.script);
    } catch (err) {
      this.setBanner(`无法载入脚本：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  constructor(opts: UiShellOptions) {
    this.kernel = opts.kernel;
    this.mount = opts.mount;
    this.enableVersionPanel = opts.enableVersionPanel ?? false;
    this.script = opts.script ?? {
      schema: SCRIPT_SCHEMA,
      app: { name: 'Unnamed', version: '0.0.0' },
      steps: [],
    };
    // M3-R5：以当前脚本在 main 分支建首个提交（版本库入口，不可变）。
    this.versionStore = createStore(this.script, 'init');
    if (opts.script?.shots) {
      this.hydrateShots(parseShotsMap(opts.script), 'unknown');
      this.indexPreviewSteps();
    }
    // 在 UiShell 内部挂**一处**事件委托：列表项点击 → 选中/多选（反向联动），
    // 不依赖 app.ts。用 closest 就近命中，兼容点击列表项内部文字。
    this.mount.addEventListener('click', (e) => {
      const el = e.target as HTMLElement;
      // 操作栏/菜单/步骤按钮等带 data-action 的点击，统一交给下方动作委托处理。
      const actionEl = el.closest('[data-action]') as HTMLElement | null;
      if (actionEl) {
        if (actionEl.closest('[data-pack-menu][hidden], [data-detail][hidden]')) return;
        this.handleAction(actionEl.getAttribute('data-action')!, actionEl);
        return;
      }
      // 点叠加详情内部（输入框等）不要关层。
      if (this.pickMode || this.recording || el.closest('[data-detail]')) return;
      // 点舞台：关掉详情，保留当前步以便继续看截图。
      if (el.closest('[data-stage]')) {
        if (this.detailOpen) this.closeInspector();
        return;
      }
      // 否则按步骤项命中：多选累积 + 选中并打开编辑区（spec §2.6 选中即出详情）。
      const item = el.closest('[data-step-item]') as HTMLElement | null;
      if (!item) return;
      const id = item.getAttribute('data-step-id');
      if (!id) return;
      // 多选：每点一次 toggle 进/出 selectedIds（建组用）。
      if (this.selectedIds.has(id)) this.selectedIds.delete(id);
      else this.selectedIds.add(id);
      // 选中该步并渲染真实编辑区（替代旧版 alert 弹窗）。
      this.editStep(id);
    });
    this.mount.setAttribute('tabindex', '-1');
    this.mount.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Escape') this.onEscape();
    });
    // 工作台指针只改 CSS 变量，雾块/光斑用 transition 缓过去；装饰层 pointer-events:none，点击仍打到 CFG。
    this.mount.addEventListener('pointermove', (e: PointerEvent) => {
      const rect = this.mount.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;
      if (!w || !h) return;
      const x = ((e.clientX - rect.left) / w) * 100;
      const y = ((e.clientY - rect.top) / h) * 100;
      this.mount.style.setProperty('--fluid-x', `${x.toFixed(2)}%`);
      this.mount.style.setProperty('--fluid-y', `${y.toFixed(2)}%`);
    });
    // 常驻：对话/MCP 经桥推入脚本时立刻画 CFG。导入按钮仍是另一条用户路径。
    this.kernel.on?.('load-script', this.onLoadScript);
    this.kernel.on?.('playback-origin', this.onPlaybackOrigin);
    this.kernel.on?.('session-state', this.onSessionState);
    this.kernel.on?.('recording-preview', this.onRecordingPreview);
    this.kernel.on?.('step-progress', this.onExternalProgress);
    this.kernel.on?.('transport-close', this.onTransportClose);
  }

  /** 统一动作分发（操作栏 / 插入菜单 / 建组按钮的 data-action 均走此）。 */
  private handleAction(action: string, el: HTMLElement): void {
    if (this.editDisabled(action, el)) return;
    switch (action) {
      case 'reconnect':
        void this.reconnect();
        break;
      case 'insert':
      case 'insert-type': {
        if (action === 'insert' && this.insertMenuOpen) {
          this.dismissInsertMenu();
          return;
        }
        if (this.hasUnsavedInspector()) {
          this.syncBanner('请先确定或关闭当前步骤，再插入新步骤。');
          return;
        }
        if (action === 'insert') {
          this.insertAtEnd = !this.selectedStepId || !this.draftStep(this.selectedStepId);
          this.insertMenuOpen = true;
          this.render();
          return;
        }
        const type = el.dataset.insertType;
        if (!type) return;
        const position = this.mount.querySelector<HTMLSelectElement>('[data-insert-position]');
        this.insertMenuOpen = false;
        this.insertManualStep(type, position?.selectedOptions[0]?.textContent ?? undefined);
        break;
      }
      case 'wrap-if':
        this.applyGroupKind('if');
        break;
      case 'wrap-while':
        this.applyGroupKind('while');
        break;
      case 'wrap-sequence': {
        const ids = this.packOverlayIds();
        if (ids.length >= 2) this.wrapSelection('sequence', ids);
        break;
      }
      case 'edit': {
        const id = el.getAttribute('data-step-id') ?? this.selectedStepId ?? '';
        if (id) this.editStep(id);
        break;
      }
      case 'unpack': {
        const id = el.getAttribute('data-step-id') ?? this.selectedStepId ?? [...this.selectedIds][0] ?? '';
        if (!id) break;
        const result = unpackSelection(this.script, id);
        if (result === 'branch') {
          this.syncBanner('不能直接拆开选择组的真假分支。请在分支内选择要拆开的组。');
        } else if (typeof result !== 'string') {
          this.script = result;
          this.render();
        }
        break;
      }
      case 'add-else':
      case 'remove-else': {
        const id = el.getAttribute('data-step-id') ?? this.selectedStepId ?? '';
        if (id) this.changeElseBranch(id, action === 'add-else');
        break;
      }
      case 'add-loop-condition':
      case 'remove-loop-condition':
        this.toggleLoopCondition(el.getAttribute('data-step-id') ?? '');
        break;
      case 'pack-choice': {
        const kind = (el.getAttribute('data-pack-choice') ?? el.getAttribute('data-pack-kind')) as 'sequence' | 'if' | 'while' | null;
        if (kind && this.packMenuIds?.length) this.wrapSelection(kind, this.packMenuIds);
        break;
      }
      case 'import': {
        const input = this.mount.querySelector('[data-import-file]') as HTMLInputElement | null;
        input?.click();
        break;
      }
      case 'pick': {
        const stepId = el.getAttribute('data-pick-step-id') ?? '';
        const field = el.getAttribute('data-pick-field') as PickField;
        if (stepId && field) void this.startPickFor(stepId, field);
        break;
      }
      case 'cancel-pick':
        this.exitPickMode();
        break;
      case 'save-edit':
        this.saveEdit(el.getAttribute('data-step-id') ?? '');
        break;
      case 'remove': {
        const id = el.getAttribute('data-step-id') ?? this.selectedStepId ?? '';
        if (id) this.removeStep(id);
        break;
      }
      case 'cancel-edit':
      case 'close-inspector':
        this.closeInspector();
        break;
      case 'append-recording':
        this.appendObservedRecording();
        break;
      case 'discard-recording':
        if (!this.editingLocked && !this.recording && !this.observed.live) this.observed.reset();
        break;
      case 'toggle-record':
        // 开录回执到达前按钮显示准备中，避免重复请求或误停。
        if (this.isRecording()) void this.stopRecording();
        else void this.startRecording();
        break;
      case 'run-all':
        if (!this.connected) {
          const message = '未连接靶机，无法运行';
          if (this.stoppedStep || this.runNoticeText) {
            if (!this.bannerText) this.setBanner(message);
          }
          else {
            this.runNoticeText = message;
            this.syncRunNotice();
          }
          break;
        }
        void this.runAll().catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.runNoticeText = `运行失败：${msg}`;
          this.stoppedStep = undefined;
          this.render();
        });
        break;
      case 'export':
        this.downloadScript();
        break;
      case 'clear':
        if (this.script.steps.length === 0) break;
        if (typeof window !== 'undefined' && !window.confirm('确定清空全部步骤？此操作不能撤销。')) break;
        this.importScript(JSON.stringify({ ...this.script, steps: [], shots: {} }));
        break;
      default:
        break;
    }
  }

  /** 运行进度处理（每次 runAll 订阅，finally 退订，避免多次运行回调叠加）。 */
  private onProgress = (data: unknown): void => {
    // 跨 WS 边界兜底：不依赖解构默认值，显式 ?? {}（§4.1 清单 1）。
    const d = (data ?? {}) as Partial<StepProgressEvent>;
    const stepId = d.stepId;
    const status = d.status;
    const runId = (data as { runId?: string } | null)?.runId;
    if (runId && (runId !== this.activeRunId || runId === this.completedRunId)) return;
    if (!stepId || !status) return;
    // 运行中先展示桥端预拍；同一次运行结束后的共享现场优先。
    if (status === 'running') {
      this.clearActionPreview();
      if (typeof d.shot === 'string' && d.shot) {
        this.shotRequests.delete(stepId);
        this.actionPreview = { stepId, shot: { png: d.shot, source: 'preview' } };
        this.cfgView?.setShot(stepId, true);
      }
    } else if (this.actionPreview?.stepId === stepId) {
      // Standalone kernels only acknowledge progress. A shared run supplies its own final images.
      if (status === 'pass' && !runId && !this.activeRunId) {
        this.storedStepShot(stepId, this.actionPreview.shot.png, 'preview');
      }
      this.clearActionPreview();
    }
    this.setStepStatus(stepId, status);
  };

  private clearActionPreview(): void {
    if (!this.actionPreview) return;
    const { stepId } = this.actionPreview;
    this.actionPreview = undefined;
    const saved = this.stepShots.get(stepId);
    this.cfgView?.setShot(stepId, !!saved && !saved.unreadable);
    if ((this.previewStepId ?? this.selectedStepId) === stepId) this.applyPreview();
  }

  /** 图片与来源共同替换、失效或删除，步骤是否通过另由执行回执决定。 */
  private storedStepShot(stepId: string, png: string, source: ShotSource): void {
    this.stepShots.set(stepId, { png, source });
    this.invalidatedShots.delete(stepId);
    this.cfgView?.setShot(stepId, true);
  }

  /** 改稿或重跑后，未被替换的执行图只代表此前的运行。 */
  private retireRunSources(): void {
    for (const shot of this.stepShots.values()) {
      if (shot.source === 'run' || shot.source === 'preview') shot.source = 'history';
    }
  }

  // 注：CFG 节点状态**不另开** WS 订阅。状态经 `setStepStatus` 单点分发
  // （列表项 + CFG 视图共用同一个 stepStatus Map），故只需一处订阅、无顺序问题。
  // 曾有一版为迁就测试而让生产代码嗅探 mock 夹具属性（kernel.listeners）走不同分支，
  // 已移除 —— 那会造成"单测走 A 路径、真机走 B 路径"，正是 CODEBUDDY.md §4.1 的盲区成因。

  // ---- 状态查询 ----

  isConnected(): boolean { return this.connected; }
  isRecording(): boolean { return this.recording && !this.pendingRecording; }
  private running = false;
  private sharedSnapshot?: SessionSnapshot;
  private lastPort?: number;
  private initialPortConflict = false;
  private reconnecting = false;
  private interrupted?: { runId?: string; fromStepId?: string };
  private recoveryConflict = false;
  private externalMode: SessionSnapshot['mode'] = 'idle';
  private activeRunId?: string;
  private requestedStart?: string;
  private playbackOrigin?: { runId: string; local: boolean };
  private completedRunId?: string;
  private sharedScriptKey?: string;
  // 导入、改稿或本地请求未被接纳时，即使内容改回原样，仍不能恢复上轮执行证据。
  private localDraft = false;
  private sharedRunMatchesScript = false;
  private completedLocalRun?: SharedRun;
  /** 换稿或开始执行后，停止上一份共享草稿的逐步观察。 */
  private shotBackfillGen = 0;
  private captureGeneration = 0;

  /** End local capture without discarding its received draft or requesting another remote action. */
  private endDisconnectedCapture(): boolean {
    const wasRecording = this.recording || this.recordingStopping;
    if (!wasRecording && !this.pickMode && !this.cancellingPick) return false;
    this.cancellingPick = false;
    this.captureGeneration += 1;
    this.recording = false;
    this.recordingStopping = false;
    this.recordingStart = undefined;
    this.pendingRecording = undefined;
    this.recordedHistory = [];
    this.recordingBuffer.publish();
    this.stopListeningForPick();
    this.kernel.off?.('recording', this.onRecordingPush);
    this.bannerDemo = false;
    this.bannerText = wasRecording
      ? '调试连接已断开，录制已停止。已保留收到的步骤；尾部未取回，录制可能不完整，请核对后再运行。'
      : '调试连接已断开，点选已取消；请明确重新连接后再点选。';
    this.mount.querySelector('[data-pick-mode]')?.remove();
    this.syncCaptureControls();
    return true;
  }

  /** Capture acknowledgements must preserve even an incomplete field and its selection. */
  private syncCaptureControls(): void {
    const bar = this.mount.querySelector<HTMLElement>('[data-recording-banner]');
    if (!this.recording) bar?.remove();
    else if (bar) bar.textContent = this.recordingNotice();
    const dot = this.mount.querySelector<HTMLElement>('.rec-dot');
    if (dot) this.syncRecordingBadge(dot);
    const record = this.mount.querySelector<HTMLButtonElement>('[data-action="toggle-record"]');
    if (record) this.syncRecordButton(record);
    this.mount.setAttribute('data-layout', this.layoutMode());
    const subtitle = this.mount.querySelector<HTMLElement>('[data-cfg] .ui-shell-pane-subtitle');
    if (subtitle) subtitle.textContent = this.flowSubtitle();
    this.updatePreviewContext(this.previewStepId ?? this.selectedStepId);
    this.syncBanner();
  }

  private onTransportClose = (): void => {
    // A pending start can overlap another owner's live preview. Neither
    // subscription may consume messages queued on the closed transport.
    this.kernel.off?.('recording-preview', this.onRecordingPreview);
    const run = this.sharedSnapshot?.run;
    const awaitingResult = run?.kind === 'script' && run.status === 'running';
    this.targetSelection++;
    this.connected = false;
    this.externalMode = 'idle';
    this.cancelPendingShots();
    const preparing = !!this.pendingRecording;
    if (preparing) this.endDisconnectedCapture();
    if ((this.observed.live || this.observed.completed) && !this.running && !this.pickMode && !this.recording) {
      if (this.observed.live) this.clearObservedRecording();
      this.syncActivityControls();
      this.setBanner(this.observed.completed
        ? '工作台连接已断开。本轮完整录制已收到，可以追加或忽略。'
        : '工作台连接中断，本轮录制未完成。已保留当前脚本。');
      return;
    }
    const captureEnded = this.endDisconnectedCapture() || preparing;
    this.clearActionPreview();
    if ((this.running && !this.completedLocalRun) || (awaitingResult && this.sharedRunMatchesScript)) {
      // Acceptance may reach the page just before the first running snapshot is lost.
      const accepted = this.running && this.playbackOrigin?.local ? this.playbackOrigin.runId : undefined;
      this.interrupted = {
        runId: this.activeRunId ?? accepted,
        fromStepId: this.running ? this.requestedStart : run?.fromStepId,
      };
      for (const [id, status] of this.stepStatus) {
        if (status === 'running') this.setStepStatus(id, 'pending');
      }
      this.runNoticeText = '工作台连接已断开，执行结果未确认。请重新连接核实，勿自动重试。';
      this.syncRunNotice();
    }
    // A status change must not rebuild the inspector from its last saved copy.
    this.syncActivityControls();
    if (!captureEnded) this.setBanner('工作台连接已断开。已保留当前脚本。');
  };

  private cancelPendingShots(): void {
    ++this.shotBackfillGen;
    this.shotRequests.clear();
  }

  private onPlaybackOrigin = (data: unknown): void => {
    const origin = data as { runId?: unknown; local?: unknown } | null;
    if (this.running && typeof origin?.runId === 'string' && typeof origin.local === 'boolean') {
      this.playbackOrigin = { runId: origin.runId, local: origin.local };
    }
  };

  private onExternalProgress = (data: unknown): void => {
    const event = data as { runId?: string } | null;
    if (this.running || !event?.runId || event.runId !== this.activeRunId || this.sharedSnapshot?.run?.kind !== 'script') return;
    if (this.externalMode !== 'running' || this.sharedSnapshot.run.status !== 'running') return;
    if (!this.sharedRunMatchesScript) return;
    this.onProgress(data);
  };

  private onSessionState = (raw: unknown, restoring = false): void => {
    // The recovery handshake returns a verified snapshot including any connect event.
    if (this.reconnecting) return;
    const update = readSessionUpdate(raw, this.sharedSnapshot);
    if (!update || (update.scriptUnchanged && (restoring || !this.connected))) return;
    const snapshot = update.scriptUnchanged ? { ...update, script: this.sharedSnapshot?.script } : update;
    // The first server greeting can describe a different application before connect resolves.
    // Never adopt its script or replace a port the user explicitly selected.
    // Older peers omit the endpoint on ordinary progress/target updates. Only a still-live,
    // confirmed session can keep its existing binding. A greeting or recovery must establish it.
    const continuing = snapshot.connectedPort === undefined && !restoring && this.connected &&
      this.sharedSnapshot?.connected && snapshot.sessionId === this.sharedSnapshot.sessionId;
    if (snapshot.connected && !continuing && this.lastPort !== undefined && snapshot.connectedPort !== this.lastPort) {
      if (!this.sharedSnapshot && !this.connected) {
        this.initialPortConflict = true;
        return;
      }
      this.kernel.retireConnection?.();
      this.setBanner(reopenWorkbench);
      return;
    }
    if (snapshot.connected) this.initialPortConflict = false;
    const returning = this.sharedSnapshot?.connected === false && this.lastPort !== undefined && snapshot.connected;
    if (returning && snapshot.sessionId !== this.sharedSnapshot?.sessionId) {
      this.kernel.retireConnection?.();
      this.setBanner(reopenWorkbench);
      return;
    }
    const previousRun = this.sharedSnapshot?.run;
    this.sharedSnapshot = snapshot;
    if (this.connected && !snapshot.connected) {
      this.targetSelection++;
      this.cancelPendingShots();
    }
    this.connected = snapshot.connected;
    if (snapshot.connected && snapshot.connectedPort) this.lastPort = snapshot.connectedPort;
    if (update.scriptUnchanged) {
      // The server's draft remains distinct from any local changes or unresolved recovery.
      this.externalMode = snapshot.mode;
      this.syncActivityControls();
      return;
    }
    if (!snapshot.connected && this.endDisconnectedCapture()) {
      this.externalMode = snapshot.mode;
      this.syncActivityControls(); return;
    }
    if (this.pickTarget?.observed && snapshot.mode === 'idle') {
      // A successful pick is delivered before the idle snapshot. No hit here means capture was lost.
      this.externalMode = 'idle';
      // The start request may still carry a specific installation error. Stop listening
      // without retiring its generation until that reply or a new user request arrives.
      this.stopListeningForPick();
      this.render();
      this.setBanner(typeof this.editorDraft?.target === 'object'
        ? '未能确认点选对象属于指定的唯一业务子页。已保留原设置，请在正确的详情页内重新点选。'
        : '点选监听已结束，未修改定位。请重新点选。');
      return;
    }
    const run = snapshot.run;
    const scriptKey = snapshot.script ? sharedDraftKey(snapshot.script) : undefined;
    const recovering = restoring || returning || this.recoveryConflict || !!this.interrupted;
    if (recovering) {
      const changed = snapshot.script && scriptKey !== sharedDraftKey(this.script);
      const unrelated = this.interrupted && (!snapshot.script || !this.interrupted.runId ||
        run?.kind !== 'script' || run.id !== this.interrupted.runId || run.fromStepId !== this.interrupted.fromStepId);
      if (changed || unrelated) {
        this.recoveryConflict = true;
        this.externalMode = snapshot.mode;
        this.sharedRunMatchesScript = false;
        if (changed) this.setBanner('工作台的脚本与当前稿件不同。已保留本地稿和未应用的修改。');
        this.syncActivityControls();
        return;
      }
      this.recoveryConflict = false;
      if (this.interrupted) {
        this.localDraft = false;
        if (run?.status !== 'running') this.interrupted = undefined;
      }
    }
    if (this.running) {
      this.externalMode = snapshot.mode;
      // 另一客户端可能先占用会话。记住已见的共享稿，只有本地稿对应的新运行才能接收进度。
      if (snapshot.script) this.sharedScriptKey = scriptKey;
      if (run?.kind === 'script' && run.id !== this.completedRunId
          && run.fromStepId === this.requestedStart
          && (this.playbackOrigin?.runId !== run.id || this.playbackOrigin.local)
          && (this.activeRunId ? run.id === this.activeRunId : run.status === 'running')
          && this.syncSharedShots(snapshot)) {
        this.activeRunId = run.id;
        this.localDraft = false;
        this.sharedRunMatchesScript = true;
        if (run.status !== 'running') {
          this.completedLocalRun = run;
          this.applySharedRunNotice(run);
          this.syncRunNotice();
        }
      }
      this.syncActivityControls(); return;
    }
    if (this.pickTarget && snapshot.mode === 'picking') this.pickTarget.observed = true;
    if (this.recording || this.pickMode || this.recordingStopping) { this.syncActivityControls(); return; }
    // 新旧由会话实际见过的运行区分。被拒绝的本地请求没有运行编号。
    const newRun = !!run && run.id !== previousRun?.id;
    this.externalMode = 'idle';
    if (!recovering && snapshot.script && ((scriptKey !== this.sharedScriptKey && scriptKey !== sharedDraftKey(this.script)) || (newRun && run?.kind === 'script'))) {
      this.replaceScript(JSON.stringify(snapshot.script), 'unknown');
      // 刷新恢复尚未运行的 Agent 草稿可补图；已运行稿的缺图不能用后来的软件状态冒充。
      if (!run && snapshot.mode === 'idle' && snapshot.connected) void this.backfillStepShots();
    }
    this.externalMode = snapshot.mode;
    if (this.localDraft) {
      this.syncActivityControls();
      return;
    }
    if (recovering && newRun && run.kind === 'script') {
      // Unlike an ordinary load, a resumed draft keeps its inspector and image cache.
      // Invalidate the old failure before importing this run's evidence for the same id.
      this.retireRunSources();
      this.failureScene = undefined;
      this.stoppedStep = undefined;
      this.runNoticeText = undefined;
    }
    if (snapshot.script) this.sharedScriptKey = scriptKey;
    if (run?.kind === 'script') this.activeRunId = run.id;
    const runMatchesScript = this.syncSharedShots(snapshot);
    this.sharedRunMatchesScript = runMatchesScript;
    // Idle revisions, probe activity and an already displayed terminal result only update
    // connection/activity chrome. The inspector owns its live native inputs until Save or Cancel.
    if (run?.kind !== 'script' || !runMatchesScript ||
        (run.status !== 'running' && previousRun?.id === run.id && previousRun.status === run.status && this.completedRunId === run.id)) {
      this.syncActivityControls();
      return;
    }
    const currentStep = this.restoreRunSteps(run);
    if ((run.status === 'passed' || run.status === 'failed') && run.result) {
      this.applyRunSummary(run.result, run.fromStepId);
    }
    if (run.status !== 'running' && this.completedRunId !== run.id) {
      this.applySharedRunNotice(run);
    }
    if (run.status !== 'running' && run.failure) this.applySharedFailure(run.failure);
    else if (run.status === 'failed' && run.result?.failedStepId) this.displayFailure(run.result.failedStepId);
    else {
      this.refreshRunDisplay();
      if (!this.detailOpen && run.status === 'running' && currentStep) {
        this.cfgView?.setStatus(currentStep, 'running');
      }
    }
  };

  /** Restoring execution evidence must not recreate native fields from last saved values. */
  private refreshRunDisplay(): void {
    if (!this.detailOpen) { this.render(); return; }
    this.syncAllCfgStatuses();
    this.syncRunNotice();
    this.syncActivityControls();
    this.applyPreview();
  }
  private recordingStopping = false;
  private recordingStart?: Promise<void>;
  /** Only commit early owner events once the server has confirmed whose capture won. */
  private pendingRecording?: InteractionEvent[];

  private restoreRunSteps(run: SharedRun): string | undefined {
    this.actionPreview = undefined;
    this.stepStatus.clear();
    let currentStep: string | undefined;
    for (const [id, status] of Object.entries(run.steps)) {
      this.stepStatus.set(id, status);
      if (status === 'running') currentStep = id;
    }
    return currentStep;
  }

  /** Keep the stopping position and the server's assessment together across later renders. */
  private applySharedRunNotice(run: SharedRun): void {
    this.completedRunId = run.id;
    const id = run.result?.failedStepId;
    this.stoppedStep = id ? { id, failed: run.status === 'failed' } : undefined;
    const detail = run.error ?? run.result?.error;
    this.runNoticeText = run.status === 'unknown' ? `执行结果未确认：${detail ?? '请核实软件当前状态，勿自动重试。'}`
      : run.status === 'failed' && detail ? `运行中断：${detail}` : undefined;
  }

  private get editingLocked(): boolean {
    return this.running || this.externalMode !== 'idle' || this.pickMode || this.recordingStopping;
  }

  private get editorLocked(): boolean {
    return this.editingLocked || (this.isRecording() && !!this.editorDraft && !isCheckStep(this.editorDraft));
  }

  // Use the same policy when an open form survives the recording acknowledgement
  // and when the user activates it. Other buttons have their own session state.
  private editDisabled(action: string, control: HTMLElement): boolean | undefined {
    if (action === 'edit' || action === 'remove') {
      const id = control.dataset.stepId ?? this.selectedStepId;
      return (action === 'remove' && this.editingLocked) || !this.canEditStep(id);
    }
    if (action === 'save-edit' || action === 'clear-input') return this.editorLocked;
    if (action === 'insert') return this.editingLocked;
    if (action === 'insert-type') return this.editingLocked || (this.recording && isActionKind(control.dataset.insertType));
    if (STRUCTURAL_EDITS.has(action)) return this.editingLocked || this.recording;
    return undefined;
  }

  /** Keep native controls in sync without rebuilding the CFG during progress events. */
  private syncActivityControls(): void {
    this.syncConnectionHeader();
    const editingLocked = this.editingLocked;
    // A cancellation in flight fences the next remote command. Local edits can
    // still be saved once the pick listener has been removed.
    const applicationLocked = editingLocked || this.cancellingPick;
    for (const button of this.mount.querySelectorAll<HTMLButtonElement>('button[data-action]')) {
      const action = button.dataset.action;
      if (action === 'reconnect') {
        button.hidden = this.connected;
        button.disabled = this.connected || this.reconnecting || this.running;
        button.textContent = this.reconnecting ? '正在连接…' : '重新连接';
      } else if (action === 'run-all') button.disabled = applicationLocked || this.recording;
      else if (action === 'toggle-record') button.disabled = !!this.pendingRecording || applicationLocked || (!this.connected && !this.recording);
      else if (action === 'pick') button.disabled = applicationLocked || this.recording || !this.connected || !this.kernel.startPick || !this.kernel.cancelPick;
      else if (action === 'append-recording') button.disabled = editingLocked || this.recording || !this.observed.ready;
      else if (action === 'discard-recording') button.disabled = editingLocked || this.recording;
      else if (action) {
        const disabled = this.editDisabled(action, button);
        if (disabled !== undefined) button.disabled = disabled;
      }
    }
    const probe = this.sharedSnapshot?.run?.kind === 'probe' ? this.sharedSnapshot.run : undefined;
    syncActivityFields(this.mount, this.editorLocked, this.recording || this.cancellingPick, probe?.status === 'running');
    syncProbeNotice(this.mount, this.running || this.recoveryConflict || this.interrupted ? undefined : probe);
  }

  /** Playback and export must agree on the edited draft, including unexecuted steps.
   * Only the current cache knows which imported images have been retired or replaced. */
  getScript(): Script {
    this.recordingBuffer.publish();
    const shots = this.shotsPayload();
    const { shots: _imported, ...draft } = this.script;
    return Object.keys(shots).length ? { ...draft, shots } : draft;
  }

  // ---- 连接 ----

  async connect(opts?: ConnectOptions): Promise<void> {
    this.targetSelection++;
    // An explicit first destination still constrains this page if connection fails.
    // Only the server's own history can authorize an actual resume attempt.
    if (opts?.port !== undefined) this.lastPort = opts.port;
    const wasMounted = this.mount.isConnected;
    try {
      await this.kernel.connect(opts);
      if (this.initialPortConflict) throw new Error(reopenWorkbench);
    } finally {
      if (this.initialPortConflict) this.kernel.retireConnection?.();
    }
    if (wasMounted && !this.mount.isConnected) return;
    this.connected = this.sharedSnapshot?.connected ?? this.kernel.getConnectionState?.().connected ?? true;
    // Initial connection can finish after a restored terminal snapshot; retain its execution evidence.
    if (!this.sharedSnapshot?.run || this.sharedSnapshot.run.status === 'running') {
      this.runNoticeText = undefined;
      this.syncRunNotice();
    }
    if (this.mount.querySelector('[data-header]')) this.syncActivityControls();
    else this.render();
  }

  private async reconnect(): Promise<void> {
    if (this.connected || this.running || this.reconnecting || !this.kernel.reconnect) return;
    const previous = this.sharedSnapshot;
    if (!previous?.sessionId) { this.setBanner(reopenWorkbench); return; }
    this.reconnecting = true;
    this.syncActivityControls();
    try {
      const restored = await this.kernel.reconnect({
        sessionId: previous.sessionId, revision: previous.revision, connectedPort: this.lastPort,
      });
      if (!this.mount.isConnected) return;
      this.kernel.on?.('recording-preview', this.onRecordingPreview);
      this.reconnecting = false;
      this.setBanner('');
      if (this.runNoticeText === '未连接靶机，无法运行') {
        this.runNoticeText = undefined;
        this.syncRunNotice();
      }
      this.onSessionState(restored, true);
    } catch (error) {
      if (this.mount.isConnected) this.setBanner(error instanceof Error ? error.message : reopenWorkbench);
    } finally {
      this.reconnecting = false;
      if (this.mount.isConnected) this.syncActivityControls();
    }
  }

  async disconnect(): Promise<void> {
    await this.kernel.disconnect();
    this.targetSelection++;
    this.connected = false;
    this.cancelPendingShots();
    this.syncActivityControls();
  }

  // ---- 录制 ----

  private observed = new RecordingPreviewView();

  private clearObservedRecording() {
    if (this.observed.live) this.kernel.off?.('recording', this.observed.push);
    this.observed.reset();
  }

  private onRecordingPreview = (data: unknown) => {
    const snapshot = data as RecordingPreview;
    if (!snapshot || !['live', 'complete', 'interrupted'].includes(snapshot.phase)) return;
    const watching = this.observed.live;
    try {
      if (!this.observed.update(snapshot)) return;
    } catch (error) {
      if (!isIncompleteRecording(error)) throw error;
      if (watching) this.clearObservedRecording();
      this.setBanner('本轮录制不完整，未追加任何步骤。已保留当前脚本。');
      return;
    }
    if (watching) this.kernel.off?.('recording', this.observed.push);
    if (this.observed.live) {
      if (this.pendingRecording) this.pendingRecording.length = 0;
      this.externalMode = 'recording';
      this.kernel.on?.('recording', this.observed.push);
    }
    if (snapshot.phase === 'interrupted') {
      this.setBanner('录制中断，未能取得完整步骤。已保留当前脚本。');
      return;
    }
    const pane = this.mount.querySelector<HTMLElement>('[data-cfg]');
    if (pane) this.observed.mount(pane);
  };

  /** 详情只编辑当前步骤的字段，检查未提交的输入无需遍历整棵子树。 */
  private hasUnsavedInspector(): boolean {
    if (this.detailOpen && this.inserting) return true;
    const selected = this.detailOpen && this.selectedStepId ? this.findStep(this.selectedStepId) : undefined;
    if (!selected) return false;
    const fields = this.mount.querySelectorAll<EditorField>('[data-edit-area] [data-edit-field]');
    if (Array.from(fields).some(field => fieldChanged(field) || !field.validity.valid)) return true;
    const base = this.editorDraft?.id === selected.id ? this.editorDraft : selected;
    return base !== selected && JSON.stringify({ ...selected, children: undefined }) !== JSON.stringify({ ...base, children: undefined });
  }

  private appendObservedRecording() {
    if (!this.observed.ready || this.editingLocked || this.recording) return;
    if (this.hasUnsavedInspector()) {
      this.setBanner('请先保存或取消当前步骤的修改，再追加录制。');
      return;
    }
    const steps = this.observed.steps(new Set(flattenSteps(this.script.steps).map(step => step.id)));
    this.observed.reset();
    this.script = { ...this.script, steps: [...this.script.steps, ...steps.map(asAtomicGroup)] };
    this.bannerText = '';
    this.render();
  }

  /** Each entry represents one occurrence, so equal clicks stay separate across live/stop handoff. */
  private readonly recordingBuffer = new RecordingBuffer();
  private recordedHistory: Array<{ event: InteractionEvent; stepId: string }> = [];
  private eventKey(ev: RecordingUpdate): string {
    // fill 指纹不含 value：同一框连续输入要就地更新，不能因 n→nihao 被当成新步。
    if (ev.type === 'fill') return JSON.stringify({ t: ev.type, l: ev.locator, tg: ev.target, slot: ev.__atgFillSlot });
    return JSON.stringify({ t: ev.type, l: ev.locator, p: ev.params, tg: ev.target });
  }

  /** 录制增量回调：稳定引用，便于 start/stop 配对 on/off，避免多次开始叠加监听。 */
  private onRecordingPush = (data: unknown): void => {
    if (this.observed.live) return;
    if (this.pendingRecording) this.pendingRecording.push(data as InteractionEvent);
    else this.onRecordingEvent(data as InteractionEvent);
  };

  async startRecording(): Promise<void> {
    if (this.editingLocked || this.cancellingPick) { this.setBanner('当前正在运行或点选，请结束后再录制。'); return; }
    if (this.recording || this.recordingStopping) return;
    if (this.hasUnsavedInspector()) {
      this.syncBanner('请先确定或关闭当前步骤，再开始录制。');
      return;
    }
    // An open check stays editable while recording. Picking is suspended until stop.
    if (!this.editorDraft || !isCheckStep(this.editorDraft)) this.resetInspector();
    this.insertMenuOpen = false;
    const generation = ++this.captureGeneration;
    // A file selected before recording must not replace the capture, even after stop.
    this.importSelection++;
    // Reserve the controls, but retain a completed preview until start is confirmed.
    this.pendingRecording = [];
    this.recorder.reset();
    this.recordingBuffer.publish();
    this.recordedHistory = [];
    this.kernel.off?.('recording', this.onRecordingPush);
    this.kernel.on?.('recording', this.onRecordingPush);
    this.recording = true;
    this.bannerText = '';
    this.render();
    try {
      this.recordingStart = Promise.resolve(this.kernel.startRecording());
      await this.recordingStart;
    } catch (e) {
      if (generation !== this.captureGeneration) return;
      this.pendingRecording = undefined;
      this.recordingStart = undefined;
      this.recording = false;
      this.externalMode = this.sharedSnapshot?.mode ?? 'idle';
      this.kernel.off?.('recording', this.onRecordingPush);
      const msg = e instanceof Error ? e.message : String(e);
      this.bannerText = this.observed.live ? '另一端已开始录制，当前仅显示预览。'
        : this.connected ? `录制准备失败，${msg}` : `录制失败，尚未连接靶机（${msg}）。请先连接软件。`;
      this.syncCaptureControls();
      this.syncActivityControls();
      return;
    }
    if (generation !== this.captureGeneration) return;
    const initial = this.pendingRecording;
    this.pendingRecording = undefined;
    this.externalMode = 'idle';
    this.clearObservedRecording();
    this.syncCaptureControls();
    this.syncActivityControls();
    for (const event of initial) this.onRecordingEvent(event);
  }

  /** 设置顶部提示横幅（持久于实例，render 会据此重建，故不被后续 render 冲掉）。
   * @param demo 为 true 时用琥珀色变体（显式演示模式），否则默认红色（降级/错误）。 */
  setBanner(text: string, demo = false): void {
    this.bannerText = text;
    this.bannerDemo = demo;
    if (this.mount.querySelector('[data-header]')) this.syncBanner();
    else this.render();
  }

  /** 选区错误只提示到下一次重绘，重选后仍保留原有的运行或连接提示。 */
  private syncBanner(selectionError?: string): void {
    const old = this.mount.querySelector<HTMLElement>('[data-banner]');
    const text = selectionError ?? this.bannerText;
    if (!text) { old?.remove(); return; }
    const bar = old ?? document.createElement('div');
    bar.className = 'ui-shell-banner' + (!selectionError && this.bannerDemo ? ' banner--demo' : '');
    bar.dataset.banner = 'true';
    bar.setAttribute('role', 'status');
    bar.textContent = text;
    if (!old) this.mount.querySelector('[data-app-field]')?.after(bar);
  }

  /** 实时事件回调：转 Step 并增量插入脚本与 DOM（不重渲染全列表）。 */
  private onRecordingEvent(ev: InteractionEvent): void {
    // 点选子模式优先：这次点击是给表单填 locator，不得写成普通录制步（spec §2.3）。
    if (this.pickMode || !this.recording) return;
    if (!shouldKeepRecordingEvent(ev.locator ? { ...ev, locator: ev.locator } : ev)) return;
    if (ev.type === 'fill') {
      const last = this.lastRecordedLeaf();
      const previous = this.recordedHistory[this.recordedHistory.length - 1];
      if (last?.type === 'fill' && previous?.stepId === last.id && last.target === ev.target
          && sameRecordingFill({ ...previous.event, locator: last.locator }, ev)) {
        previous.event = ev;
        this.updateRecordedFill(last, ev);
        void this.captureStepShot(last.id, 'recording', shotLocatorOf(last), ev.target);
        this.selectRecordedStep(last.id);
        return;
      }
    }
    const before = this.script;
    const step = asAtomicGroup(this.recorder.toSingleStep(ev));
    this.recordedHistory.push({ event: ev, stepId: step.id });
    const change = this.recordingBuffer.write(before, step);
    this.script = change.script;
    this.renderRecordedTail(before, change.previous);
    void this.captureStepShot(step.id, 'recording', shotLocatorOf(step), ev.target);
    this.selectRecordedStep(step.id);
  }

  /** An open check owns its selection until it is closed. Incoming events still append and capture. */
  private selectRecordedStep(stepId: string): void {
    if (this.detailOpen) return;
    this.focusAddedStep(stepId);
    this.selectStep(stepId);
  }

  /** The inspector, preview and grouping commands must all address the newly added step. */
  private focusAddedStep(stepId: string): void {
    this.selectedStepId = this.previewStepId = stepId;
    this.selectedIds = new Set([stepId]);
    this.packMenuIds = undefined;
    this.previewFromHover = false;
  }

  /** 脚本末条可合并的叶子（原子组就是它自己）。 */
  private lastRecordedLeaf(): Step | undefined {
    const last = this.script.steps[this.script.steps.length - 1];
    if (!last) return undefined;
    if (last.control?.kind === 'sequence' && last.children?.length) {
      return last.children[last.children.length - 1];
    }
    return last;
  }

  /** A later fill replaces the recorded value, including when the edit produced a valueless draft. */
  private updateRecordedFill(step: Step, event: InteractionEvent): void {
    const before = this.script;
    const params = { ...step.params };
    if (event.params?.value === undefined) delete params.value;
    else params.value = event.params.value;
    const next: Step = {
      ...step, params,
      control: { ...step.control, kind: 'sequence', name: atomicGroupName({ ...step, params }) },
    };
    if (before.steps.at(-1) !== step) {
      this.script = ScriptEditor.updateNested(before, step.id, next);
      this.cfgView?.update(this.script);
      return;
    }
    const change = this.recordingBuffer.write(before, next, step);
    this.script = change.script;
    this.renderRecordedTail(before, change.previous);
  }

  async stopRecording(): Promise<void> {
    if (this.recordingStopping) return;
    if (!this.recording) {
      if (!this.running && !this.pickMode) {
        await this.kernel.stopRecording();
        void this.reportRecordingCoverage();
      }
      return;
    }
    this.recordingStopping = true;
    const generation = this.captureGeneration;
    this.syncActivityControls();
    try {
      await this.recordingStart;
      if (generation !== this.captureGeneration) return;
      this.kernel.off?.('recording', this.onRecordingPush);
      const events = checkedRecording(await this.kernel.stopRecording());
      if (generation !== this.captureGeneration) return;
      const wasRecording = this.recording;
      // 仅当确实处于录制态才消费事件，避免脏数据（如 __recBuf 残留、
      // 或误调用 stop 而内核恰好返回缓存事件）被误插入脚本。
      if (wasRecording && events.length > 0) {
        const history = events.filter(shouldKeepRecordingEvent);
        const aligned = history.length >= this.recordedHistory.length
          && this.recordedHistory.every((entry, i) => this.eventKey(entry.event) === this.eventKey(history[i]));
        if (aligned) {
          // Only the last live fill can acquire a newer final value during the last drain.
          const last = this.recordedHistory[this.recordedHistory.length - 1];
          const final = history[this.recordedHistory.length - 1];
          if (last?.event.type === 'fill' && last.event.params?.value !== final?.params?.value) {
            const step = this.findStep(last.stepId);
            if (step) this.updateRecordedFill(step, final);
          }
          for (const event of history.slice(this.recordedHistory.length)) this.onRecordingEvent(event);
        } else {
          this.bannerText = '录制历史不一致，已保留实时步骤；请核对本次录制，勿直接视为完整脚本。';
        }
      }
      this.recording = false;
      void this.reportRecordingCoverage();
    } catch (error) {
      if (generation !== this.captureGeneration) return;
      this.recording = false;
      this.setBanner(`停止录制失败，远端结果未确认：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (generation === this.captureGeneration) {
        this.recordingStopping = false;
        this.recordingBuffer.publish();
        this.recordedHistory = [];
        this.recordingStart = undefined;
        this.syncCaptureControls();
        this.syncActivityControls();
      }
    }
  }

  /** 把上一次录制的覆盖率结论打到诊断日志；内核不支持对账时静默跳过。 */
  private async reportRecordingCoverage(): Promise<void> {
    try {
      const get = this.kernel.lastRecordingCoverage;
      if (typeof get !== 'function') return;
      const cov = await get.call(this.kernel);
      if (cov) console.warn('[UiShell] 录制对账：\n' + formatCoverage(cov));
    } catch {
      // 对账失败不得影响录制结果：少一条结论可以，因为对账把步骤弄丢不行。
    }
  }

  // ---- 编辑（不可变，委托 ScriptEditor）----

  insertStep(step: Step, index?: number, afterStepId?: string): void {
    const wrapped = asAtomicGroup(step);
    this.script = afterStepId ? ScriptEditor.insertAfter(this.script, afterStepId, wrapped) : ScriptEditor.insert(this.script, wrapped, index);
    this.resetInspector();
    this.focusAddedStep(wrapped.id);
    this.editorDraft = wrapped;
    this.detailOpen = true;
    this.cfgPrimary = true;
    this.render(wrapped.id);
    void this.captureDraftShot(wrapped);
  }

  // ---- 目标（窗口 / webview）选择 ----

  /** 枚举可用目标（代理内核）。 */
  listTargets() {
    return this.kernel.listTargets();
  }

  /** The native select changes before its event fires. Keep the confirmed value until the kernel accepts it. */
  async selectTarget(id: string): Promise<void> {
    if (this.cancellingPick) {
      this.syncConnectionHeader();
      return;
    }
    const request = ++this.targetSelection;
    this.syncConnectionHeader();
    try {
      const confirmation = this.kernel.selectTarget(id);
      if (confirmation) await confirmation;
      if (request !== this.targetSelection) return;
      this.currentTargetId = id;
      this.syncConnectionHeader();
      this.syncBanner();
    } catch (error) {
      if (request !== this.targetSelection) return;
      this.syncConnectionHeader();
      this.syncBanner('切换界面失败，' + (error instanceof Error ? error.message : String(error)));
    }
  }

  getCurrentTarget(): string | undefined {
    return this.currentTargetId;
  }

  removeStep(stepId: string): void {
    this.script = ScriptEditor.remove(this.script, stepId);
    if (this.selectedStepId && !this.draftStep(this.selectedStepId)) {
      this.clearSelection();
      this.selectedIds.clear();
      this.previewStepId = this.packMenuIds = undefined;
      this.resetInspector();
    }
    this.render();
  }

  updateStep(stepId: string, patch: Partial<Step>): void {
    this.script = ScriptEditor.update(this.script, stepId, patch);
    this.render();
  }

  moveStep(stepId: string, toIndex: number): void {
    this.reorderSteps(script => ScriptEditor.move(script, stepId, toIndex));
  }

  private reorderSteps(reorder: (script: Script) => Script): void {
    if (this.editingLocked || this.recording) return;
    if (this.hasUnsavedInspector()) {
      this.syncBanner('请先保存或取消当前步骤的修改，再调整步骤顺序。');
      return;
    }
    this.script = reorder(this.script);
    // Rebuild the inspector from the current group, including its new order.
    this.editorDraft = undefined;
    this.render();
  }

  /** 编辑某步：打开叠加详情（点节点默认只查看截图，要改字段才走这里）。 */
  editStep(stepId: string): void {
    // Repeated user clicks keep the draft. Structural changes must reload even the same id.
    if (this.detailOpen && this.selectedStepId === stepId) return;
    this.openInspector(stepId);
  }

  /**
   * 渲染步骤详情/编辑区（spec §2.6）：类型/定位/参数可改，保存=不可变更新。
   * 挂在 mount 内的独立片段 [data-edit-area]，不占用步骤列表 DOM。
   */
  private renderEditArea(step: Step): void {
    if (this.editorDraft?.id === step.id) step = this.editorDraft;
    const pane = this.mount.querySelector('[data-detail]') as HTMLElement | null;
    if (!pane) return;
    if (pane.contains(pane.ownerDocument.activeElement)) this.mount.focus({ preventScroll: true });
    pane.innerHTML = '';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'ui-shell-inspector-close';
    close.setAttribute('data-inspector-close', 'true');
    close.setAttribute('data-action', 'close-inspector');
    close.setAttribute('aria-label', this.pickMode ? '取消点选' : '关闭');
    close.textContent = '×';
    pane.appendChild(close);
    const paneTitle = document.createElement('div');
    paneTitle.className = 'ui-shell-pane-title';
    const verb = TYPE_LABEL[step.type] ?? '步骤';
    paneTitle.textContent = (this.inserting ? '新增' : '编辑') + verb;
    pane.appendChild(paneTitle);

    const scroll = document.createElement('div');
    scroll.className = 'ui-shell-detail-scroll';
    scroll.setAttribute('data-inspector-scroll', 'true');
    scroll.style.overflow = 'auto';
    scroll.style.maxHeight = 'min(64vh, 460px)';

    const area = document.createElement('div');
    area.className = 'ui-shell-edit-area';
    area.setAttribute('data-edit-area', 'true');

    const title = document.createElement('div');
    title.className = 'ui-shell-edit-title';
    title.textContent = this.inserting ? '插入位置 · ' + this.inserting.placement : '编辑步骤：' + describeStepBrief(step);
    area.appendChild(title);

    const leaf = isLeafStep(step);
    const action = isActionStep(step) ? step : undefined;

    // 组节点详情：组名、循环次数、Else。拆包只在选区浮动钮上，不进详情。
    if (step.control) {
      area.appendChild(editField('control.name', '组名', step.control.name ?? ''));
      if (step.control.kind === 'while') {
        const conditional = !!step.control.condition;
        const field = document.createElement('input');
        area.appendChild(editField('control.loopCount', conditional ? '最多循环次数' : '循环次数',
          String(step.control.loopCount ?? 1), { field }));
        if (this.loopCountDraft?.stepId === step.id) field.value = this.loopCountDraft.value;
        field.addEventListener('input', () => {
          field.setCustomValidity('');
          this.loopCountDraft = { stepId: step.id, value: field.value };
        });
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.textContent = conditional ? '移除循环条件' : '添加循环条件';
        toggle.dataset.action = conditional ? 'remove-loop-condition' : 'add-loop-condition';
        toggle.dataset.stepId = step.id;
        toggle.setAttribute('aria-expanded', String(conditional));
        area.appendChild(toggle);
      }
      if (step.control.kind === 'if') {
        const hasElse = !!(step.children && step.children[1]);
        const eb = document.createElement('button');
        eb.textContent = hasElse ? '移除 Else 分支' : '增加 Else 分支';
        eb.setAttribute('data-action', hasElse ? 'remove-else' : 'add-else');
        eb.setAttribute('data-step-id', step.id);
        area.appendChild(eb);
      }
    }

    if (action) {
      if (this.actionFields?.id !== step.id) this.actionFields = new ActionFields(step.id);
      const pick = this.pickButton(step, 'action-locator', '在软件中点选操作对象');
      this.actionFields.render(area, action, pick);
    } else if (leaf && step.locator) {
      // Keep non-action fields from older snapshots and scripts editable.
      if (step.type !== 'assert' && step.type !== 'waitUntil' && !step.expect) {
        const encap = document.createElement('div');
        encap.className = 'ui-shell-encap';
        encap.dataset.encap = encap.dataset.locatorHuman = 'true';
        encap.textContent = describeLocator(step.locator) || '（无定位）';
        area.appendChild(encap);
      }
      area.appendChild(editField('locator.name', '定位名称(name)', step.locator.name ?? ''));
      area.appendChild(locatorFields('locator', step.locator));
    }
    if (leaf && !action && step.params?.value !== undefined) {
      area.appendChild(editField('params.value', '输入值(value)', step.params.value));
    }
    if (leaf && step.type === 'wait' && step.params?.key !== undefined) {
      const text = document.createElement('textarea');
      text.required = true;
      text.rows = 2;
      area.appendChild(editField('params.key', '等待出现的文本（必填）', step.params.key, { field: text }));
      area.appendChild(durationField('params.durationMs',
        `最长等待（毫秒，默认 ${DEFAULT_WAIT_UNTIL_TIMEOUT_MS}）`, step.params.durationMs, true));
    } else if (leaf && (step.type === 'wait' || step.params?.durationMs !== undefined)) {
      area.appendChild(durationField('params.durationMs', '等待时长（毫秒）', step.params?.durationMs));
    }
    // 断言表单顺序：类型 → 点选（若需要）→ 期望值（若需要）→ 最长等待 → 确定；关闭用右上角 X。
    const assertion = stepAssertion(step);
    if (assertion) {
      // 常用新建类型之外，导入稿的现有 kind 必须保留，不能被原生 select 默认改成第一项。
      const options = ASSERTION_UI_KINDS.some(o => o.value === assertion.kind) ? ASSERTION_UI_KINDS
        : [...ASSERTION_UI_KINDS, { value: assertion.kind, label: assertionKindLabel(assertion.kind) }];
      const kindRow = this.wrapAssertSlot('kind', editSelect(
        'assertion.kind', leaf && (step.type === 'assert' || step.type === 'waitUntil') ? '类型' : '后置校验类型', options, assertion.kind,
        (v) => this.onKindChange(step.id, 'assertion', v),
      ));
      const help = assertionKindHelp(assertion.kind);
      if (help) {
        const hint = document.createElement('div');
        hint.className = 'ui-shell-assert-hint';
        hint.setAttribute('data-assert-hint', 'true');
        hint.textContent = help;
        kindRow.appendChild(hint);
      }
      area.appendChild(kindRow);
      if (assertionShowsPick(assertion.kind)) {
        const label = action ? '点选后置校验对象' : leaf ? '在软件中点选' : '点选组的后置校验对象';
        area.appendChild(this.wrapAssertSlot('pick', this.renderPickBlock(step, 'assertion-locator', assertion, label)));
      }
      if (assertionNeedsValue(assertion.kind)) {
        const spec = assertionSpec(assertion.kind);
        area.appendChild(this.wrapAssertSlot('value', editField(
          'assertion.value', spec.valueLabel ?? '期望值', assertion.value,
          { multiline: assertionValueMultiline(assertion.kind), placeholder: spec.valuePlaceholder },
        )));
        if (assertion.kind === 'visionPrompt') {
          area.appendChild(this.renderVisionKeyHint());
        }
      }
      if (!assertionShowsPick(assertion.kind) && locatorIsPresent(assertion.locator)) area.appendChild(locatorFields('assertion.locator', assertion.locator));
      if (leaf && step.type === 'waitUntil') {
        area.appendChild(this.wrapAssertSlot(
          'timeout',
          durationField('params.timeoutMs', '最长等待（毫秒）', step.params?.timeoutMs ?? DEFAULT_WAIT_UNTIL_TIMEOUT_MS),
        ));
      }
    }
    if (leaf && step.type === 'waitUntil' && step.expect) {
      // A wait can have its own postcondition. The editable fields above belong to the primary wait.
      const post = step.expect;
      const lines = [assertionKindLabel(post.kind)];
      if (post.value !== undefined) lines.push(post.value);
      for (const [key, value] of Object.entries(post.locator ?? {})) lines.push(`${key} · ${value}`);
      if (post.waitMs !== undefined) lines.push(`检测前等待 ${post.waitMs}ms`);
      area.appendChild(technicalDetails('后置校验', lines.join('\n')));
    }
    const condition = step.control?.condition;
    if (step.control?.kind === 'if' || (step.control?.kind === 'while' && condition)) {
      const cond = condition ?? ({ kind: 'visible' } as Assertion);
      const options = ASSERTION_UI_KINDS.some(o => o.value === cond.kind) ? ASSERTION_UI_KINDS
        : [...ASSERTION_UI_KINDS, { value: cond.kind, label: assertionKindLabel(cond.kind) }];
      const kindRow = this.wrapAssertSlot('kind', editSelect(
        'condition.kind', step.control.kind === 'while' ? '每轮开始前须满足' : '类型', options, cond.kind,
        (v) => this.onKindChange(step.id, 'condition', v),
      ));
      const help = assertionKindHelp(cond.kind);
      if (help) {
        const hint = document.createElement('div');
        hint.setAttribute('data-assert-hint', 'true');
        hint.textContent = help;
        kindRow.appendChild(hint);
      }
      area.appendChild(kindRow);
      if (assertionShowsPick(cond.kind)) {
        area.appendChild(this.wrapAssertSlot('pick', this.renderPickBlock(step, 'condition-locator', cond, '点选执行条件')));
      }
      if (assertionNeedsValue(cond.kind)) {
        const spec = assertionSpec(cond.kind);
        area.appendChild(this.wrapAssertSlot('value', editField(
          'condition.value', spec.valueLabel ?? '期望值', cond.value,
          { multiline: assertionValueMultiline(cond.kind), placeholder: spec.valuePlaceholder },
        )));
        if (cond.kind === 'visionPrompt') {
          area.appendChild(this.renderVisionKeyHint());
        }
      }
      if (!assertionShowsPick(cond.kind) && locatorIsPresent(cond.locator)) area.appendChild(locatorFields('condition.locator', cond.locator));
    }

    if (leaf && step.type === 'eval' && step.params?.code !== undefined) area.appendChild(technicalDetails('执行代码', step.params.code));
    if (compactLabel(step.id) !== step.id) area.appendChild(technicalDetails('步骤 ID', step.id));
    if (typeof step.target === 'object') area.appendChild(technicalDetails('详情页业务标识', step.target.frameText));
    else if (step.target) area.appendChild(technicalDetails('界面来源', step.target));

    // 确定/删除放进同一行等宽：截图里确定是左对齐小条、删除独占整行，那才是要改的布局。
    const actions = document.createElement('div');
    actions.className = 'ui-shell-edit-actions';
    actions.setAttribute('data-edit-actions', 'true');
    const save = document.createElement('button');
    save.textContent = this.saveNotice ? '已保存' : '确定';
    save.className = 'primary';
    save.setAttribute('data-action', 'save-edit');
    save.setAttribute('data-step-id', step.id);
    actions.appendChild(save);
    if (!this.inserting) {
      const del = document.createElement('button');
      del.textContent = '删除';
      del.className = 'danger';
      del.setAttribute('data-action', 'remove');
      del.setAttribute('data-step-id', step.id);
      actions.appendChild(del);
    }
    const clearFeedback = () => {
      // A slow local file read may finish after this edit without changing the script reference.
      this.importSelection++;
      if (this.saveNotice) this.clearSaveNotice();
      area.querySelector('[data-edit-error]')?.remove();
    };
    area.addEventListener('input', clearFeedback);
    // Clear the old notice before the field handler can issue a new validation error.
    area.addEventListener('change', clearFeedback, { capture: true });
    area.appendChild(this.wrapAssertSlot('actions', actions));

    if (this.saveNotice) {
      const notice = document.createElement('div');
      notice.className = 'ui-shell-save-notice';
      notice.setAttribute('data-save-notice', 'true');
      notice.textContent = '已保存';
      area.appendChild(notice);
    }

    scroll.appendChild(area);
    pane.appendChild(scroll);
  }

  /** 收集当前表单，不提交模型；切换类型时也保留尚未确认的字段。 */
  private readEditorStep(step: Step): Step {
    const area = this.mount.querySelector('[data-edit-area]');
    if (!area) return step;
    const patch: Partial<Step> = {};
    let editedAssertion: Assertion | undefined;
    area.querySelectorAll<EditorField>('[data-edit-field]').forEach((inp) => {
      const path = inp.getAttribute('data-edit-field')!;
      const v = inp.value;
      // A textarea presents all line endings as LF. Leave the Script field alone until its displayed value changes.
      if (!fieldChanged(inp)) return;
      // 多个 locator/params/control 字段须累加到同一 patch 对象，不能各自覆盖（否则后者丢失前者）。
      if (applyActionField(step, patch, path, v)) return;
      if (path.startsWith('assertion.locator.')) {
        const assertion = editedAssertion ?? stepAssertion(step) ?? { kind: 'visible' as const };
        const locator = updateClue(assertion.locator, path.slice('assertion.locator.'.length), v);
        editedAssertion = { ...assertion, locator };
      } else if (path.startsWith('condition.locator.')) {
        const control = patch.control ?? step.control!;
        const condition = control.condition ?? { kind: 'visible' as const };
        const locator = updateClue(condition.locator, path.slice('condition.locator.'.length), v);
        patch.control = { ...control, condition: { ...condition, locator } };
      } else if (path === 'params.key') patch.params = { ...(patch.params ?? step.params), key: v };
      else if (path === 'params.durationMs') {
        const params = { ...(patch.params ?? step.params) };
        if (step.type === 'wait' && params.key !== undefined && v === '') delete params.durationMs;
        else params.durationMs = Number(v);
        patch.params = params;
      }
      else if (path === 'params.timeoutMs') {
        const timeoutMs = Number(v);
        if (timeoutMs !== (step.params?.timeoutMs ?? DEFAULT_WAIT_UNTIL_TIMEOUT_MS)) {
          patch.params = { ...(patch.params ?? step.params), timeoutMs };
        }
      }
      else if (path === 'assertion.kind') {
        editedAssertion = { ...(editedAssertion ?? stepAssertion(step) ?? { kind: 'visible' }), kind: v as AssertionKind };
      } else if (path === 'assertion.value') {
        editedAssertion = { ...(editedAssertion ?? stepAssertion(step) ?? { kind: 'visible' }), value: v };
      } else if (path === 'condition.kind') {
        const baseCtrl = patch.control ?? step.control!;
        const baseCond = (patch.control?.condition ?? step.control?.condition) ?? ({ kind: 'visible' } as Assertion);
        patch.control = { ...baseCtrl, condition: { ...baseCond, kind: v as AssertionKind } };
      } else if (path === 'condition.value') {
        const baseCtrl = patch.control ?? step.control!;
        const baseCond = (patch.control?.condition ?? step.control?.condition) ?? ({ kind: 'visible' } as Assertion);
        patch.control = { ...baseCtrl, condition: { ...baseCond, value: v } };
      } else if (path === 'control.name') patch.control = { ...(patch.control ?? step.control!), name: v };
      else if (path === 'control.loopCount') this.loopCountDraft = { stepId: step.id, value: v };
    });
    if (editedAssertion) {
      const check = editedAssertion.locator === stepAssertion(step)?.locator ? editedAssertion : normalizeCheck(editedAssertion);
      Object.assign(patch, assertionEditPatch({ ...step, params: patch.params ?? step.params }, check));
    }
    if (patch.control?.condition && patch.control.condition.locator !== step.control?.condition?.locator) {
      patch.control.condition = normalizeCheck(patch.control.condition);
    }
    return { ...step, ...patch };
  }

  private editOriginal(id: string): Step | undefined {
    if (this.inserting) return this.inserting.step.id === id ? this.inserting.step : undefined;
    return this.findStep(id);
  }

  private showEditError(message: string): void {
    const area = this.mount.querySelector('[data-edit-area]');
    if (!area) return;
    this.clearSaveNotice();
    const error = area.querySelector<HTMLElement>('[data-edit-error]') ?? document.createElement('div');
    error.setAttribute('role', 'alert');
    error.dataset.editError = 'true';
    error.textContent = message;
    area.querySelector('[data-assert-slot="actions"]')?.before(error);
    error.scrollIntoView?.({ block: 'nearest' });
  }

  /** Also check before a pick or type change replaces the current form. */
  private validWaitFields(): boolean {
    const invalid = this.mount.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      '[data-edit-field="params.key"]:invalid, [data-edit-field="params.durationMs"]:invalid, [data-edit-field="params.timeoutMs"]:invalid',
    );
    if (!invalid) return true;
    this.showEditError(invalid.dataset.editField === 'params.key'
      ? '请填写等待出现的文本。' : '请输入有效的等待时长，毫秒数须大于或等于 0。');
    invalid.reportValidity();
    return false;
  }

  /** 确定时一次提交表单草稿，预览和关闭均不改变导出稿。 */
  private saveEdit(stepId: string): void {
    if (this.editingLocked || !this.detailOpen) return;
    const original = this.editOriginal(stepId);
    if (!original || (this.isRecording() && !isCheckStep(original))) return;
    const view = this.mount.ownerDocument.defaultView;
    view?.clearTimeout(this.saveNoticeTimer);
    if (!this.validWaitFields()) return;
    const base = this.editorDraft?.id === stepId ? this.editorDraft : original;
    let saved = this.readEditorStep(base);
    if (isActionStep(saved)) {
      const error = actionError(saved, original, !!this.inserting);
      if (error) { this.showEditError(error); return; }
    }
    // Details edit fields only. The script owns the child list after a structural edit.
    if (saved.children !== original.children) saved.children = original.children;
    const countField = this.mount.querySelector<HTMLInputElement>('[data-edit-field="control.loopCount"]');
    if (countField && saved.control?.kind === 'while') {
      const digits = countField.value.trim() || '1';
      const count = Number(digits);
      const valid = /^[0-9]+$/.test(digits) && isLoopCount(count);
      countField.setCustomValidity(valid ? '' : '循环次数请填写 0 至 9007199254740991 的整数，仅限数字');
      if (!countField.reportValidity()) {
        this.clearSaveNotice();
        return;
      }
      if (countField.value !== countField.defaultValue) saved.control = { ...saved.control, loopCount: count };
      this.loopCountDraft = undefined;
    }
    const visualChanged = JSON.stringify({ locator: shotLocatorOf(original), target: original.target }) !== JSON.stringify({ locator: shotLocatorOf(saved), target: saved.target });
    if (visualChanged) {
      this.missingRunShots.delete(stepId);
      this.shotRequests.delete(stepId);
      this.stepShots.delete(stepId);
      this.invalidatedShots.set(stepId, typeof saved.target === 'object'
        ? '定位已修改，运行到该步骤时采集详情页配图。'
        : this.connected ? '定位已修改，旧截图已失效，正在重新获取…' : '定位已修改，旧截图已失效；连接目标后重新获取截图。');
      if (this.failureScene?.stepId === stepId) this.failureScene = undefined;
    }
    const inserting = this.inserting;
    if (inserting) {
      const { after } = inserting;
      if (after && !this.draftStep(after)) {
        this.showEditError('原插入位置已移除，请关闭后重新选择插入位置。');
        return;
      }
      // Use a neutral name so changing values cannot leave stale data in a group name.
      saved = { ...saved, control: { kind: 'sequence', name: TYPE_LABEL[saved.type] } };
      this.script = after ? ScriptEditor.insertAfter(this.script, after, saved) : ScriptEditor.insert(this.script, saved);
      this.inserting = undefined;
      this.focusAddedStep(saved.id);
    } else {
      this.script = ScriptEditor.updateNested(this.script, stepId, saved);
    }
    this.stepStatus.delete(stepId);
    this.editorDraft = saved;
    this.saveNotice = true;
    this.detailOpen = true;
    this.render(inserting ? stepId : undefined);
    if (visualChanged && this.connected) void this.captureDraftShot(saved);
    this.saveNoticeTimer = view?.setTimeout(() => this.clearSaveNotice(), 1600);
  }

  /** Dismiss the last success message without re-rendering an invalid field or losing its draft. */
  private clearSaveNotice(): void {
    this.mount.ownerDocument.defaultView?.clearTimeout(this.saveNoticeTimer);
    this.saveNotice = false;
    this.saveNoticeTimer = undefined;
    this.mount.querySelector('[data-save-notice]')?.remove();
    const button = this.mount.querySelector('[data-action="save-edit"]');
    if (button) button.textContent = '确定';
  }

  /**
   * 视觉判定的 apikey 配置引导。
   *
   * 为什么要有它：visionPrompt 没配 apikey 时执行器会判失败（不静默跳过），
   * 用户如果不知道去哪配，只会看到一个"断言失败"，无从下手。
   * 这里**只给配置途径，不收集也不展示密钥**：密钥存宿主进程的环境变量/用户级配置，
   * 绝不进 Script JSON（脚本是要导出分享的产物）。
   */
  private renderVisionKeyHint(): HTMLElement {
    const box = document.createElement('div');
    box.className = 'ui-shell-assert-hint ui-shell-vision-key-hint';
    box.setAttribute('data-vision-key-hint', 'true');
    box.textContent =
      '需要视觉模型密钥：宿主进程设置环境变量 VISION_API_KEY（可配 VISION_API_BASE / VISION_MODEL），' +
      '或写入 ~/.electron-auto-test/vision.json。密钥不会存进脚本。';
    return box;
  }

  private wrapAssertSlot(name: string, child: HTMLElement): HTMLElement {
    const wrap = document.createElement('div');
    wrap.setAttribute('data-assert-slot', name);
    wrap.appendChild(child);
    return wrap;
  }

  private pickButton(step: Step, field: PickField, label: string): HTMLButtonElement {
    const pick = document.createElement('button');
    pick.className = 'ui-shell-pick-btn';
    pick.textContent = label;
    pick.setAttribute('data-action', 'pick');
    pick.setAttribute('data-pick-step-id', step.id);
    pick.setAttribute('data-pick-field', field);
    if (!this.connected || !this.kernel.startPick) {
      pick.disabled = true;
      pick.title = '请先连接靶机';
    }
    return pick;
  }

  private renderPickBlock(
    step: Step, field: Exclude<PickField, 'action-locator'>, assertion: Assertion | undefined, label: string,
  ): HTMLElement {
    const box = document.createElement('div');
    box.appendChild(this.pickButton(step, field, label));
    const namedGroup = !!(step.control?.name);
    if (locatorIsPresent(assertion?.locator)) {
      const encap = document.createElement('div');
      encap.className = 'ui-shell-encap';
      encap.setAttribute('data-encap', 'true');
      encap.setAttribute('data-locator-human', 'true');
      encap.textContent = describeLocator(assertion!.locator) || '';
      box.appendChild(encap);
    } else {
      const hint = assertionPickHint(assertion);
      if (!(namedGroup && hint === '尚未选取')) {
        const encap = document.createElement('div');
        encap.className = 'ui-shell-encap';
        encap.setAttribute('data-encap', 'true');
        encap.setAttribute('data-locator-human', 'true');
        encap.textContent = hint;
        box.appendChild(encap);
      }
    }
    box.appendChild(locatorFields(field === 'assertion-locator' ? 'assertion.locator' : 'condition.locator', assertion?.locator));
    return box;
  }

  /** 切换时保留组名和次数的未保存编辑，关闭面板仍可丢弃整份草稿。 */
  private toggleLoopCondition(stepId: string): void {
    if (this.editingLocked) return;
    const base = this.editorDraft?.id === stepId ? this.editorDraft : this.findStep(stepId);
    if (base?.control?.kind !== 'while') return;
    const step = this.readEditorStep(base);
    const control = { ...base.control, ...step.control };
    if (control.condition) delete control.condition;
    else control.condition = { kind: 'visible' };
    this.clearSaveNotice();
    this.editorDraft = { ...step, control };
    this.renderEditArea(this.editorDraft);
    const focus = control.condition ? '[data-edit-field="condition.kind"]' : '[data-action="add-loop-condition"]';
    this.mount.querySelector<HTMLElement>(focus)?.focus();
  }

  /** 断言/条件类型变更：更新草稿并重渲染编辑区（让期望值字段按需出现/隐藏）。 */
  private onKindChange(stepId: string, which: 'assertion' | 'condition', kind: string): void {
    const original = this.findStep(stepId);
    if (!original) return;
    const base = this.editorDraft?.id === stepId ? this.editorDraft : original;
    if (!this.validWaitFields()) {
      const dropdown = this.mount.querySelector<HTMLSelectElement>(`[data-edit-field="${which}.kind"]`);
      const prior = which === 'assertion' ? stepAssertion(base) : base.control?.condition;
      if (dropdown && prior) dropdown.value = prior.kind;
      return;
    }
    const step = this.readEditorStep(base);
    let patch: Partial<Step>;
    if (which === 'assertion') {
      const assertion = stepAssertion(step) ?? ({ kind: 'visible' } as Assertion);
      patch = assertionEditPatch(step, { ...assertion, kind: kind as AssertionKind });
    } else {
      const condition = step.control?.condition ?? ({ kind: 'visible' } as Assertion);
      patch = { control: { ...step.control!, condition: { ...condition, kind: kind as AssertionKind } } };
    }
    this.editorDraft = { ...step, ...patch };
    this.renderEditArea(this.editorDraft);
  }

  /** Closing an overlay must not rebuild, or reset, the form below it. */
  private dismissInsertMenu(): void {
    this.insertMenuOpen = false;
    this.mount.querySelector('[data-insert-menu]')?.remove();
    this.mount.querySelector('[data-action="insert"]')?.setAttribute('aria-expanded', 'false');
  }

  private insertManualStep(type: string, placement?: string): void {
    const step = manualStep(type, 'manual-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8));
    if (!step) { this.render(); return; }
    const after = this.insertAtEnd ? undefined : this.selectedStepId;
    if (!isActionStep(step)) {
      this.insertStep(step, undefined, after);
      return;
    }
    // Keep the anchor fixed while the picker borrows the inspector. No placeholder
    // is added to the executable tree, exported script or screenshot collection.
    this.importSelection++;
    this.inserting = { step, after, placement: placement ?? '脚本末尾' };
    this.editorDraft = step;
    this.actionFields = new ActionFields(step.id);
    this.detailOpen = true;
    this.cfgPrimary = true;
    this.saveNotice = false;
    this.render();
  }

  private changeElseBranch(id: string, add: boolean): void {
    if (this.hasUnsavedInspector()) {
      this.syncBanner('请先保存或取消当前步骤的修改，再调整分支。');
      return;
    }
    this.script = add ? ScriptEditor.addElseBranch(this.script, id) : ScriptEditor.removeElseBranch(this.script, id);
    // 详情里保存的 children 必须与新结构一致，不能把已删除的分支写回脚本。
    if (this.detailOpen && this.selectedStepId === id) this.openInspector(id);
    else this.render();
  }

  /** spec §2.5：对已有组设 kind；多选则先打包再设。 */
  private applyGroupKind(kind: 'if' | 'while'): void {
    const ids = this.selectedIdsForGroup();
    if (ids.length === 0) return;
    if (ids.length === 1) {
      const s = this.findStep(ids[0]);
      if (!s) return;
      if (s.control?.kind === kind && this.detailOpen) return;
      if (this.hasUnsavedInspector()) {
        this.syncBanner('请先保存或取消当前步骤的修改，再更改组类型。');
        return;
      }
      if (!s.control) {
        this.script = ScriptEditor.updateNested(this.script, ids[0], {
          control: { kind: 'sequence', name: atomicGroupName(s) },
        });
      }
      const converted = ScriptEditor.setGroupKind(this.script, ids[0], kind);
      if (converted === this.script && s.control?.kind !== kind) {
        this.syncBanner('选择组有两条分支，转换会丢失分支。请先整理分支，再更改组类型。');
        return;
      }
      this.script = converted;
      this.packMenuIds = undefined;
      this.openInspector(ids[0]);
      return;
    }
    this.wrapSelection(kind, ids);
  }

  private selectedIdsForGroup(): string[] {
    if (this.selectedIds.size > 0) return [...this.selectedIds];
    if (this.selectedStepId) return [this.selectedStepId];
    return [];
  }

  /** 把当前多选的步骤整体包成控制流组（spec §2.5）。空选集不操作（边界安全）。 */
  private wrapSelection(kind: 'sequence' | 'if' | 'while', ids: string[]): void {
    const result = wrapEditorSelection(this.script, ids, kind, { name: defaultGroupName(kind) });
    if (typeof result === 'string') {
      if (result === 'branch') this.syncBanner('不能直接打包选择组的真假分支。请选择分支内的步骤或整个选择组。');
      if (result === 'scope') this.syncBanner('不能跨分支、循环或带结束校验的组打包。请在同一执行范围内重选。');
      return;
    }
    this.script = result.script;
    this.selectedStepId = result.groupId;
    this.selectedIds = new Set([result.groupId]);
    this.packMenuIds = undefined;
    this.detailOpen = kind !== 'sequence';
    this.cfgPrimary = true;
    this.render();
  }

  // ---- 嵌入式点选录制（spec §2.3）----
  /** 进入点选态：未连接时禁用并提示；订阅 'pick' 事件，调内核 startPick。 */
  private async startPickFor(
    stepId: string,
    field: PickField,
  ): Promise<void> {
    if (this.pickMode || this.cancellingPick || this.externalMode !== 'idle' || !this.validWaitFields()) return;
    const original = this.editOriginal(stepId);
    if (!original) return;
    const base = this.editorDraft?.id === stepId ? this.editorDraft : original;
    this.editorDraft = this.readEditorStep(base);
    if (this.running || this.recording || this.recordingStopping) {
      this.setBanner('当前正在运行或录制，请结束后再点选。'); return;
    }
    if (!this.connected) {
      this.setBanner('请先连接靶机，再点选元素。');
      return;
    }
    if (!this.kernel.startPick || !this.kernel.cancelPick) return; // 旧内核无点选能力：兜底静默
    const generation = ++this.captureGeneration;
    this.pickMode = true;
    this.pickTarget = { stepId, field, ready: false, observed: false };
    this.kernel.on?.('pick', this.onPick);
    // 准备时允许取消。监听安装前去点击，仍可能触发软件的业务动作。
    this.render();
    try {
      const frame = typeof original.target === 'object' ? { frameText: original.target.frameText } : undefined;
      if (field === 'action-locator' && isActionStep(original)) {
        await this.kernel.startPick({ ...frame, action: original.type });
      } else if (frame) await this.kernel.startPick(frame);
      else await this.kernel.startPick();
      if (generation !== this.captureGeneration || !this.pickTarget) return;
      this.pickTarget.ready = true;
      this.render();
    } catch (e) {
      if (generation !== this.captureGeneration) return;
      if (this.pickMode) this.exitPickMode(false);
      const msg = e instanceof Error ? e.message : String(e);
      this.setBanner(`点选启动失败：${msg}`);
      return;
    }
  }

  /** 点选命中：把完整 locator 不可变写回当前编辑步骤的目标字段，再退出点选态。 */
  private applyPick(loc: Locator, targetId?: string): void {
    const t = this.pickTarget;
    if (!t) return;
    // 边界兜底：跨 WS 的 locator 可能带 null 字段，统一还原为 undefined（§4.1）。
    const clean: Locator = {};
    for (const [k, v] of Object.entries(loc)) {
      if (v !== null && v !== undefined) (clean as Record<string, unknown>)[k] = v;
    }
    const original = this.editOriginal(t.stepId);
    if (!original || !this.detailOpen) { this.exitPickMode(!t.observed); return; }
    const base = this.editorDraft?.id === t.stepId ? this.editorDraft : original;
    const step = this.readEditorStep(base);
    const shared = sharesPickTarget(step, t.field === 'condition-locator');
    if (typeof step.target === 'object' && targetId && this.knownPages().some(page => page.id === targetId)) {
      this.editorDraft = step;
      this.exitPickMode(!t.observed);
      this.syncBanner('这一步绑定了业务子页，请在详情页内重新点选。已保留原设置。');
      return;
    }
    if (shared && targetId && typeof step.target !== 'object' && targetId !== (step.target ?? this.uniquePageId())) {
      this.editorDraft = step;
      this.exitPickMode(!t.observed);
      this.syncBanner(isLeafStep(step)
        ? '动作和后置校验必须在同一界面。已保留原设置，请将跨界面检查另设为断言步骤。'
        : '进入条件和组期望共用同一界面。已保留原稿，跨界面结果请另插入独立校验步骤。');
      return;
    }
    let patch: Partial<Step>;
    if (t.field === 'action-locator') {
      patch = { locator: clean };
    } else if (t.field === 'assertion-locator') {
      const assertion = stepAssertion(step) ?? { kind: 'visible' as const };
      patch = assertionEditPatch(step, { ...assertion, locator: clean });
    } else {
      const ctrl = step?.control ?? { kind: 'if' as const };
      const condition = ctrl.condition ?? { kind: 'visible' as const };
      patch = { control: { ...ctrl, condition: { ...condition, locator: clean } } };
    }
    // Picking edits the locator. A transient observation ID cannot replace a reusable binding.
    if (targetId && !shared && typeof step.target !== 'object') patch.target = targetId;
    this.importSelection++;
    this.editorDraft = { ...step, ...patch };
    // A shared pick is single-use. Its hit already closed the remote listener.
    this.exitPickMode(!t.observed);
    if (typeof step.target === 'object') this.setBanner('已更新定位，回放时仍按详情页业务标识查找。');
  }

  private stopListeningForPick(): void {
    this.pickMode = false;
    this.pickTarget = undefined;
    this.kernel.off?.('pick', this.onPick);
  }

  private exitPickMode(cancelKernel = true): void {
    const generation = ++this.captureGeneration;
    const cancel = cancelKernel && this.pickMode;
    // Even the first busy event may still be in transit. The cancellation reply
    // separates the previous pick's queued events from the next subscription.
    this.cancellingPick = cancel && !!this.sharedSnapshot?.connected;
    if (cancel && this.pickTarget?.observed) this.externalMode = 'picking';
    this.stopListeningForPick();
    if (cancel) void this.cancelRemotePick(generation);
    this.render();
  }

  private async cancelRemotePick(generation: number): Promise<void> {
    try {
      await this.kernel.cancelPick?.();
    } catch (error) {
      if (generation !== this.captureGeneration || !this.connected) return;
      this.setBanner('点选取消未确认，' + (error instanceof Error ? error.message : String(error)));
    } finally {
      if (generation === this.captureGeneration && this.cancellingPick) {
        this.cancellingPick = false;
        this.syncActivityControls();
      }
    }
  }

  /** 导出脚本为 JSON 文件下载。配图写进同一份 JSON 的 shots。 */
  private async downloadScript(): Promise<void> {
    const draft = await this.shotRequests.forDownload(this.getScript());
    const json = ScriptEditor.save(draft);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'script.json'; a.click();
    URL.revokeObjectURL(url);
  }

  /** 测试/导出用：stepId → png base64。 */
  getStepShots(): Record<string, string> {
    const out: Record<string, string> = Object.create(null);
    for (const [id, s] of this.stepShots) out[id] = s.png;
    return out;
  }

  /**
   * 断言友好封装（M3 补全核心）：在某步骤后插入一条断言步骤。
   * kind 映射到用户友好语义（见 assertionKindLabel）；waitMs 为"检测前等待"，
   * 供 Agent 推理或异步渲染留时间（如"等待 N 秒后检测元素值"）。
   */
  insertAssertion(
    kind: AssertionKind,
    locator: Locator,
    value?: string,
    waitMs = 0,
  ): void {
    const assertion: Assertion = { kind, locator: { ...locator } };
    if (value !== undefined) assertion.value = value;
    if (waitMs > 0) assertion.waitMs = waitMs;
    const step: Step = {
      id: `assert-${Date.now().toString(36)}-${++assertSeq}`,
      type: 'assert',
      source: 'manual',
      params: { assertion },
    };
    if (this.currentTargetId) step.target = this.currentTargetId;
    this.insertStep(step);
  }

  // ---- 运行全部（R3）----

  /** 步骤运行态旁挂表（stepId → status）；不入 Step 模型，见 StepRunStatus 注释。 */
  private stepStatus = new Map<string, StepRunStatus>();
  /** A step can stop playback even when its action's outcome is still unknown. */
  private stoppedStep?: { id: string; failed: boolean };
  private failureScene?: FailureScene;
  /** 未连接点运行全部等：不依赖 failedStepId 的提醒文案。 */
  private runNoticeText?: string;

  /** 运行态变化钩子：宿主/测试可观察逐步流转（含 running 中间态）。 */
  onStepStatusChange?: (stepId: string, status: StepRunStatus) => void;

  /** 查询某步运行态；未跑过默认 pending。 */
  getStepStatus(stepId: string): StepRunStatus {
    return this.stepStatus.get(stepId) ?? 'pending';
  }

  // ---- 选中态（M3-R4）：UiShell 是唯一真相源 ----

  /** 当前选中步骤 id（未选中=undefined）。 */
  getSelectedStepId(): string | undefined {
    return this.selectedStepId;
  }

  /** 选中某步：同时同步列表项与 CFG 节点的选中态。选不存在的 id 不产生任何选中态。 */
  selectStep(stepId: string): void {
    // 校验 id 是否真实存在于脚本（防脏数据）；不存在则清空选中。
    const exists = !!this.draftStep(stepId);
    if (!exists) {
      this.clearSelection();
      return;
    }
    this.selectedStepId = stepId;
    this.syncSelectedDom(stepId);
    this.showStoredShot(stepId);
  }

  /**
   * 按 stepId 查列表项 DOM。
   *
   * 刻意**不用** `querySelector(`[data-step-id="${id}"]`)` 拼接选择器：
   * stepId 由脚本自由命名，可能含 `"` `\` `]` 空格等 CSS 特殊字符，
   * 拼接后在真实 Chromium 会抛 SyntaxError 使整页 JS 中断（jsdom 下则静默选空，
   * 单测因只用安全 id 而看不见）。改为属性精确比对，从根上消除选择器注入。
   */
  private findStepItemEl(stepId: string): Element | undefined {
    for (const el of this.mount.querySelectorAll('[data-step-id]')) {
      if (el.getAttribute('data-step-id') === stepId) return el;
    }
    return undefined;
  }

  /**
   * 在单个列表项上标记/取消选中。
   *
   * 属性与 class **必须同时设置**：`data-step-selected` 供测试与程序查询，
   * `is-selected` class 是 CSS 挂点（用户能看见的那一半）。
   * 曾出现只打属性、index.html 无对应规则 → 点 CFG 节点时列表侧零视觉反馈，
   * 而只断言属性的测试完全看不出来。故收敛到这一处，避免两者再分叉。
   */
  private markStepItemSelected(el: Element | undefined, selected: boolean): void {
    if (!el) return;
    el.setAttribute('data-step-selected', selected ? 'true' : 'false');
    el.classList.toggle('is-selected', selected);
  }

  /** 清除选中态（列表项与 CFG 节点都还原）。 */
  private clearSelection(): void {
    if (this.selectedStepId) {
      this.markStepItemSelected(this.findStepItemEl(this.selectedStepId), false);
    }
    this.cfgView?.setSelected(undefined);
    this.selectedStepId = undefined;
  }

  /**
   * 把当前 stepStatus Map 全部回填到 CFG 节点（CFG update 重置为 pending 后调用，
   * 保证图节点与列表项状态始终一致——同一真相源，不各算一套）。
   */
  private syncAllCfgStatuses(): void {
    if (!this.cfgView) return;
    for (const id of this.cfgView.visibleStepIds()) {
      this.cfgView.restoreStatus(id, this.getStepStatus(id));
    }
  }

  /**
   * 把"哪些步已有高亮截图"全量回填到 CFG 卡片（节点重建后调用）。
   * 与 syncAllCfgStatuses 同构：卡片提示与 stepShots 保持同一真相源，不由视图各算一套。
   */
  private syncAllCfgShots(): void {
    if (!this.cfgView) return;
    for (const id of this.cfgView.visibleStepIds()) {
      const shot = this.previewShot(id);
      this.cfgView.setShot(id, !!shot && !shot.unreadable);
    }
  }

  /** 把选中态同步到两个兄弟视图（列表项 + CFG 节点）。 */
  private syncSelectedDom(stepId: string): void {
    // 列表项：先清旧、再置新。
    this.mount.querySelectorAll('[data-step-selected="true"]').forEach((el) =>
      this.markStepItemSelected(el, false),
    );
    this.markStepItemSelected(this.findStepItemEl(stepId), true);
    this.cfgView?.reveal(stepId);
    this.cfgView?.setSelected(stepId, this.selectedIds);
  }

  /** 单次运行内的 id→Step 索引（O(1) 查找），避免每步重建扁平数组（O(n²)→O(n)）。 */
  private runIndex?: Map<string, Step>;

  /**
   * 高亮"代际号"：每次 runAll 开始 ++、结束再 ++。
   * 迟到的异步 locateVisual 回调若携带的代际 ≠ 当前代际，则丢弃其渲染。
   * 目的（可运行性审查结论）：同时消除两类缺陷 ——
   *  (1) 多步快速执行时 locateVisual 乱序 resolve 导致高亮停在旧步；
   *  (2) 运行结束 finally 清屏后，迟到渲染又画上"幽灵框"且永不清除。
   * 仅用"当前步 id 守卫"治不了 (2)（结束时当前步仍是末步，守卫会放行）。
   */
  private highlightGen = 0;

  /**
   * 运行当前所有步骤（原「回放」，spec §2.3.4 改名「运行全部」）。
   * 流式：每步 running/pass/fail 即时回显，并让高亮自动跟随当前步（P1）。
   * 兼容：内核若忽略 onStepResult（旧实现），据汇总结果回填状态。
   * @param fromStepId 可选「从此处运行」起点（spec §2.7）：前序跳过该步之前的步骤。
   */
  async runAll(fromStepId?: string): Promise<PlaybackResult> {
    if (this.editingLocked || this.cancellingPick || this.recording) return { ok: false };
    if (this.hasUnsavedInspector()) {
      this.syncBanner('请先确定或关闭当前步骤，再运行脚本。');
      return { ok: false };
    }
    this.running = true;
    this.requestedStart = fromStepId;
    this.cancelPendingShots();
    this.resetRunStatus();
    this.render();
    try { return await this.runCurrentScript(fromStepId); }
    finally { this.running = false; this.requestedStart = undefined; this.syncActivityControls(); }
  }

  private async runCurrentScript(fromStepId?: string): Promise<PlaybackResult> {
    // 本次运行的步骤索引快照：单次构建，后续每步 O(1) 命中（避免 O(n²) 重复扁平化）。
    const runSteps = flattenSteps(this.script.steps);
    this.runIndex = new Map(runSteps.map((s) => [s.id, s]));
    ++this.highlightGen;

    // 进度监听器：每次运行订阅一次、结束时退订一次，避免多次 runAll 回调叠加。
    // 只需这一处订阅 —— CFG 节点状态由 setStepStatus 单点分发，不另开订阅。
    this.kernel.on?.('step-progress', this.onProgress);

    // 未连接就没有靶机可拍，不传计划（保持 playback 两参调用，也不让内核做无谓的截图尝试）。
    const shotPlan = this.connected ? this.buildShotPlan() : undefined;
    let res: PlaybackResult = { ok: false };
    try {
      res = (shotPlan === undefined
        ? await this.kernel.playback(this.getScript(), fromStepId)
        : await this.kernel.playback(this.getScript(), fromStepId, shotPlan)) ?? { ok: false };
    } catch (err) {
      // playback 抛错（桥校验失败、WS 断开、if 条件崩）以前会让 res 未赋值，
      // 后面读 res.ok 再抛一次，void runAll() 吞掉 → 用户点「运行全部」零反馈。
      const msg = err instanceof Error ? err.message : String(err);
      const uncertain = err instanceof Error && 'delivery' in err && err.delivery === 'unknown';
      this.runNoticeText = uncertain ? msg : `运行失败：${msg}`;
      res = { ok: false };
    } finally {
      // 退订必须与订阅配对，否则多次 runAll 的回调会叠加。
      this.kernel.off?.('step-progress', this.onProgress);
      // 先作废本代际，再清屏：此后任何迟到渲染都会被代际守卫丢弃。
      this.highlightGen++;
      this.clearHighlight();
      this.runIndex = undefined;
    }

    // A terminal publication for this exact request survives a lost RPC reply.
    const sharedRun = this.completedLocalRun;
    if (sharedRun) {
      this.restoreRunSteps(sharedRun);
      res = sharedRun.result ?? res;
    } else this.clearActionPreview();
    this.applyRunSummary(res, fromStepId, runSteps);
    if (sharedRun) {
      this.applySharedRunNotice(sharedRun);
    } else if (res.ok) {
      this.stoppedStep = undefined;
      this.runNoticeText = undefined;
    } else {
      this.stoppedStep = res.failedStepId ? { id: res.failedStepId, failed: !this.activeRunId } : undefined;
      if (res.error) this.runNoticeText = `运行中断：${res.error}`;
      if (!this.runNoticeText && !res.failedStepId) {
        this.runNoticeText = '运行失败，未定位到具体步骤。请查看 CFG 运行态。';
      }
    }
    if (!res.ok && res.failedStepId && this.draftStep(res.failedStepId)) {
      if (sharedRun?.failure?.stepId === res.failedStepId) this.applySharedFailure(sharedRun.failure);
      else await this.captureFailureScene(res.failedStepId);
    } else this.render();
    return res;
  }

  /** 把某步的 CFG 节点与列表项滚入视口（失败高亮用；运行跟随由 CFG setStatus 处理）。 */
  private scrollStepIntoView(stepId: string): void {
    this.cfgView?.reveal(stepId);
    const cfgNode = [...this.mount.querySelectorAll<HTMLElement>('[data-cfg-node]')].find(node => node.getAttribute('data-cfg-node') === stepId);
    if (cfgNode && typeof cfgNode.scrollIntoView === 'function') {
      cfgNode.scrollIntoView({ block: 'nearest' });
    }
    const listItem = this.findStepItemEl(stepId);
    if (listItem && typeof listItem.scrollIntoView === 'function') {
      listItem.scrollIntoView({ block: 'nearest' });
    }
  }

  /** 兼容旧「回放」入口（既有调用方零改动）。 */
  async playback(): Promise<PlaybackResult> {
    return this.runAll();
  }

  /**
   * 非破坏性预演：只验证每一步的 locator 在当前界面状态下能不能定位到，**不执行任何操作**。
   *
   * 用途：Agent 刚生成完脚本时先过一遍，快速知道"哪些元素现在就找得到"。
   * 适用范围（刻意如此，不是缺陷）：只对当前界面状态下就存在的元素有效。第 1 步通常有效；
   * 第 3 步那种"前两步跑完才出现"的元素，预演必然找不到 —— 那是预期行为，报成
   * `notYetPresent` 并说明原因，**绝不能报成错误**，否则会把 Agent 带偏。
   *
   * 副作用约定：全程只调 `kernel.locateVisual`（只读取 bounding box）。
   * 不点击、不填值、不切窗口、不调 playback、不截图，被测软件状态前后完全一致。
   *
   * 已知限制（刻意不绕过）：`locateVisual` 作用于当前选中的窗口，故跨窗口步骤
   * （step.target 指向别的窗口）会被判成 `notYetPresent`。为它调 selectTarget
   * 就等于产生副作用，与"非破坏性"相悖 —— 宁可结论保守，也不动靶机。
   */
  async dryRun(): Promise<DryRunReport> {
    const empty: DryRunReport = { ran: false, results: [], foundCount: 0, notYetCount: 0 };
    if (!this.connected) return { ...empty, notice: '未连接靶机，无法预演（先连上靶机再试）' };
    if (typeof this.kernel.locateVisual !== 'function') {
      return { ...empty, notice: '当前内核不支持视觉定位，无法预演' };
    }

    const results: DryRunStepResult[] = [];
    for (const step of flattenSteps(this.script.steps)) {
      if (!isLeafStep(step)) continue;
      const loc = shotLocatorOf(step);
      // 整页断言（textContains）与纯等待没有"要操作的元素"，谈不上定位，跳过。
      if (!loc) continue;
      results.push(await this.probeStep(step, loc));
    }
    return {
      ran: true,
      results,
      foundCount: results.filter((r) => r.outcome === 'found').length,
      notYetCount: results.filter((r) => r.outcome === 'notYetPresent').length,
    };
  }

  /** 预演单步：只定位、不操作。定位失败（含内核抛错）一律算"当前状态下不存在"，不算失败。 */
  private async probeStep(step: Step, loc: Locator): Promise<DryRunStepResult> {
    const what = describeLocator(loc) || step.id;
    if (typeof step.target === 'object') {
      return { stepId: step.id, outcome: 'notYetPresent', message: '运行到此步骤时核对详情页业务标识' };
    }
    try {
      // 跨 WS 边界兜底：不依赖解构默认值，显式 ?? {}（§4.1 清单 1）。
      const rect = (await this.kernel.locateVisual(loc)) ?? {};
      if (rect.visible && rect.width > 0 && rect.height > 0) {
        return { stepId: step.id, outcome: 'found', message: `已确认存在：${what}`, rect };
      }
    } catch (err) {
      // 定位服务不可用等原因：如实带进文案，但不中断预演、也不把它报成脚本的错。
      const why = err instanceof Error ? err.message : String(err);
      return {
        stepId: step.id,
        outcome: 'notYetPresent',
        message: `当前状态下无法确认「${what}」（${why}）；若该元素需前序步骤执行后才出现，属预期行为`,
      };
    }
    return {
      stepId: step.id,
      outcome: 'notYetPresent',
      message: `该元素需前序步骤执行后才出现，无法在预演阶段验证：${what}`,
    };
  }

  private resetRunStatus(): void {
    this.retireRunSources();
    this.playbackOrigin = undefined;
    this.interrupted = undefined;
    this.recoveryConflict = false;
    this.localDraft = true;
    this.sharedRunMatchesScript = false;
    this.stepStatus.clear();
    this.stoppedStep = undefined;
    this.runNoticeText = undefined;
    this.failureScene = undefined;
    this.completedLocalRun = undefined;
    this.actionPreview = undefined;
    this.activeRunId = undefined;
    // 重建回调从已清空的状态表和现存图片中恢复两类标记。
    this.cfgView?.update(this.script);
  }

  /**
   * 逐步截图计划：每个叶子步骤一张，高亮它要操作的那个元素。
   * 组节点跳过（它不是"要操作的元素"）；无 locator 的步骤（纯等待 / 整页断言）也要拍整页，
   * 这样舞台的逐步流才不会断档。
   */
  private buildShotPlan(): StepShotPlan {
    const plan: StepShotPlan = Object.create(null);
    for (const step of flattenSteps(this.script.steps)) {
      if (!isLeafStep(step)) continue;
      const entry: { highlight?: Locator; target?: string } = {};
      const loc = shotLocatorOf(step);
      if (loc) entry.highlight = loc;
      if (typeof step.target === 'string') entry.target = step.target;
      plan[step.id] = entry;
    }
    return plan;
  }

  /** A failure is evidence for this run only. It must never replace a saved step illustration. */
  private previewShot(stepId: string): StoredShot | undefined {
    if (this.actionPreview?.stepId === stepId) return this.actionPreview.shot;
    return this.failureScene?.stepId === stepId ? this.failureScene.shot : this.stepShots.get(stepId);
  }

  private async captureFailureScene(stepId: string): Promise<void> {
    const step = this.findStep(stepId);
    if (!step) return;
    const scene: FailureScene = { stepId, state: 'capturing' };
    this.failureScene = scene;
    this.shotRequests.delete(stepId);
    this.displayFailure(stepId);
    if (typeof step.target === 'object') {
      // The client cannot recover a run-local Frame from the current observation cursor.
      scene.state = 'unavailable';
      scene.error = '本次运行未提供详情页失败截图。';
      this.showFailureScene(scene);
      return;
    }
    await this.captureStepShot(stepId, scene, undefined, step.target);
    if (this.failureScene !== scene) return;
    const stored = scene.shot;
    scene.state = stored && !stored.unreadable ? 'ready' : 'unavailable';
    const locator = shotLocatorOf(step);
    if (scene.state === 'ready' && locator) {
      try {
        if (step.target) await this.kernel.selectTarget(step.target);
        const rect = await this.kernel.locateVisual(locator);
        if (rect.visible && rect.width > 0 && rect.height > 0) scene.rect = rect;
        else scene.error = '元素当前不可定位或不可见，无法绘制红框。';
      } catch { /* An unavailable locator must not fabricate a rectangle or hide the failed run. */ }
    } else if (!locator) scene.error = '此步骤未提供元素定位（例如整页条件）；高亮区域不适用。';
    if (this.failureScene !== scene) return;
    // The user may have hovered another step while the locator was being read.
    this.applyPreview();
  }

  /** Server evidence belongs to a completed run; displaying it must not query a later application state. */
  private applySharedFailure(failure: NonNullable<SharedRun['failure']>): void {
    const stepId = failure.stepId;
    this.shotRequests.delete(stepId);
    const shot: StoredShot | undefined = failure.pngBase64 ? { png: failure.pngBase64, source: 'run' } : undefined;
    this.failureScene = { stepId, shot, state: shot ? 'ready' : 'unavailable', rect: failure.rect, error: failure.error };
    this.displayFailure(stepId);
  }

  /** 即使没有逐步通知或现场图，也能从终态定位失败步骤。编辑中的表单保留在原处。 */
  private displayFailure(stepId: string): void {
    const follow = !this.detailOpen && !!this.draftStep(stepId);
    if (follow) {
      this.packMenuIds = undefined;
      this.selectedStepId = stepId; this.selectedIds = new Set([stepId]);
      this.previewStepId = stepId; this.previewFromHover = false;
    }
    this.refreshRunDisplay();
    if (follow) this.scrollStepIntoView(stepId);
  }

  private ownsPreviewImage(stage: HTMLElement, stepId: string, image: HTMLImageElement): boolean {
    const stored = this.previewShot(stepId);
    return !!stored && !stored.unreadable && this.displayedShots.get(image) === stored &&
      image.parentElement === stage && stage.dataset.previewStep === stepId && this.mount.contains(stage);
  }

  private showFailureScene(scene: FailureScene): void {
    const stage = this.mount.querySelector<HTMLElement>('[data-stage]');
    if (!stage || stage.dataset.previewStep !== scene.stepId || this.failureScene !== scene) return;
    stage.querySelector('[data-scene-notice]')?.remove();
    if (scene.shot?.unreadable) {
      stage.dataset.failureCapture = 'unavailable';
      return;
    }
    stage.dataset.failureCapture = scene.state;
    if (scene.rect) {
      const image = stage.querySelector('img');
      if (!image || !this.ownsPreviewImage(stage, scene.stepId, image)) return;
      image.onload = () => {
        if (this.failureScene === scene && this.ownsPreviewImage(stage, scene.stepId, image)) {
          this.renderHighlight(scene.stepId, scene.rect);
        }
      };
      this.renderHighlight(scene.stepId, scene.rect);
    }
    else {
      const message = document.createElement('div');
      message.className = 'ui-shell-scene-notice';
      message.setAttribute('data-scene-notice', 'true');
      message.textContent = scene.state === 'capturing' ? '正在获取本次失败现场…'
        : scene.state === 'unavailable' ? '本次失败现场截图不可用，未使用旧截图替代。'
        : scene.error || '本次失败现场：元素当前不可定位，无法绘制红框。';
      stage.append(message);
    }
  }

  private setStepStatus(stepId: string, status: StepRunStatus): void {
    this.stepStatus.set(stepId, status);
    // 顺序要求：**先把状态落到视图，再广播钩子**。
    // 钩子是对外可观测点，订阅者会在回调里读 DOM；若先广播后更新，订阅者读到的是
    // 上一步的旧状态（滞后一步）。R3 的高亮占位框曾踩过同一个坑，此处同理。
    // CFG 与列表项共用同一 stepStatus Map，状态不各算一套。
    this.cfgView?.setStatus(stepId, status);
    if (status === 'running') {
      this.previewStepId = stepId;
      this.previewFromHover = false;
      this.showStoredShot(stepId);
    } else if (this.mount.querySelector('[data-stage]')?.getAttribute('data-preview-step') === stepId) {
      this.updatePreviewContext(stepId);
    }
    this.onStepStatusChange?.(stepId, status);
  }

  /** Local execution and restored sessions use the same evidence to finish painting their steps. */
  private applyRunSummary(res: PlaybackResult, fromStepId?: string, runSteps?: Step[]): void {
    if (this.stepStatus.size === 0) this.backfillStatus(runSteps ?? flattenSteps(this.script.steps), res, fromStepId);
    if (!res.ok && res.failedStepId) this.stepStatus.set(res.failedStepId, 'fail');
  }

  /** A summary proves a successful prefix only when the execution path is linear and its bounds are known. */
  private backfillStatus(steps: Step[], res: PlaybackResult, fromStepId?: string): void {
    if (steps.some(step => step.control?.kind === 'if' || step.control?.kind === 'while')) return;
    const start = fromStepId === undefined ? 0 : steps.findIndex(step => step.id === fromStepId);
    const end = res.ok ? steps.length : steps.findIndex(step => step.id === res.failedStepId);
    if (start < 0) return;
    for (let index = start; index < end; index++) {
      const step = steps[index];
      if (isLeafStep(step)) this.stepStatus.set(step.id, 'pass');
    }
  }

  // ---- 高亮跟随（P1）----

  /** 上一次成功定位的坐标：新步骤占位框先沿用它，避免 CDP 往返期间无反馈。 */
  private lastRect?: VisualRect;

  /** 录制追加可以先于下一次完整渲染。此时只从新稿读，不用旧索引。 */
  private draftStep(stepId: string): Step | undefined {
    if (this.indexedScript === this.script) return this.previewSteps.get(stepId);
    const last = this.script.steps.at(-1);
    return last?.id === stepId ? last : findStep(this.script.steps, stepId);
  }

  private findStep(stepId: string): Step | undefined {
    if (this.runIndex) return this.runIndex.get(stepId);
    return this.draftStep(stepId);
  }

  /** 定位当前步元素并精修高亮框坐标；无 locator 或定位失败则静默跳过。 */
  private async followHighlight(stepId: string, gen?: number): Promise<void> {
    const loc = this.findStep(stepId)?.locator;
    if (!loc) return;
    try {
      const rect = await this.kernel.locateVisual(loc);
      this.lastRect = rect;
      this.renderHighlight(stepId, rect, gen);
    } catch (err) {
      // 高亮是辅助能力：元素消失/未连接等失败不得中断运行全部。
      console.warn('[UiShell] 高亮跟随失败（不影响运行）:', err instanceof Error ? err.message : err);
    }
  }

  /**
   * 渲染唯一高亮框（先清旧再画新，保证舞台上恒有 0 或 1 个）。
   * @param gen 发起时的代际号；不传=手动高亮（不受运行代际约束）。
   *            传入且与当前代际不符 → 本次渲染已作废，直接丢弃。
   */
  private renderHighlight(stepId: string, rect: VisualRect | undefined, gen?: number): void {
    if (gen !== undefined && gen !== this.highlightGen) return; // 迟到/乱序渲染作废
    this.clearHighlight();
    const stage = this.mount.querySelector('[data-stage]') as HTMLElement | null;
    if (!stage) return;
    const r = rect ?? { x: 0, y: 0, width: 0, height: 0, visible: false, inViewport: false };
    const img = stage.querySelector('img.ui-shell-frame-img') as HTMLImageElement | null;
    let boxRect = { x: r.x, y: r.y, width: r.width, height: r.height };
    if (img && img.naturalWidth && img.clientWidth) {
      const layout = {
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        clientWidth: img.clientWidth,
        clientHeight: img.clientHeight,
      };
      const vp = viewportFromRect(r, layout);
      boxRect = mapHighlightRect(boxRect, vp, layout);
    }
    const box = document.createElement('div');
    box.className = 'ui-shell-highlight' + (rect ? '' : ' is-pending') + (this.stepStatus.get(stepId) === 'fail' ? ' is-fail' : '');
    box.setAttribute('data-highlight', 'true');
    box.setAttribute('data-highlight-step', stepId);
    const step = this.findStep(stepId);
    box.style.cssText =
      `position:absolute;left:${boxRect.x}px;top:${boxRect.y}px;` +
      `width:${boxRect.width}px;height:${boxRect.height}px;` +
      'pointer-events:none;box-sizing:border-box;z-index:3;';
    stage.appendChild(box);
    if (step) {
      const tag = document.createElement('div');
      tag.className = 'ui-shell-highlight-tag';
      tag.setAttribute('data-highlight-tag', 'true');
      tag.textContent = describeStepBrief(step);
      tag.style.cssText =
        `position:absolute;left:${boxRect.x}px;top:${Math.max(0, boxRect.y - 22)}px;` +
        'pointer-events:none;z-index:4;';
      stage.appendChild(tag);
    }
  }

  private clearHighlight(): void {
    this.mount.querySelectorAll('[data-highlight],[data-highlight-tag]').forEach((el) => el.remove());
  }

  // ---- 可视化 ----

  async highlight(loc: Locator): Promise<VisualRect> {
    return this.kernel.locateVisual(loc);
  }

  async captureFrame(): Promise<Buffer> {
    return this.kernel.screenshot();
  }

  private readonly shotRequests = new StepImageRequests();

  private knownPages() {
    try { return this.kernel.listTargets().filter(entry => entry.type === 'page'); }
    catch { return []; }
  }

  private uniquePageId(): string | undefined {
    const pages = this.knownPages();
    return pages.length === 1 ? pages[0].id : undefined;
  }

  /** A draft follows the same default as replay. An Agent's observation cursor may be on another page. */
  private async captureDraftShot(step: Step): Promise<void> {
    if (!this.connected || isPureTimer(step)) return;
    if (typeof step.target === 'object') return;
    let target = step.target;
    if (!target) {
      target = this.uniquePageId();
      if (!target) {
        if (this.invalidatedShots.has(step.id)) {
          this.invalidatedShots.set(step.id, '定位已修改，无法确认唯一软件界面，暂无截图。');
          if (this.selectedStepId === step.id) this.showStoredShot(step.id);
        }
        return;
      }
    }
    await this.captureStepShot(step.id, 'observation', shotLocatorOf(step), target);
  }

  private async captureStepShot(stepId: string, source: ShotSource | FailureScene, loc?: Locator, target?: string): Promise<void> {
    if (!this.connected) return;
    const ticket = this.shotRequests.begin(stepId, typeof source === 'string');
    let accepted: string | undefined;
    try {
      const opts: { highlight?: Locator; target?: string } = {};
      if (loc) opts.highlight = loc;
      if (target) opts.target = target;
      const buf = Object.keys(opts).length > 0
        ? await this.kernel.screenshot(opts)
        : await this.kernel.screenshot();
      const png = pngBase64(buf);
      if (!this.shotRequests.current(stepId, ticket)) return;
      if (!png || png.length < 8) return;
      if (typeof source === 'string') {
        this.storedStepShot(stepId, png, source);
        accepted = png;
      } else {
        if (this.failureScene !== source) return;
        source.shot = { png, source: 'run' };
        this.cfgView?.setShot(stepId, true);
      }
      if ((this.previewStepId ?? this.selectedStepId) === stepId) this.applyPreview();
    } catch (err) {
      if (this.shotRequests.current(stepId, ticket) && this.invalidatedShots.has(stepId)) {
        this.invalidatedShots.set(stepId, `该步截图不可用：${(err instanceof Error ? err.message : String(err)).slice(0, 400)}`);
        if ((this.previewStepId ?? this.selectedStepId) === stepId) this.applyPreview();
      }
      console.warn('[UiShell] 步骤截图失败:', err instanceof Error ? err.message : err);
    } finally {
      this.shotRequests.complete(stepId, ticket, accepted);
    }
  }

  /**
   * 仅给共享会话尚未执行的 Agent 稿补拍当前观察：有 locator 走录制同款 highlight 截图，
   * 整页条件拍未高亮整页，纯计时步骤没有配图。
   * 已有图的 id 不覆盖（录制当场拍的比事后整页更接近操作瞬间）。
   */
  private async backfillStepShots(): Promise<void> {
    if (!this.connected) return;
    const gen = ++this.shotBackfillGen;
    // A capture yields to the editor. Resolve each id again so a saved or deleted step
    // cannot be overwritten by an older locator that was still waiting its turn.
    for (const id of [...this.previewSteps.keys()]) {
      if (gen !== this.shotBackfillGen) return;
      const step = this.previewSteps.get(id);
      if (!step || !isLeafStep(step) || this.missingRunShots.has(id)) continue;
      if (this.stepShots.has(id) || this.shotRequests.has(id)) continue;
      await this.captureDraftShot(step);
    }
  }

  /** 舞台只显示该步缓存图，不刷实时流。悬停也会走这里，离开不撤回。 */
  private updatePreviewContext(stepId?: string): void {
    const context = this.mount.querySelector<HTMLElement>('[data-preview-context]');
    if (!context) return;
    const status = stepId ? this.stepStatus.get(stepId) : undefined;
    const failure = !!stepId && this.failureScene?.stepId === stepId;
    context.setAttribute('data-preview-status', failure ? 'fail' : status ?? 'pending');
    context.textContent = failure ? '本次失败现场' : this.recording ? '最近录制步骤 · 截图'
      : !stepId ? '选择步骤查看截图' : status === 'pass' ? '选中步骤 · 已通过'
      : status === 'fail' ? '选中步骤 · 执行失败' : status === 'running' ? '当前步骤 · 执行中' : '选中步骤 · 本轮未执行';
    const shot = stepId && this.previewShot(stepId);
    if (shot && !shot.unreadable && !failure && !this.recording) {
      context.textContent += ' · ' + shotSourceLabel[shot.source];
      if ((status === 'running' || this.externalMode === 'running') && shot.source !== 'preview' && shot.source !== 'run') {
        context.textContent += ' · 本轮配图待更新';
      }
    }
    const step = stepId ? this.previewSteps.get(stepId) : undefined;
    if (step && !failure && !shotLocatorOf(step)) context.textContent += ' · 无元素区域，高亮不适用';
    if (step?.type === 'selectFile' && step.params?.files?.length) {
      context.appendChild(fileReferences(step.params.files));
    }
  }

  private showStoredShot(stepId: string): void {
    const stage = this.mount.querySelector('[data-stage]') as HTMLElement | null;
    if (!stage) return;
    stage.setAttribute('data-preview-step', stepId);
    this.updatePreviewContext(stepId);
    stage.querySelector('[data-scene-notice]')?.remove();
    if (this.failureScene?.stepId !== stepId) stage.removeAttribute('data-failure-capture');
    stage.removeAttribute('data-preview-empty');
    const shot = this.previewShot(stepId);
    const hint = stage.querySelector('[data-frame]') as HTMLElement | null;
    const previous = stage.querySelector<HTMLImageElement>('img.ui-shell-frame-img');
    if (!shot || shot.unreadable) {
      previous?.remove();
      this.clearHighlight();
      if (shot?.unreadable) {
        if (hint) hint.textContent = '步骤配图损坏，无法显示。';
        if (this.failureScene?.stepId === stepId) stage.setAttribute('data-failure-capture', 'unavailable');
        return;
      }
      const step = this.previewSteps.get(stepId);
      const empty = this.getStepStatus(stepId) === 'pending' ? SHOT_HINT_NONE
        : step && isPureTimer(step) ? '定时等待无界面配图。' : '暂无截图';
      if (hint) hint.textContent = this.invalidatedShots.get(stepId) ?? empty;
      if (this.failureScene?.stepId === stepId) this.showFailureScene(this.failureScene);
      return;
    }
    if (!previous || this.displayedShots.get(previous) !== shot) {
      // Use a separate decoder for a new picture. An old error can arrive
      // after the user changes steps or imports a file with the same IDs.
      const img = document.createElement('img');
      img.className = 'ui-shell-frame-img';
      img.alt = '当前步骤保存的截图';
      img.style.cssText = 'width:100%;height:100%;object-fit:contain;';
      img.onerror = () => {
        if (!this.ownsPreviewImage(stage, stepId, img)) return;
        // Viewing a file must not rewrite its bytes, trigger a new capture or change the run result.
        shot.unreadable = true;
        this.cfgView?.setShot(stepId, false);
        this.showStoredShot(stepId);
      };
      this.displayedShots.set(img, shot);
      if (previous) previous.replaceWith(img);
      else stage.prepend(img);
      img.src = `data:image/png;base64,${shot.png}`;
    }
    if (hint) hint.textContent = '';
    this.clearHighlight();
    if (this.failureScene?.stepId === stepId) this.showFailureScene(this.failureScene);
  }

  private showBlankPreview(): void {
    const stage = this.mount.querySelector('[data-stage]') as HTMLElement | null;
    if (!stage) return;
    stage.setAttribute('data-preview-empty', 'true');
    stage.removeAttribute('data-preview-step');
    stage.removeAttribute('data-failure-capture');
    stage.querySelector('[data-scene-notice]')?.remove();
    this.updatePreviewContext();
    stage.querySelector('img.ui-shell-frame-img')?.remove();
    this.clearHighlight();
    const hint = stage.querySelector('[data-frame]') as HTMLElement | null;
    if (hint) hint.textContent = '';
  }

  private applyPreview(): void {
    if (this.previewFromHover && this.previewStepId) {
      this.showStoredShot(this.previewStepId);
      return;
    }
    if ((this.packMenuIds?.length ?? 0) >= 2 || this.selectedIds.size >= 2) {
      this.showBlankPreview();
      return;
    }
    const id = this.previewStepId ?? this.selectedStepId;
    if (!id) {
      this.showBlankPreview();
      return;
    }
    if (!this.previewTargetOf(id)) {
      this.showBlankPreview();
      return;
    }
    this.showStoredShot(id);
  }

  /**
   * 非产品路径：规格要求舞台只显示步骤截图。保留此方法仅供旧单测与显式调试调用。
   * 连接 / boot 不得自动开流。
   */
  startFrameStream(intervalMs = 1000): void {
    this.stopFrameStream();
    const tick = async () => {
      try {
        const buf = await this.captureFrame();
        const b64 = buf.toString('base64');
        const stage = this.mount.querySelector('[data-stage]') as HTMLElement | null;
        if (stage) {
          let img = stage.querySelector('img.ui-shell-frame-img') as HTMLImageElement | null;
          if (!img) {
            img = document.createElement('img');
            img.className = 'ui-shell-frame-img';
            img.style.cssText = 'width:100%;height:100%;object-fit:contain;';
            stage.prepend(img);
          }
          img.src = `data:image/png;base64,${b64}`;
        }
      } catch (err) {
        // 截图失败（如未连接/目标失效）静默跳过，下一周期重试；仅在控制台留痕便于排查。
        console.warn('[UiShell] 截图流单帧失败，重试中:', err instanceof Error ? err.message : err);
      }
    };
    // 立即先取一帧，再周期性
    tick();
    this.frameTimer = setInterval(tick, intervalMs);
  }

  stopFrameStream(): void {
    if (this.frameTimer !== undefined) {
      clearInterval(this.frameTimer);
      this.frameTimer = undefined;
    }
  }

  // ---- 导入 / 导出 ----

  private importSelection = 0;

  private async readImportFiles(files: File[]): Promise<void> {
    if (!files.length || this.recording || this.editingLocked) return;
    // A newer selection can share the same draft. Conversely, MCP can replace it without opening a picker.
    const selection = ++this.importSelection;
    const original = this.script;
    const isCurrent = () => selection === this.importSelection && original === this.script;
    const scriptFile = files.find(f => !/\.shots\.json$/i.test(f.name)) ?? files[0];
    const shotsFile = files.find(f => /\.shots\.json$/i.test(f.name));
    try {
      const json = await readScriptText(scriptFile);
      if (!isCurrent()) return;
      const sidecar = shotsFile ? await readScriptText(shotsFile) : undefined;
      if (isCurrent()) this.importScript(json, sidecar);
    } catch (err) {
      if (isCurrent()) this.setBanner(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  exportScript(): string {
    return ScriptEditor.save(this.getScript());
  }

  /**
   * 导入同一份工作台 JSON。可选 sidecar 是 `*.shots.json`（{ shots } 或扁平 map）。
   * 配图写入 getStepShots，未连接也能在舞台看到。
   */
  importScript(json: string, sidecarJson?: string): void {
    this.replaceScript(json, 'file', sidecarJson);
  }

  private replaceScript(json: string, source: 'file' | 'unknown', sidecarJson?: string): void {
    if (this.running || this.recording || this.pickMode || this.recordingStopping) throw new Error('SESSION_BUSY: 请结束当前操作后再替换脚本');
    this.script = ScriptEditor.load(json);
    this.editorDraft = this.inserting = this.actionFields = undefined;
    this.insertMenuOpen = false;
    this.cfgView?.resetDocument();
    this.playbackOrigin = undefined;
    this.activeRunId = undefined;
    this.interrupted = undefined;
    this.recoveryConflict = false;
    this.localDraft = source === 'file';
    this.renderedScriptKey = undefined;
    this.sharedRunMatchesScript = false;
    this.clearObservedRecording();
    this.shotRequests.clear();
    ++this.shotBackfillGen;
    this.stepStatus.clear();
    this.stoppedStep = undefined;
    this.runNoticeText = undefined;
    this.failureScene = undefined;
    this.selectedStepId = undefined;
    this.selectedIds.clear();
    this.previewStepId = undefined;
    this.previewFromHover = false;
    this.bannerText = '';
    this.stepShots.clear();
    this.actionPreview = undefined;
    this.invalidatedShots.clear();
    this.missingRunShots.clear();
    this.hydrateShots(parseShotsMap(this.script), source);
    if (sidecarJson) {
      try {
        this.hydrateShots(parseShotsMap(JSON.parse(sidecarJson)), 'file');
      } catch {
        /* 侧车坏了不影响步骤导入 */
      }
    }
    this.detailOpen = false;
    this.packMenuIds = undefined;
    this.render();
  }

  /**
   * 把一份 Script 推进当前 UI 会话（CFG + shots）。
   * 工作台「导入」按钮仍走文件选择 → importScript；本方法是对话/桥/将来 MCP `script.open` 的入口。
   * 跨 JSON 边界：null 当空对象，不靠函数默认参数。
   */
  loadScript(raw: unknown): void {
    const v = raw ?? {};
    const json = typeof v === 'string' ? v : JSON.stringify(v);
    this.replaceScript(json, 'unknown');
  }

  /** 图与结果必须来自同一稿。连接更新可以继续，但不能给本地改稿恢复旧图或执行状态。 */
  private syncSharedShots(snapshot: SessionSnapshot): boolean {
    const { script, run } = snapshot;
    if (!script || scriptEvidenceKey(script) !== scriptEvidenceKey(this.script)) return false;
    const shots = parseShotsMap(script);
    const terminal = run?.kind === 'script' && run.status !== 'running' ? run : undefined;
    if (terminal) this.retireMissingRunShots(script, terminal, shots);
    this.hydrateShots(shots, 'shared', terminal);
    return true;
  }

  /** Retire earlier images only for the leaves that the completed shared run reached. */
  private retireMissingRunShots(script: Script, run: SharedRun, shots: Record<string, string>): void {
    let missing = false;
    let previewChanged = false;
    for (const step of flattenSteps(script.steps)) {
      if (!isLeafStep(step) || !Object.hasOwn(run.steps, step.id) || this.failureScene?.stepId === step.id) continue;
      if (Object.hasOwn(shots, step.id)) {
        if (this.missingRunShots.delete(step.id)) this.invalidatedShots.delete(step.id);
        continue;
      }
      missing = true;
      this.missingRunShots.add(step.id);
      this.shotRequests.delete(step.id);
      this.stepShots.delete(step.id);
      this.cfgView?.setShot(step.id, false);
      this.invalidatedShots.set(step.id, isPureTimer(step) ? '定时等待无界面配图。' : '本轮未能采集该步骤的配图。');
      if (step.id === (this.previewStepId ?? this.selectedStepId)) previewChanged = true;
    }
    // Stop an earlier import's backfill loop as well as any already-issued capture for this object.
    if (missing) ++this.shotBackfillGen;
    if (previewChanged) this.applyPreview();
  }

  private hydrateShots(map: Record<string, string>, origin: 'file' | 'unknown' | 'shared', terminal?: SharedRun): void {
    const previewId = this.previewStepId ?? this.selectedStepId;
    let previewChanged = false;
    for (const [id, v] of Object.entries(map ?? {})) {
      const step = this.previewSteps.get(id);
      if (origin === 'shared' && (!step || id === this.failureScene?.stepId)) continue;
      const png = shotToBase64(v);
      if (!png) continue;
      this.shotRequests.delete(id);
      // 会话只会替换实际走过的叶步骤图。即使像素与旧图相同，终态回执也会更新来源。
      const captured = terminal?.result && terminal.steps[id] === 'pass' && step && isLeafStep(step);
      const source = captured ? 'run' : origin === 'shared' ? 'unknown' : origin;
      const cached = this.stepShots.get(id);
      if (cached?.png === png && (source === 'unknown' || cached.source === source)) continue;
      this.storedStepShot(id, png, source);
      if (origin === 'shared' && id === previewId) previewChanged = true;
    }
    if (previewChanged) this.applyPreview();
  }

  private indexPreviewSteps(): void {
    this.previewSteps.clear();
    for (const step of flattenSteps(this.script.steps)) this.previewSteps.set(step.id, step);
    // Removing a step or branch also retires its pending capture. A late response must
    // not put the deleted picture back in the draft or the next export.
    for (const cache of [this.stepShots, this.shotRequests, this.invalidatedShots, this.missingRunShots]) {
      for (const id of cache.keys()) if (!this.previewSteps.has(id)) cache.delete(id);
    }
  }

  private shotsPayload(): Record<string, string> {
    const out: Record<string, string> = Object.create(null);
    for (const [id, s] of this.stepShots) {
      const url = shotToDataUrl(s.png);
      if (url) out[id] = url;
    }
    return out;
  }

  /** 录制/点选/点步/框选 → 流图主栏；闲置与悬停 → 截图主栏。 */
  private layoutMode(): 'flow' | 'shot' {
    if (this.recording || this.pickMode) return 'flow';
    if (this.cfgPrimary) return 'flow';
    return 'shot';
  }

  /** Refresh only the target controls so background connection updates leave the editor mounted. */
  private syncConnectionHeader(): void {
    const brand = this.mount.querySelector<HTMLElement>('[data-header-brand]');
    if (!brand) return;
    let targets: ReturnType<UiKernel['listTargets']> = [];
    try { if (this.connected) targets = this.listTargets() ?? []; } catch { /* unavailable until connected */ }
    const confirmed = targets.find(t => t.id === this.currentTargetId);
    // The header may use a default label. A new assertion must never inherit a
    // retired interface, nor pin that default as if the user had selected it.
    if (!this.connected || (targets.length && !confirmed)) this.currentTargetId = undefined;
    const selected = confirmed ?? targets[0];
    const title = selected?.title?.trim() || '';
    const conn = brand.querySelector<HTMLElement>('[data-conn-status]')!;
    conn.textContent = this.connected ? '已连接' : '未连接';
    conn.dataset.connected = String(this.connected);
    conn.title = title;
    const label = brand.querySelector<HTMLElement>('[data-target-label]');
    const identity = brand.querySelector<HTMLElement>('[data-target-identity]');
    if (targets.length > 1) {
      identity?.remove();
      let sel = label?.querySelector('select');
      if (!sel) {
        const lab = document.createElement('label');
        lab.className = 'ui-shell-target-label';
        lab.dataset.targetLabel = 'true';
        const text = document.createElement('span');
        text.textContent = '当前窗口';
        lab.appendChild(text);
        sel = document.createElement('select');
        sel.className = 'ui-shell-target-select';
        sel.dataset.action = 'select-target';
        sel.dataset.targetSelect = 'true';
        sel.addEventListener('change', e => void this.selectTarget((e.currentTarget as HTMLSelectElement).value));
        lab.appendChild(sel);
        brand.appendChild(lab);
      }
      const optionText = (t: typeof targets[number]) => `${t.title ?? t.id} (${t.type})`;
      if (sel.options.length !== targets.length || targets.some((t, i) =>
        sel.options[i].value !== t.id || sel.options[i].text !== optionText(t))) {
        sel.replaceChildren(...targets.map(t => {
          const opt = document.createElement('option');
          opt.value = t.id; opt.textContent = optionText(t);
          return opt;
        }));
      }
      if (sel.value !== selected.id) sel.value = selected.id;
      sel.title = title;
    } else {
      label?.remove();
      if (this.recording && title) {
        const current = identity ?? document.createElement('span');
        current.className = 'ui-shell-target-identity';
        current.dataset.targetIdentity = 'true';
        current.textContent = `当前窗口 · ${title}`;
        current.title = `${title}（录制中锁定）`;
        if (!identity) brand.appendChild(current);
      } else identity?.remove();
    }
  }

  private syncRunNotice(): void {
    // 运行失败 / 未连接提醒（spec §2.3.4：失败要有 notice，不能静默禁用按钮）
    let diagnostic: string | undefined;
    const noticeText = (() => {
      if (this.stoppedStep) {
        const { id, failed } = this.stoppedStep;
        const steps = flattenSteps(this.script.steps);
        const index = steps.findIndex(step => step.id === id);
        const step = steps[index];
        const subject = step ? `第 ${index + 1} 步「${describeStepBrief(step)}」` : `步骤 ${id}`;
        const context = failed ? `运行中断：${subject}失败。` : `运行在${subject}中断。`;
        if (failed && typeof step?.target === 'string' && this.runNoticeText?.includes('CDP_TARGET_NOT_FOUND:') && this.runNoticeText.includes(step.target)) {
          diagnostic = this.runNoticeText.replace(/^运行中断：/, '');
          return `${context} 找不到这一步所需的界面，请检查该界面是否仍然打开。`;
        }
        return this.runNoticeText ? `${context} ${this.runNoticeText.replace(/^运行中断：/, '')}` : `${context} 请核实软件当前状态后再决定是否重跑。`;
      }
      return this.runNoticeText;
    })();
    const old = this.mount.querySelector<HTMLElement>('[data-run-notice="true"]');
    if (noticeText) {
      const notice = old ?? document.createElement('div');
      // Avoid folding a diagnostic the user has opened when an unchanged status is rendered again.
      if (old?.firstChild?.textContent === noticeText && old.querySelector('code')?.textContent === diagnostic) return;
      notice.className = 'ui-shell-run-notice';
      notice.setAttribute('data-run-notice', 'true');
      notice.textContent = noticeText;
      if (diagnostic) notice.appendChild(technicalDetails('技术详情', diagnostic));
      if (!old) this.mount.querySelector('[data-header]')?.after(notice);
    } else old?.remove();
  }

  private canEditStep(stepId?: string): boolean {
    if (this.pickMode) return false;
    if (!this.isRecording()) return true;
    const step = stepId && this.draftStep(stepId);
    return !!step && isCheckStep(step);
  }

  private openInspector(stepId: string): void {
    if (!this.canEditStep(stepId)) return;
    const step = this.findStep(stepId);
    if (!step) return;
    this.inserting = this.actionFields = undefined;
    this.insertMenuOpen = false;
    this.loopCountDraft = undefined;
    this.editorDraft = step;
    this.selectedStepId = stepId;
    if (this.selectedIds.size <= 1) this.selectedIds = new Set([stepId]);
    this.detailOpen = true;
    this.cfgPrimary = true;
    this.saveNotice = false;
    this.render();
  }

  private resetInspector(): void {
    this.inserting = this.actionFields = undefined;
    this.detailOpen = false;
    this.editorDraft = undefined;
    this.loopCountDraft = undefined;
    this.clearSaveNotice();
  }

  private closeInspector(): void {
    if (this.pickMode) return this.exitPickMode();
    if (!this.detailOpen && !this.saveNotice) return;
    this.resetInspector();
    const pane = this.mount.querySelector('[data-detail]') as HTMLElement | null;
    this.mount.setAttribute('data-layout', this.layoutMode());
    if (pane && pane.getAttribute('data-detail-open') === 'true') {
      pane.classList.remove('is-open');
      pane.classList.add('is-leaving');
      pane.setAttribute('data-detail-open', 'false');
      this.afterMotion(() => this.render());
      return;
    }
    this.render();
  }

  /** 点 CFG 空白：回到截图主栏，关浮动钮和详情，保留最后点中步的高亮。 */
  private clearCfgBlank(): void {
    this.resetInspector();
    const menu = this.mount.querySelector('[data-pack-menu]') as HTMLElement | null;
    const pane = this.mount.querySelector('[data-detail]') as HTMLElement | null;
    this.packMenuIds = undefined;
    this.cfgPrimary = false;
    if (this.selectedStepId) this.selectedIds = new Set([this.selectedStepId]);
    else this.selectedIds.clear();
    this.mount.setAttribute('data-layout', this.layoutMode());
    let waiting = false;
    if (menu && !menu.hasAttribute('data-leaving')) {
      menu.classList.add('is-leaving');
      menu.setAttribute('data-leaving', 'true');
      waiting = true;
    }
    if (pane && pane.getAttribute('data-detail-open') === 'true') {
      pane.classList.remove('is-open');
      pane.classList.add('is-leaving');
      pane.setAttribute('data-detail-open', 'false');
      waiting = true;
    }
    if (waiting) {
      this.afterMotion(() => this.render());
      return;
    }
    this.render();
  }

  private afterMotion(fn: () => void): void {
    if (this.motionTimer !== undefined) {
      clearTimeout(this.motionTimer);
      this.motionTimer = undefined;
    }
    this.motionTimer = setTimeout(() => {
      this.motionTimer = undefined;
      fn();
    }, UI_MOTION_MS);
  }

  private onEscape(): void {
    if (this.pickMode) { this.exitPickMode(); return; }
    if (this.insertMenuOpen) { this.dismissInsertMenu(); return; }
    if (this.packMenuIds || this.selectedIds.size > 1) {
      this.clearCfgBlank();
      return;
    }
    if (this.detailOpen) this.closeInspector();
  }

  private selectForView(stepId: string): void {
    if (!this.findStep(stepId)) return;
    this.selectedStepId = stepId;
    this.selectedIds = new Set([stepId]);
    this.resetInspector();
    this.packMenuIds = undefined;
    this.cfgPrimary = true;
    this.previewFromHover = false;
    this.previewStepId = this.previewTargetOf(stepId);
    this.render();
  }

  /** 普通组没有步骤图。若判断本身失败，选中组时应恢复该次判断的现场。 */
  private previewTargetOf(stepId: string): string | undefined {
    const step = this.findStep(stepId);
    if (!step) return undefined;
    if (this.isNonAtomic(step) && this.failureScene?.stepId !== stepId) return undefined;
    return stepId;
  }

  private isNonAtomic(step: Step): boolean {
    if (step.children?.length) return true;
    return !!step.control && !isAtomicGroup(step);
  }

  private packActionIds(): string[] {
    if (this.packMenuIds && this.packMenuIds.length >= 2) return this.packMenuIds;
    if (this.selectedIds.size >= 2) return [...this.selectedIds];
    return [];
  }

  /** 框选（≥2）或 shot 布局下点单步：都要在包围盒旁出打包簇。 */
  private packOverlayIds(): string[] {
    const multi = this.packActionIds();
    if (multi.length > 0) return multi;
    if (this.selectedStepId) return [this.selectedStepId];
    return [];
  }

  /** 点选/框选后在选区边缘出浮动钮；闲置截图主栏时不出。 */
  private shouldShowPackOverlay(): boolean {
    if (this.inserting || !this.cfgPrimary) return false;
    return this.packOverlayIds().length > 0;
  }

  private packButtonSet(): 'atomic' | 'marquee' | 'group' {
    if ((this.packMenuIds?.length ?? 0) >= 2 || this.selectedIds.size >= 2) return 'marquee';
    const s = this.selectedStepId ? this.findStep(this.selectedStepId) : undefined;
    if (s && this.isNonAtomic(s)) return 'group';
    return 'atomic';
  }

  /** 浮动打包簇贴在选区包围盒右侧；右侧不够则放到选区上方。 */
  private placePackMenu(menu: HTMLElement, canvas: HTMLElement): void {
    const ids = this.packOverlayIds();
    this.placeOverlayNearIds(menu, canvas, ids, 'toolbar');
  }

  private placeDetailOverlay(pane: HTMLElement, canvas: HTMLElement): void {
    const id = this.selectedStepId;
    this.placeOverlayNearIds(pane, canvas, id ? [id] : [], 'detail');
  }

  /** pan/zoom/resize 后按当前节点盒重放浮动层，不整页 render。 */
  private repositionFloatingChrome(): void {
    const canvas = this.mount.querySelector('.ui-shell-cfg-canvas') as HTMLElement | null;
    if (!canvas) return;
    const menu = canvas.querySelector('[data-pack-menu]') as HTMLElement | null;
    if (menu) {
      menu.hidden = !this.packOverlayIds().every(id => this.cfgView?.isVisible(id));
      if (!menu.hidden) this.placePackMenu(menu, canvas);
    }
    const pane = canvas.querySelector('[data-detail]') as HTMLElement | null;
    if (pane && this.detailOpen && this.inserting) {
      this.placeDetailOverlay(pane, canvas);
    } else if (pane && this.detailOpen && this.selectedStepId) {
      // Keep the controls mounted with their uncommitted values, but never let
      // a floating action on one page silently edit a step on another.
      pane.hidden = !this.cfgView?.isVisible(this.selectedStepId);
      pane.dataset.detailOpen = String(!pane.hidden);
      if (!pane.hidden) this.placeDetailOverlay(pane, canvas);
    }
  }

  private watchFloatingChrome(canvas: HTMLElement): void {
    this.chromeObserver?.disconnect();
    if (typeof ResizeObserver === 'undefined' || canvas.clientWidth < 1) return;
    this.chromeObserver = new ResizeObserver(() => this.repositionFloatingChrome());
    this.chromeObserver.observe(canvas);
  }

  /** 节点盒相对画布；GCR 为空时走 offset，避免退回 CFG 原点。 */
  private nodeBoxInCanvas(node: HTMLElement, canvas: HTMLElement, canvasRect: DOMRect): FloatBox {
    const r = node.getBoundingClientRect();
    if (r.width >= 1 && r.height >= 1) {
      return { left: r.left - canvasRect.left, top: r.top - canvasRect.top, right: r.right - canvasRect.left, bottom: r.bottom - canvasRect.top };
    }
    let x = 0;
    let y = 0;
    let cur: HTMLElement | null = node;
    while (cur && cur !== canvas) {
      x += cur.offsetLeft;
      y += cur.offsetTop;
      const next = cur.offsetParent as HTMLElement | null;
      if (!next || next === cur) break;
      cur = next;
    }
    const w = node.offsetWidth || 120;
    const h = node.offsetHeight || 36;
    return { left: x, top: y, right: x + w, bottom: y + h };
  }

  private placeOverlayNearIds(el: HTMLElement, canvas: HTMLElement, ids: string[], kind: 'toolbar' | 'detail'): void {
    const cr = canvas.getBoundingClientRect();
    let minL = Infinity;
    let minT = Infinity;
    let maxR = -Infinity;
    let maxB = -Infinity;
    let hit = false;
    for (const node of canvas.querySelectorAll('[data-cfg-node]')) {
      const id = node.getAttribute('data-cfg-node');
      if (!id || !ids.includes(id)) continue;
      const anchor = kind === 'detail' ? node.querySelector(':scope > .ui-shell-cfg-group-head') ?? node : node;
      const box = this.nodeBoxInCanvas(anchor as HTMLElement, canvas, cr);
      minL = Math.min(minL, box.left);
      minT = Math.min(minT, box.top);
      maxR = Math.max(maxR, box.right);
      maxB = Math.max(maxB, box.bottom);
      hit = true;
    }
    el.style.position = 'absolute';
    el.style.zIndex = kind === 'detail' ? '18' : '16';
    el.style.removeProperty('right');
    el.style.removeProperty('bottom');
    const canvasW = Math.max(cr.width, canvas.clientWidth, 1);
    const canvasH = Math.max(cr.height, canvas.clientHeight, 1);
    if (!hit) {
      // 没有命中节点才贴内边距；有选区时禁止假装停在 CFG 原点。
      el.style.left = '8px';
      el.style.top = '8px';
      el.setAttribute('data-float-origin', 'fallback');
      return;
    }
    let nodeBox: FloatBox = { left: minL, top: minT, right: maxR, bottom: maxB };
    const ow = Math.max(el.offsetWidth || 0, kind === 'detail' ? 280 : 168);
    let oh = Math.max(el.offsetHeight || 0, kind === 'detail' ? 180 : 32);
    let pos = floatingChromePosition(nodeBox, { width: canvasW, height: canvasH }, { width: ow, height: oh }, kind);
    const menu = kind === 'detail' ? canvas.querySelector<HTMLElement>('[data-pack-menu]:not([hidden])') : null;
    const menuBox = () => menu ? {
      left: parseFloat(menu.style.left) || 0, top: parseFloat(menu.style.top) || 0,
      right: (parseFloat(menu.style.left) || 0) + (menu.offsetWidth || 168),
      bottom: (parseFloat(menu.style.top) || 0) + (menu.offsetHeight || 32),
    } : undefined;
    const proposed = { left: pos.left, top: pos.top, right: pos.left + ow, bottom: pos.top + oh };
    const toolbarBox = menuBox();
    const hitsNode = boxesIntersect(nodeBox, proposed);
    const hitsToolbar = toolbarBox && boxesIntersect(toolbarBox, proposed);
    if (kind === 'detail' && cr.height > 0 && !hitsNode && hitsToolbar && canvasH - toolbarBox.bottom - 16 >= Math.min(180, oh)) {
      pos.top = toolbarBox.bottom + 8;
      el.style.maxHeight = `${Math.min(520, canvasH - pos.top - 8)}px`;
    } else if (kind === 'detail' && cr.height > 0 && (hitsNode || hitsToolbar)) {
      this.cfgView?.panNodeToTop(ids[0]);
      const node = [...canvas.querySelectorAll('[data-cfg-node]')].find(candidate => candidate.getAttribute('data-cfg-node') === ids[0]);
      const anchor = node?.querySelector(':scope > .ui-shell-cfg-group-head') ?? node;
      if (anchor) nodeBox = this.nodeBoxInCanvas(anchor as HTMLElement, canvas, cr);
      if (menu) this.placePackMenu(menu, canvas);
      const toolbarBottom = menuBox()?.bottom ?? 0;
      const top = Math.max(nodeBox.bottom, toolbarBottom) + 8;
      el.style.maxHeight = `${Math.max(64, canvasH - top - 8)}px`;
      oh = el.offsetHeight || oh;
      pos = { left: Math.min(Math.max(8, nodeBox.left), Math.max(8, canvasW - ow - 8)), top };
    }
    el.style.left = `${pos.left}px`;
    el.style.top = `${pos.top}px`;
    el.setAttribute('data-float-origin', 'bbox');
  }

  /**
   * 页面壳：跟指针的雾块。点阵只在 CFG 画布，不要铺到顶栏或整页。
   */
  private renderFluidField(): HTMLElement {
    const field = document.createElement('div');
    field.className = 'ui-shell-app-field';
    field.setAttribute('data-app-field', 'true');
    field.setAttribute('aria-hidden', 'true');
    field.setAttribute('data-pointer', 'none');
    field.style.pointerEvents = 'none';
    const fluid = document.createElement('div');
    fluid.className = 'ui-shell-fluid';
    fluid.setAttribute('data-fluid', 'true');
    const follow = document.createElement('div');
    follow.className = 'ui-shell-fluid-follow';
    for (let i = 1; i <= 3; i++) {
      const blob = document.createElement('span');
      blob.className = `ui-shell-fluid-blob ui-shell-fluid-blob--${i}`;
      blob.setAttribute('data-fluid-blob', String(i));
      follow.appendChild(blob);
    }
    fluid.appendChild(follow);
    const spot = document.createElement('span');
    spot.className = 'ui-shell-fluid-spot';
    spot.setAttribute('data-fluid-spot', 'true');
    fluid.appendChild(spot);
    field.appendChild(fluid);
    return field;
  }

  private flowSubtitle(): string {
    return this.pendingRecording ? '准备录制' : this.recording ? '正在捕获操作'
      : this.script.note || '拖拽调序 · 框选打包 · 单选编辑';
  }

  private recordingNotice(): string {
    return this.pendingRecording ? '正在准备录制，请等待就绪后再操作目标软件。'
      : '录制中，请在目标软件中操作，步骤会自动加入脚本。点击「停止录制」结束。';
  }

  private syncRecordingBadge(dot: HTMLElement): void {
    dot.classList.toggle('on', this.isRecording());
    const old = dot.parentElement?.querySelector('.ui-shell-recording-label');
    if (!this.isRecording()) { old?.remove(); return; }
    if (old) return;
    const label = dot.ownerDocument.createElement('span');
    label.className = 'badge ui-shell-recording-label';
    label.textContent = '录制中';
    dot.after(label);
  }

  private syncRecordButton(rec: HTMLButtonElement): void {
    rec.textContent = this.pendingRecording ? '准备中…' : this.recording ? '停止录制' : '开始录制';
    rec.prepend(workbenchIcon('toggle-record'));
    rec.dataset.recording = this.pendingRecording ? 'pending' : String(this.isRecording());
    rec.classList.toggle('danger', this.isRecording());
  }

  /** 编辑会替换脚本对象。翻页、选中或打开菜单时复用同一份索引和运行结果。 */
  private syncDraftIndex(): void {
    if (this.indexedScript === this.script && this.renderedScriptKey !== undefined) return;
    const currentScriptKey = scriptEvidenceKey(this.script);
    if (this.renderedScriptKey !== undefined && this.renderedScriptKey !== currentScriptKey) {
      this.retireRunSources();
      this.localDraft = true;
      this.sharedRunMatchesScript = false;
      this.stepStatus.clear();
      this.stoppedStep = undefined;
      this.runNoticeText = undefined;
      this.failureScene = undefined;
      this.completedLocalRun = undefined;
      this.actionPreview = undefined;
    }
    this.renderedScriptKey = currentScriptKey;
    this.indexPreviewSteps();
    this.indexedScript = this.script;
  }

  render(revealStepId?: string): void {
    if (!this.detailOpen) this.inserting = this.actionFields = undefined;
    if (this.motionTimer !== undefined) {
      clearTimeout(this.motionTimer);
      this.motionTimer = undefined;
    }
    const root = this.mount;
    // Replacing a focused button otherwise sends subsequent Escape keys to document.body.
    if ((this.detailOpen || this.insertMenuOpen || this.packMenuIds) && root.contains(root.ownerDocument.activeElement)) {
      root.focus({ preventScroll: true });
    }
    root.innerHTML = '';
    this.syncDraftIndex();

    // 持久横幅（演示模式/录制警告）：render 每次重建 DOM，故 banner 必须从实例字段重新渲染，
    // 否则 insertStep 等后续 render 会把它冲掉（此前 banner 在 render 外 prepend 即被此问题吞掉）。
    root.classList.add('ui-shell-app');
    root.setAttribute('data-layout', this.layoutMode());
    root.setAttribute('data-workbench-inset', '12-14-14');
    root.style.padding = '12px 14px 14px';
    root.style.gap = '10px';
    root.style.overflow = 'hidden';
    root.style.maxWidth = '100%';
    root.appendChild(this.renderFluidField());
    this.syncBanner();

    // 录制中提示（spec §2.2）：按钮文案之外再给一条横幅，避免「点了开始录制却像没反应」。
    if (this.recording) {
      const bar = document.createElement('div');
      bar.className = 'ui-shell-banner banner--recording';
      bar.setAttribute('data-recording-banner', 'true');
      bar.textContent = this.recordingNotice();
      root.appendChild(bar);
    }

    // 点选态提示（spec §2.3）：进入点选后顶部提示用户切到靶机点击，并提供取消。
    if (this.pickMode) {
      const bar = document.createElement('div');
      bar.className = 'ui-shell-banner banner--pick';
      bar.setAttribute('data-pick-mode', 'true');
      bar.textContent = this.pickTarget?.ready
        ? '请到真实软件里点选目标元素。这次点击只写回当前表单，不会当成普通录制步骤。'
        : '正在准备点选，暂勿操作目标软件。';
      const cancel = document.createElement('button');
      cancel.className = 'ui-shell-pick-cancel';
      cancel.textContent = '取消点选';
      cancel.setAttribute('data-action', 'cancel-pick');
      bar.appendChild(cancel);
      root.appendChild(bar);
    }

    const header = document.createElement('div');
    header.className = 'ui-shell-header';
    header.setAttribute('data-header', 'true');

    const brand = document.createElement('div');
    brand.className = 'ui-shell-header-brand';
    brand.setAttribute('data-header-brand', 'true');

    const wordmark = document.createElement('div');
    wordmark.className = 'ui-shell-wordmark';
    wordmark.setAttribute('data-wordmark', 'true');
    wordmark.appendChild(workbenchIcon('flow', 'ui-shell-brand-mark'));
    const titleText = document.createElement('span');
    titleText.className = 'ui-shell-wordmark-label';
    titleText.setAttribute('data-product-title', 'true');
    titleText.textContent = WORDMARK_TEXT;
    wordmark.appendChild(titleText);
    brand.appendChild(wordmark);

    const conn = document.createElement('span');
    conn.className = 'ui-shell-conn';
    conn.setAttribute('data-conn-status', 'true');
    conn.setAttribute('data-connected', String(this.connected));
    conn.textContent = this.connected ? '已连接' : '未连接';
    brand.appendChild(conn);

    if (typeof document !== 'undefined') document.title = WORDMARK_TEXT;

    const dot = document.createElement('span');
    dot.className = 'rec-dot';
    brand.appendChild(dot);
    this.syncRecordingBadge(dot);

    header.appendChild(brand);

    // 操作栏进顶栏第二行，不再钉在窗口底。data-action 名不变。
    const actions = document.createElement('div');
    actions.className = 'ui-shell-actions';
    actions.setAttribute('data-actions', 'true');
    const addBtn = (label: string, action: string, cls = '', disabled = false) => {
      const b = document.createElement('button');
      b.className = cls;
      b.textContent = label;
      if (action !== 'insert') b.prepend(workbenchIcon(action));
      b.setAttribute('data-action', action);
      b.disabled = disabled;
      actions.appendChild(b);
      return b;
    };
    {
      const rec = document.createElement('button');
      rec.setAttribute('data-action', 'toggle-record');
      this.syncRecordButton(rec);
      actions.appendChild(rec);
    }
    const insertBtn = addBtn('插入步骤 ▾', 'insert');
    insertBtn.setAttribute('aria-expanded', String(this.insertMenuOpen));
    if (this.kernel.reconnect) addBtn('重新连接', 'reconnect');
    const insertWrap = document.createElement('div');
    insertWrap.className = 'ui-shell-insert-wrap';
    insertWrap.setAttribute('data-insert-wrap', 'true');
    insertBtn.replaceWith(insertWrap);
    insertWrap.appendChild(insertBtn);
    addBtn('运行全部', 'run-all', 'primary');
    addBtn('导入', 'import');
    addBtn('导出', 'export');
    addBtn('清空', 'clear', 'danger');
    const file = document.createElement('input');
    file.type = 'file';
    file.accept = 'application/json';
    file.multiple = true;
    file.setAttribute('data-import-file', 'true');
    file.style.display = 'none';
    file.addEventListener('change', () => {
      const files = Array.from(file.files ?? []);
      // Keep the File references, but let the browser report a fresh selection after an in-place fix.
      file.value = '';
      void this.readImportFiles(files);
    });
    actions.appendChild(file);
    header.appendChild(actions);
    root.appendChild(header);

    this.syncRunNotice();

    // 主体：步骤流图 | 预览舞台。详情是叠加层，不占常驻右栏。
    const body = document.createElement('div');
    body.className = 'ui-shell-body';
    root.appendChild(body);

    const cfg = document.createElement('div');
    cfg.className = 'ui-shell-cfg';
    cfg.setAttribute('data-cfg', 'true');
    cfg.style.position = 'relative';
    cfg.style.overflow = 'hidden';
    const cfgTitle = document.createElement('div');
    cfgTitle.className = 'ui-shell-pane-title';
    cfgTitle.innerHTML = '<span class="ui-shell-pane-heading">步骤流图</span><span class="ui-shell-pane-subtitle"></span>';
    cfgTitle.querySelector('.ui-shell-pane-subtitle')!.textContent = this.flowSubtitle();
    cfg.appendChild(cfgTitle);
    this.observed.mount(cfg);
    const cfgTree = document.createElement('div');
    cfgTree.className = 'ui-shell-cfg-canvas';
    cfgTree.style.overflow = 'hidden';
    cfg.appendChild(cfgTree);
    if (!this.cfgView) {
      this.cfgView = new CfgView({
        mount: cfgTree,
        onRebuild: () => {
          this.cfgView?.setSelected(this.selectedStepId, this.selectedIds);
          this.syncAllCfgStatuses();
          this.syncAllCfgShots();
        },
        onSelect: (stepId, mods) => {
          if (this.pickMode) return;
          if (mods?.additive) {
            if (this.packOverlayIds().some(id => !this.cfgView?.isVisible(id))) this.selectedIds.clear();
            this.packMenuIds = undefined;
            if (this.selectedIds.has(stepId)) this.selectedIds.delete(stepId);
            else this.selectedIds.add(stepId);
            this.selectedStepId = stepId;
            this.resetInspector();
            this.cfgPrimary = true;
            this.previewFromHover = false;
            this.previewStepId = this.selectedIds.size >= 2 ? undefined : this.previewTargetOf(stepId);
            this.render();
            return;
          }
          this.selectForView(stepId);
        },
        canReorder: () => !this.editingLocked && !this.recording,
        onReorder: (dragId, dropId, placement) =>
          this.reorderSteps(script => ScriptEditor.relocate(script, dragId, dropId, placement)),
        onMarquee: (ids) => {
          if (this.pickMode) return;
          this.selectedIds = new Set(ids);
          this.selectedStepId = ids[0];
          this.packMenuIds = ids;
          this.resetInspector();
          this.cfgPrimary = true;
          this.previewFromHover = false;
          this.previewStepId = undefined;
          this.render();
        },
        onBlank: () => { if (!this.pickMode) this.clearCfgBlank(); },
        onHover: (stepId) => {
          this.previewFromHover = true;
          this.previewStepId = stepId;
          this.showStoredShot(stepId);
        },
        onViewChange: () => this.repositionFloatingChrome(),
      });
    } else {
      this.cfgView.rebindMount(cfgTree);
    }
    this.cfgMount = cfgTree;
    this.cfgView.update(this.script);
    if (revealStepId) this.cfgView.reveal(revealStepId);
    if (this.shouldShowPackOverlay()) {
      const menu = document.createElement('div');
      menu.className = 'ui-shell-pack-menu';
      menu.setAttribute('data-pack-menu', 'true');
      menu.setAttribute('data-pack-float', 'true');
      menu.setAttribute('data-pack-compact', 'true');
      menu.setAttribute('data-pack-anchor', 'bbox');
      menu.setAttribute('data-ui-motion', '180');
      const packSet = this.packButtonSet();
      menu.setAttribute('data-pack-set', packSet);
      const mk = (kind: 'sequence' | 'if' | 'while', action: string, label: string, title: string) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.title = title;
        b.setAttribute('data-action', action);
        b.setAttribute('data-pack-choice', kind);
        menu.appendChild(b);
      };
      const mkEdit = () => {
        if (!this.selectedStepId) return;
        const edit = document.createElement('button');
        edit.textContent = '编辑';
        edit.setAttribute('data-action', 'edit');
        edit.setAttribute('data-step-id', this.selectedStepId);
        menu.appendChild(edit);
      };
      if (packSet === 'marquee') {
        mk('sequence', 'wrap-sequence', '打包', '框选打包为顺序组');
        mk('if', 'wrap-if', '分支', '设为分支组');
        mk('while', 'wrap-while', '循环', '设为循环组');
      } else if (packSet === 'group') {
        mkEdit();
        mk('if', 'wrap-if', '分支', '设为分支组');
        mk('while', 'wrap-while', '循环', '设为循环组');
        const unpack = document.createElement('button');
        unpack.textContent = '拆包';
        unpack.setAttribute('data-action', 'unpack');
        unpack.setAttribute('data-step-id', this.selectedStepId ?? '');
        menu.appendChild(unpack);
      } else {
        mkEdit();
        mk('if', 'wrap-if', '分支', '设为分支组');
        mk('while', 'wrap-while', '循环', '设为循环组');
      }
      cfgTree.appendChild(menu);
    }
    body.appendChild(cfg);

    const stageWrap = document.createElement('div');
    stageWrap.className = 'ui-shell-stage-wrap';
    const stageTitle = document.createElement('div');
    stageTitle.className = 'ui-shell-pane-title';
    stageTitle.innerHTML = '<span class="ui-shell-pane-heading">步骤截图</span><span class="ui-shell-pane-subtitle">随步骤保存的画面</span>';
    stageWrap.appendChild(stageTitle);
    const previewContext = document.createElement('div');
    previewContext.className = 'ui-shell-preview-context';
    previewContext.setAttribute('data-preview-context', 'true');
    previewContext.textContent = this.recording ? '最近录制步骤 · 截图' : '选择步骤查看截图';
    stageWrap.appendChild(previewContext);
    const stage = document.createElement('div');
    stage.className = 'ui-shell-stage';
    stage.setAttribute('data-stage', 'true');
    const frameHint = document.createElement('div');
    frameHint.className = 'ui-shell-frame';
    frameHint.setAttribute('data-frame', 'true');
    frameHint.textContent = this.connected
      ? '该步截图（不是实时软件画面）'
      : (this.stepShots.size > 0
        ? '该步截图来自导入文件，无需连接靶机'
        : '[ 连接后：选中或录制一步才会出现该步截图 ]');
    stage.appendChild(frameHint);
    stageWrap.appendChild(stage);
    body.appendChild(stageWrap);

    const detail = document.createElement('div');
    detail.className = 'ui-shell-detail' + (this.detailOpen ? ' is-open' : '');
    detail.setAttribute('data-detail', 'true');
    detail.setAttribute('data-detail-open', this.detailOpen ? 'true' : 'false');
    detail.setAttribute('data-detail-anchor', 'node');
    detail.setAttribute('data-ui-motion', '180');
    detail.style.overflow = 'hidden';
    detail.style.maxHeight = 'min(72vh, 520px)';
    const detailTitle = document.createElement('div');
    detailTitle.className = 'ui-shell-pane-title';
    detailTitle.textContent = '详情 / 编辑';
    detail.appendChild(detailTitle);
    cfgTree.appendChild(detail);
    if (this.detailOpen) {
      const sel = this.inserting?.step ?? (this.selectedStepId ? this.findStep(this.selectedStepId) : undefined);
      if (sel) this.renderEditArea(sel);
    }
    // 先挂进文档再量包围盒：脱离文档时 GCR 全是 0，浮动钮会假停在 CFG 原点。
    this.repositionFloatingChrome();
    this.watchFloatingChrome(cfgTree);
    this.applyPreview();

    this.stepsEl = undefined;

    if (this.enableVersionPanel) {
      const ver = document.createElement('div');
      ver.className = 'ui-shell-version';
      ver.setAttribute('data-version', 'true');
      if (!this.versionPanel) {
        this.versionPanel = new VersionPanel({
          mount: ver,
          store: this.versionStore,
          onSwitch: (name) => this.applyVersionStore(vSwitchTo(this.versionStore, name)),
          onCherryPick: (hash) => this.applyVersionStore(vCherryPick(this.versionStore, hash)),
          canCherryPick: () => this.versionStore.currentBranch !== 'main' || getBranches(this.versionStore).length > 1,
        });
      } else {
        this.versionPanel.rebindMount(ver);
        this.versionPanel.update(this.versionStore);
      }
      body.appendChild(ver);
    }

    if (this.insertMenuOpen) {
      const selected = this.selectedStepId && this.draftStep(this.selectedStepId)?.id;
      const branch = selected && flattenSteps(this.script.steps)
        .some(s => s.control?.kind === 'if' && s.children?.some(c => c.id === selected));
      const placement = selected ? (branch ? '所选分支末尾' : '所选步骤之后') : undefined;
      insertWrap.appendChild(insertMenu(placement, this.insertAtEnd, end => { this.insertAtEnd = end; }));
    }
    this.syncActivityControls();
  }

  /** 应用版本库新状态：写回 store 并刷新面板（不可变：新 store 替换旧引用）。 */
  private applyVersionStore(next: VersionStore): void {
    this.versionStore = next;
    this.versionPanel?.update(next);
  }

  /** 暴露版本库入口操作给外部（如录制落盘时提交、UI 按钮创建分支/标签）。 */
  versionCommit(message: string): void {
    this.applyVersionStore(vCommit(this.versionStore, message, this.script));
  }
  versionBranch(name: string): void {
    this.applyVersionStore(vBranch(this.versionStore, name));
  }
  versionTag(name: string): void {
    this.applyVersionStore(vTag(this.versionStore, name));
  }

  /** 构造单条步骤 DOM 项（render 与增量 append 复用）。 */
  private buildStepItem(step: Step, idx: number): HTMLElement {
    const item = document.createElement('div');
    const status = this.getStepStatus(step.id);
    item.className = `ui-shell-step-item is-${status}`;
    item.setAttribute('data-step-item', String(idx));
    item.setAttribute('data-step-id', step.id);
    item.setAttribute('data-step-status', status);
    // 选中态经统一入口设置（属性 + class 同步），避免 render 重建后丢样式。
    this.markStepItemSelected(item, step.id === this.selectedStepId);
    const desc = document.createElement('span');
    desc.className = 'ui-shell-step-desc';
    desc.textContent = `${idx + 1}. ${describeStepBrief(step)}`;
    item.appendChild(desc);

    const ops = document.createElement('span');
    ops.className = 'ui-shell-step-ops';
    const mkOp = (label: string, action: string, handler: () => void) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.setAttribute('data-action', action);
      b.setAttribute('data-step-id', step.id);
      b.addEventListener('click', handler);
      ops.appendChild(b);
    };
    // 每条步骤自带操作按钮，shell 自包含处理（不依赖外部委托），便于单元验证
    mkOp('↑', 'up', () => this.moveStep(step.id, Math.max(0, idx - 1)));
    mkOp('↓', 'down', () => this.moveStep(step.id, idx + 1));
    mkOp('✎', 'edit', () => this.editStep(step.id));
    mkOp('✕', 'remove', () => this.removeStep(step.id));
    item.appendChild(ops);
    return item;
  }

  /** Ordinary captures only append a step or replace a final fill. Rebuild for structural edits. */
  private renderRecordedTail(before: Script, previous?: PreviousTail): void {
    if (!this.cfgView) {
      this.render();
      return;
    }
    if (this.cfgView.patchRecordedTail(before, this.script, previous)) return;
    this.cfgView.update(this.script);
  }
}
