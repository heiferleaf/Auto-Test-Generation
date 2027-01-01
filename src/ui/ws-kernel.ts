// 真机桥（浏览器侧）：UiKernel 的 WebSocket 代理实现。
// 把每一个内核方法调用序列化为 RPC 发往 bridge-server（Node 侧持有 PlaywrightCdpAdapter），
// 收到结果后 resolve。UiShell 完全不感知这是远程调用（DIP：只依赖 UiKernel 接口）。
//
// 注意：浏览器无法运行 Node 的 Buffer；screenshot 结果在桥端转为 base64 字符串回传，
// 本端以 { __base64: string } 形式返回，调用方（演示）按字符串处理即可。

import type { UiKernel, PlaybackResult, StepShotPlan } from './shell';
import type { PickScope } from '../types/pick';
import type { Script, Locator } from '../types/step';
import type { ConnectOptions, VisualRect, TargetInfo, SerializedNode, SelectOptions } from '../cdp/contracts';
import type { InteractionEvent } from '../recorder/recorder';
import type { RecordingCoverage } from '../recorder/coverage';
import { RpcClient, type RpcOptions } from '../transport/rpc-client';
import { readSessionUpdate, type SessionCursor, type SessionSnapshot } from '../session/shared-state';
import { WORKBENCH_MESSAGE_BYTES } from '../session/transfer-limit';
import { validateExecutionFields } from '../script/validate';
import { requiredCapabilities, supportsScript } from '../script/capabilities';
import { ApplicationOffline, checkService, ConnectionMismatch, reopenWorkbench, restoreWorkbench, type WorkbenchIdentity } from './workbench-reconnect';

type Listener = (data: unknown) => void;

function exceedsMessageLimit(payload: string): boolean {
  // 每个 UTF-16 码元对应 1 到 3 个 UTF-8 字节。只在边界区间扫描，避免复制整份带图稿。
  if (payload.length * 3 <= WORKBENCH_MESSAGE_BYTES) return false;
  if (payload.length > WORKBENCH_MESSAGE_BYTES) return true;
  let bytes = payload.length;
  for (let i = 0; i < payload.length; i++) {
    const point = payload.codePointAt(i)!;
    if (point < 0x80) continue;
    bytes += point < 0x800 ? 1 : 2;
    if (bytes > WORKBENCH_MESSAGE_BYTES) return true;
    // 代理对共占 4 字节，初始长度已计入两个码元，只需补两个字节。
    if (point > 0xffff) i++;
  }
  return false;
}

export class WsKernel implements UiKernel {
  private transport: RpcClient;
  private readonly subscriptions = new Map<string, Set<Listener>>();
  private candidate?: RpcClient;
  private expectedPort?: number;
  private cursor?: SessionCursor;
  private disposed = false;
  private get ws() { return this.transport.socket; }
  constructor(private url: string, private options: RpcOptions = {}) {
    this.transport = this.createTransport();
    this.on('transport-close', () => { this.cursor = undefined; this.targetsCache = []; });
    this.on('session-state', data => {
      if (this.candidate) return; // The handshake installs its verified result below.
      const state = readSessionUpdate(data, this.cursor);
      if (!state || (this.cursor && this.cursor.sessionId !== state.sessionId)) return;
      if (state.connected && this.expectedPort !== undefined && state.connectedPort !== undefined &&
          state.connectedPort !== this.expectedPort) return;
      this.rememberTargets(state);
    });
  }

  private createTransport(): RpcClient {
    const { validateRequest: validateCustom, ...options } = this.options;
    return new RpcClient(this.url, {
      ...options,
      validateRequest(method, payload) {
        if (exceedsMessageLimit(payload)) {
          throw new Error(method === 'playback'
            ? '回放请求超过工作台传输上限，脚本尚未运行。可点击“导出”下载原稿及配图，再运行较小的脚本。'
            : '请求超过工作台传输上限，未发送。');
        }
        validateCustom?.(method, payload);
      },
    });
  }

  private rememberTargets({ sessionId, revision, connected, connectedPort, targets }: SessionSnapshot): void {
    this.cursor = { sessionId, revision, connected };
    if (connected) this.expectedPort ??= connectedPort;
    this.targetsCache = connected ? targets : [];
  }

  /** 订阅服务端主动推送的事件（如 'recording' 增量步骤、'step-progress' 运行进度）。 */
  on(event: string, cb: Listener): void {
    if (!this.subscriptions.has(event)) this.subscriptions.set(event, new Set());
    this.subscriptions.get(event)!.add(cb);
    this.transport.on(event, cb);
  }

  /** 退订：一次性订阅（如单次运行的进度）必须在结束时退订，否则多次运行回调叠加。 */
  off(event: string, cb: Listener): void {
    this.subscriptions.get(event)?.delete(cb);
    this.transport.off(event, cb);
  }

  private call<T>(method: string, ...args: unknown[]): Promise<T> {
    const timeoutMs = method === 'playback' ? (this.options.playbackTimeoutMs ?? 900_000) : undefined;
    return this.transport.call<T>(method, args, timeoutMs, this.expectedPort);
  }
  close(): void {
    this.disposed = true;
    this.candidate?.close();
    this.transport.close();
  }

  retireConnection(): void { this.transport.close(); }

  /** Attach live subscribers only after the service and its application have been verified. */
  async reconnect(expected: WorkbenchIdentity): Promise<SessionSnapshot> {
    if (this.disposed || !expected.sessionId) throw new Error(reopenWorkbench);
    if (this.candidate) throw new Error('正在重新连接工作台。');
    const next = this.transport.isClosed ? this.createTransport() : this.transport;
    this.candidate = next;
    try {
      const snapshot = await restoreWorkbench(next, expected);
      if (next.isClosed || this.disposed) throw new Error(checkService);
      if (next !== this.transport) {
        for (const [event, callbacks] of this.subscriptions) {
          for (const cb of callbacks) next.on(event, cb);
        }
        this.transport = next;
      }
      this.expectedPort = snapshot.connectedPort;
      this.rememberTargets(snapshot);
      return snapshot;
    } catch (err) {
      // A live socket can also become untrustworthy while the application is down.
      // Retire it before late events can re-enable playback on a different destination.
      if (next !== this.transport || !(err instanceof ApplicationOffline)) next.close();
      if (err instanceof ConnectionMismatch || err instanceof ApplicationOffline) throw err;
      throw new Error(checkService);
    } finally {
      this.candidate = undefined;
    }
  }

  // ---- CdpAdapter ----
  // 同步方法（listTargets）在 WS 异步环境下用连接后的缓存满足接口签名。
  private targetsCache: TargetInfo[] = [];

  async connect(opts?: ConnectOptions): Promise<void> {
    this.expectedPort = opts?.port;
    // This is the operation that establishes a destination, not an operation on it.
    await this.transport.call('connect', [opts]);
    // 连接后立即拉取一次目标列表缓存（供同步 listTargets 返回）
    this.targetsCache = (await this.call<TargetInfo[]>('listTargets')) ?? [];
  }
  disconnect(): Promise<void> { return this.call('disconnect'); }
  listTargets(): TargetInfo[] { return this.targetsCache; }
  selectTarget(id: string): Promise<void> { return this.call('selectTarget', id); }
  click(loc: Locator): Promise<void> { return this.call('click', loc); }
  fill(loc: Locator, value: string): Promise<void> { return this.call('fill', loc, value); }
  select(loc: Locator, option: string, options?: SelectOptions): Promise<void> { return options === undefined ? this.call('select', loc, option) : this.call('select', loc, option, options); }
  hover(loc: Locator): Promise<void> { return this.call('hover', loc); }
  wait(opts: { text?: string; durationMs?: number }): Promise<void> { return this.call('wait', opts); }
  eval(code: string, intent?: 'action'): Promise<unknown> {
    return intent === undefined ? this.call('eval', code) : this.call('eval', code, intent);
  }
  snapshot(): Promise<SerializedNode[]> { return this.call('snapshot'); }
  query(loc: Locator): Promise<unknown> { return this.call('query', loc); }
  // 不传 undefined 参数（JSON 会序列化成 null，让桥端的 selector 默认值失效）。
  pageText(selector?: string): Promise<string | null> {
    return this.call<string | null>('pageText', ...(selector === undefined ? [] : [selector]));
  }

  // ---- VisualCapable ----
  screenshot(opts?: unknown): Promise<Buffer> {
    // 桥端（Node）把 Buffer 序列化为 { __base64: string }；此处还原为 base64 字符串。
    // 浏览器无 Buffer，故以字符串伪装：shell.captureFrame 的 buf.toString('base64')
    // 作用在字符串上会返回字符串自身，从而正确构造 data:image/png;base64,...。
    // 不传 undefined 参数（JSON 会序列化为 null，使服务端默认参数失效）。
    // An older server must reject a step photo instead of silently returning an unmarked PNG.
    const method = opts && typeof opts === 'object' && 'highlight' in opts && opts.highlight ? 'captureStepShot' : 'screenshot';
    const args = opts === undefined ? [] : [opts];
    return this.call<{ __base64: string }>(method, ...args).then((r) =>
      (r?.__base64 ?? '') as unknown as Buffer,
    );
  }
  locateVisual(loc: Locator): Promise<VisualRect> { return this.call('locateHighlight', loc); }

  // ---- Recordable ----
  startRecording(): Promise<void> { return this.call('startRecording'); }
  stopRecording(): Promise<InteractionEvent[]> { return this.call('stopRecording'); }
  /** 录制覆盖率对账（未注入的窗口、被丢弃的交互在这里报出来）。旧内核无此方法时调用方会跳过。 */
  lastRecordingCoverage(): Promise<RecordingCoverage | null> { return this.call('lastRecordingCoverage'); }

  // ---- Pickable（spec §2.3，可选；旧内核不实现时 UI 侧按钮禁用）----
  async startPick(scope?: PickScope): Promise<void> {
    if (!scope) return this.call('startPick');
    try {
      await this.call('startScopedPick', scope);
    } catch (error) {
      // Falling back to a plain pick could capture the wrong control or document.
      if (error instanceof Error && /未知方法|unknown method/i.test(error.message)) {
        throw new Error('当前服务不支持这种点选，请重启工作台服务后重试。', { cause: error });
      }
      throw error;
    }
  }
  cancelPick(): Promise<void> { return this.call('cancelPick'); }

  // ---- UiKernel.playback ----
  async playback(script: Script, fromStepId?: string, shotPlan?: StepShotPlan): Promise<PlaybackResult> {
    validateExecutionFields(script);
    const required = requiredCapabilities(script);
    if (required.length) {
      const client = this.transport, port = this.expectedPort;
      const advertised = await client.call<unknown>('script.capabilities', [], 3000, port).catch(() => undefined);
      if (this.transport !== client || this.expectedPort !== port || !supportsScript(advertised, required)) {
        throw new Error(`当前工作台无法确认脚本所需的能力（${required.join('、')}），请更新并重新连接。未发送脚本`);
      }
    }
    const args: unknown[] = [script, fromStepId, shotPlan];
    // 不传尾部 undefined 参数：JSON.stringify 会把它变 null，使桥端默认参数失效（§4.1）。
    while (args.length > 1 && args[args.length - 1] === undefined) args.pop();
    return this.call('playback', ...args);
  }
}
