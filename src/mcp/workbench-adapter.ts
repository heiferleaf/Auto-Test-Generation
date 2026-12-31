import type { CdpAdapter, ConnectOptions, TargetInfo, ScreenshotOptions, SelectOptions, CdpConnectionState, VisualCapable, VisualRect } from '../cdp/contracts';
import { DEFAULT_CDP_PORT } from '../cdp/contracts';
import { chooseFreePort } from '../cdp/launch-process';
import type { RestoreWindowRequest, WindowState } from '../cdp/window-restore';
import type { OptionsRequest, OptionsPage } from '../cdp/option-observation';
import type { TextRequest, TextObservation } from '../cdp/text-observation';
import type { Script, Locator } from '../types/step';
import { isLeafStep } from '../types/step';
import { validateExecutionFields } from '../script/validate';
import { requiredCapabilities, supportsScript } from '../script/capabilities';
import { interruptedRecording, isIncompleteRecording } from '../session/recording-status';
import type { RunExport } from '../session/run-export';
import type { InteractionEvent } from '../recorder/recorder';
import { RpcTransportError, type RpcClient } from '../transport/rpc-client';
import type { RunResult, RunResultWithProgress, RunResultWithTrace } from '../types/run';

function throwReadFailure(error: unknown, subject: string): never {
  if (error instanceof RpcTransportError) {
    throw new Error(`${subject}读取中断（${error.code}），请检查工作台连接`, { cause: error });
  }
  throw error;
}

/** MCP delegates to the workbench's adapter; it does not create a second CDP connection. */
export class WorkbenchAdapter implements CdpAdapter, VisualCapable {
  private targets: TargetInfo[] = [];
  private client?: RpcClient;
  // Identity, not just the port, changes on disconnect and reconnect to the same application.
  private connectionIdentity = {};
  private recording?: { state: { client: RpcClient; connection: object } | 'stopping' | 'interrupted' | 'unknown' };
  private connection: CdpConnectionState = { connected: false };
  constructor(private rpc: () => Promise<RpcClient>, private defaultPort: () => number | undefined,
    private requestConnection?: () => { connection: object; connectionGeneration?: number } | undefined) {}
  get currentConnection(): object { return this.connectionIdentity; }
  getConnectionState(): CdpConnectionState { return { ...this.connection }; }
  private applyState = (raw: unknown): void => {
    const state = raw as { connected?: boolean; connectedPort?: number; targets?: TargetInfo[] } | null;
    if (typeof state?.connected !== 'boolean') return;
    const changedPort = this.connection.connected && this.connection.connectedPort !== undefined
      && typeof state.connectedPort === 'number' && this.connection.connectedPort !== state.connectedPort;
    // The first positive state can arrive during startRecording on an already
    // connected borrowed workbench. Only an observed loss invalidates that start.
    if (!state.connected || changedPort) {
      this.connectionIdentity = {};
      // A live server announces target loss after ending capture. A socket close
      // alone does not prove this and still follows the transport error path.
      this.loseRecording(state.connected ? 'unknown' : 'interrupted');
    }
    this.connection = state.connected
      ? { connected: true, ...(typeof state.connectedPort === 'number' ? { connectedPort: state.connectedPort } : {}) }
      : { connected: false };
    this.targets = state.connected && Array.isArray(state.targets) ? state.targets : [];
  };
  private transportClosed = (): void => {
    this.connection = { connected: false }; this.targets = [];
    this.connectionIdentity = {};
    this.loseRecording('unknown');
  };
  private loseRecording(outcome: 'interrupted' | 'unknown') {
    // Once stop is sent, only its own reply can establish the outcome.
    // Later connection events cannot override it or an earlier confirmed loss.
    if (this.recording && typeof this.recording.state === 'object') this.recording.state = outcome;
  }
  private async getClient(): Promise<RpcClient> {
    const client = await this.rpc();
    if (client.isClosed) throw new RpcTransportError('WORKBENCH_CONNECTION_CHANGED', 'not-sent');
    if (client !== this.client) {
      this.client?.off('session-state', this.applyState);
      this.client?.off('transport-close', this.transportClosed);
      this.client = client;
      client.on('session-state', this.applyState);
      client.on('transport-close', this.transportClosed);
    }
    return client;
  }
  private async call<T>(method: string, ...args: unknown[]): Promise<T> { return (await this.getClient()).call<T>(method, args); }
  async observeConnection(): Promise<number | undefined> {
    const state = await this.call<{ connectionGeneration?: number }>('session.state');
    this.applyState(state);
    return state?.connectionGeneration;
  }
  async connect(options?: ConnectOptions): Promise<void> {
    const opts = options ?? {};
    const before = await this.observeConnection();
    const reuse = this.connection.connected && !opts.appPath
      && (opts.port === undefined || opts.port === this.connection.connectedPort);
    const original = this.connectionIdentity;
    // A launch hint chooses a first connection; it cannot replace a live connection implicitly.
    const port = opts.appPath
      ? await chooseFreePort(opts.port ?? DEFAULT_CDP_PORT, opts.port !== undefined)
      : opts.port ?? (this.connection.connected ? undefined : this.defaultPort());
    await this.call('connect', { ...opts, ...(port !== undefined ? { port } : {}) });
    // A new connection has already enumerated its pages. Refresh only a borrowed
    // one, and verify its identity after the last asynchronous operation.
    if (reuse) await this.refreshTargets();
    const after = await this.observeConnection();
    const changed = reuse && (before !== after || original !== this.connectionIdentity);
    if (changed || !this.connection.connected || (port !== undefined && this.connection.connectedPort !== undefined
      && port !== this.connection.connectedPort)) {
      throw new Error('连接期间被测软件已断开或切换，请重新确认目标');
    }
  }
  async disconnect(): Promise<void> { await this.call('disconnect'); this.applyState(await this.call('session.state')); }
  listTargets(): TargetInfo[] { return this.targets; }
  async refreshTargets(): Promise<TargetInfo[]> { return this.targets = (await this.call<TargetInfo[]>('refreshTargets')) ?? []; }
  selectTarget(id: string): Promise<void> { return this.call('selectTarget', id); }
  click(locator: Locator): Promise<void> { return this.call('click', locator); }
  fill(locator: Locator, value: string): Promise<void> { return this.call('fill', locator, value); }
  select(locator: Locator, option: string, options?: SelectOptions): Promise<void> { return options === undefined ? this.call('select', locator, option) : this.call('select', locator, option, options); }
  hover(locator: Locator): Promise<void> { return this.call('hover', locator); }
  wait(options: { text?: string; durationMs?: number }): Promise<void> { return this.call('wait', options); }
  eval(code: string, intent?: 'action'): Promise<unknown> {
    return intent === undefined ? this.call('eval', code) : this.call('eval', code, intent);
  }
  async readExpression(source: string): Promise<boolean> {
    try { return await this.call('readExpression', source); }
    catch (error) {
      if (error instanceof Error && /未知方法.*readExpression/.test(error.message)) {
        throw new Error('当前工作台不支持只读表达式，请更新后重启工作台');
      }
      throwReadFailure(error, '表达式');
    }
  }
  snapshot(): ReturnType<CdpAdapter['snapshot']> { return this.call('snapshot'); }
  async snapshotRegion(id: string, locator: Locator): ReturnType<CdpAdapter['snapshot']> {
    try { return await this.call('snapshotRegion', id, locator); }
    catch (error) {
      if (error instanceof Error && error.message === '未知方法: snapshotRegion') {
        throw new Error('当前工作台不支持限定区域读取控件，请更新工作台');
      }
      throwReadFailure(error, '区域控件');
    }
  }
  async snapshotTarget(id: string): ReturnType<CdpAdapter['snapshot']> {
    try { return await this.call('snapshotTarget', id); }
    catch (error) {
      if (error instanceof Error && error.message === '未知方法: snapshotTarget') {
        throw new Error('当前工作台未支持指定界面的快照，请用更新后的版本重新启动工作台');
      }
      throw error;
    }
  }
  async restoreWindow(request: RestoreWindowRequest): Promise<WindowState> {
    try { return await this.call('restoreWindow', request); }
    catch (error) {
      if (error instanceof RpcTransportError) throw new Error('恢复窗口的结果未确认，请重新观察', { cause: error });
      if (error instanceof Error && error.message === '未知方法: restoreWindow') {
        throw new Error('当前工作台不支持恢复窗口，请用更新后的版本重新启动工作台');
      }
      throw error;
    }
  }
  async readOptions(request: OptionsRequest): Promise<OptionsPage> {
    try { return await this.call('readOptions', request); }
    catch (error) {
      if (error instanceof Error && error.message === '未知方法: readOptions') {
        throw new Error('当前工作台不支持读取选项，请用更新后的版本重新启动工作台');
      }
      throwReadFailure(error, '选项');
    }
  }
  async readText(request: TextRequest): Promise<TextObservation> {
    try { return await this.call('readText', request); }
    catch (error) {
      if (error instanceof Error && error.message === '未知方法: readText') {
        throw new Error('当前工作台未支持读取正文，请用更新后的版本重新启动工作台');
      }
      throwReadFailure(error, '正文');
    }
  }
  async checkElement(kind: 'visible' | 'exists', locator: Locator): Promise<boolean> {
    const reply = await this.call<unknown>('query', locator, kind);
    if (reply && typeof reply === 'object' && 'passed' in reply && typeof reply.passed === 'boolean') {
      return reply.passed;
    }
    // Older bridges ignore the hint and return the original DOM node or null.
    if (reply === null) return false;
    if (reply && typeof reply === 'object' && 'visible' in reply && typeof reply.visible === 'boolean') {
      return kind === 'exists' || reply.visible;
    }
    throw new Error('元素查询响应无效，无法判断是否存在或可见');
  }
  query(locator: Locator): Promise<unknown> { return this.call('query', locator); }
  locateVisual(locator: Locator): Promise<VisualRect> { return this.call('locateVisual', locator); }
  async screenshot(options?: ScreenshotOptions): Promise<Buffer> {
    const result = await this.call<{ __base64?: string }>('screenshot', options);
    if (!result || typeof result.__base64 !== 'string') throw new Error('工作台截图响应缺少 PNG');
    return Buffer.from(result.__base64, 'base64');
  }
  async startRecording(): Promise<void> {
    const client = await this.getClient();
    const binding = { client, connection: this.connectionIdentity };
    await client.call('startRecording');
    // An initial true snapshot may arrive late; only observed loss invalidates this pending binding.
    if (client.isClosed || this.client !== client || binding.connection !== this.connectionIdentity) {
      throw new RpcTransportError('RECORDING_CONNECTION_CHANGED', 'unknown', 'startRecording');
    }
    this.recording = { state: binding };
  }
  private recordingOwner(owner = this.recording) {
    if (!owner || owner !== this.recording) {
      throw new RpcTransportError('RECORDING_CONNECTION_CHANGED', 'not-sent', 'stopRecording');
    }
    if (owner.state === 'interrupted') {
      this.recording = undefined;
      throw interruptedRecording();
    }
    if (owner.state === 'unknown' || owner.state === 'stopping') {
      throw new Error('本轮录制结果未确认，未重发停录请求。请先核对已执行的操作');
    }
    const { client, connection } = owner.state;
    if (this.client !== client || client.isClosed || connection !== this.connectionIdentity) {
      throw new RpcTransportError('RECORDING_CONNECTION_CHANGED', 'not-sent', 'stopRecording');
    }
    return { owner, client };
  }
  async stopRecording(): Promise<InteractionEvent[]> {
    const { owner, client } = this.recordingOwner();
    await this.getClient();
    this.recordingOwner(owner);
    // Never resolve a fresh connection for an old capture or retry a possibly delivered stop.
    owner.state = 'stopping';
    try {
      const events = await client.call<InteractionEvent[]>('stopRecording');
      if (this.recording === owner) this.recording = undefined;
      return events;
    } catch (error) {
      owner.state = 'unknown';
      if (this.recording === owner && isIncompleteRecording(error)) this.recording = undefined;
      throw error;
    }
  }
  /** Check only capabilities needed by this draft, before sending the draft itself. */
  private async scriptClient(script: Script): Promise<RpcClient> {
    const client = await this.getClient();
    const required = requiredCapabilities(script);
    if (!required.length) return client;
    const unsupported = `当前工作台无法确认脚本所需的能力（${required.join('、')}），请更新并重新启动工作台。未发送脚本`;
    let advertised: unknown;
    try {
      advertised = await client.call('script.capabilities', [], 3000);
    } catch (error) {
      if (error instanceof RpcTransportError) throw new Error('工作台连接中断或超时，未发送脚本', { cause: error });
      throw new Error(unsupported, { cause: error });
    }
    if (!supportsScript(advertised, required)) throw new Error(unsupported);
    return client;
  }

  async loadScript(script: Script): Promise<void> {
    await (await this.scriptClient(script)).call('loadScript', [script]);
  }

  private async deliveryCall<T>(method: 'previewScript' | 'exportRun', arg: Script | string): Promise<T> {
    try {
      return await this.call<T>(method, arg);
    } catch (error) {
      if (error instanceof Error && error.message === `未知方法: ${method}`) {
        const operation = method === 'previewScript' ? '离线预览' : '按运行导出';
        throw new Error(`当前工作台不支持${operation}，请检查工作台版本`);
      }
      throw error;
    }
  }

  async previewScript(script: Script): Promise<string> {
    const preview = await this.deliveryCall<{ id: string }>('previewScript', script);
    if (typeof preview?.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(preview.id)) {
      throw new Error('工作台未返回有效的预览标识');
    }
    return preview.id;
  }

  exportRun(runId: string): Promise<RunExport> {
    return this.deliveryCall('exportRun', runId);
  }

  /** Older bridges must reject this request before any action, with no fallback to ordinary playback. */
  async executeWithTrace(script: Script, fromStepId?: string) {
    validateExecutionFields(script);
    const client = await this.scriptClient(script);
    const generation = this.verifyConnection();
    const args: unknown[] = [script, fromStepId];
    if (generation !== undefined) args.push({ kind: 'script', connectionGeneration: generation });
    return client.call<RunResultWithTrace>('playbackTrace', args, 900_000);
  }

  private verifyConnection() {
    const expected = this.requestConnection?.();
    if (expected && this.connectionIdentity !== expected.connection) throw new Error('准备脚本期间软件连接已变化，未执行操作');
    return expected?.connectionGeneration;
  }

  async execute(script: Script, fromStepId?: string, kind: 'script' | 'probe' = 'script', includeProgress = false) {
    validateExecutionFields(script);
    const client = await this.scriptClient(script);
    const generation = this.verifyConnection();
    const options = { kind, ...(includeProgress && { includeProgress }),
      ...(generation !== undefined && { connectionGeneration: generation }) };
    try {
      return await client.call<RunResult | RunResultWithProgress>('playback', [script, fromStepId, options], 900_000);
    } catch (error) {
      // Only a public single-step wait is a guaranteed read. A script can have
      // committed writes before reaching its wait, and clicks are also probes.
      const [step] = script.steps;
      if (kind === 'probe' && script.steps.length === 1 && isLeafStep(step) && step.type === 'waitUntil') {
        throwReadFailure(error, '等待条件');
      }
      throw error;
    }
  }
}
