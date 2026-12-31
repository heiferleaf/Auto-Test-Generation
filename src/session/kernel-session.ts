import { StepTrace } from './step-trace';
import { randomUUID } from 'node:crypto';
import type { KernelAdapter, RunSceneOptions } from './kernel-adapter';
import { CdpError } from '../cdp/contracts';
import type { Script, Step, StepTarget } from '../types/step';
import type { SessionSnapshot, SharedRun } from './shared-state';
import { acquireActivity, assertConnectionStable, assertIdle, SessionBusyError } from './activity';
import { isLeafStep, isPureTimer, needsOriginalScene, stepAssertion, stepLocator } from '../types/step';
import { beginRunProgress, delegateRun, readRefusalRect, runConnection, withRootRun, withStepTarget } from './run-context';
import { validateRunnableScript } from '../script/validate';
import { assertionFailureLocator, failureSubjectOf, type FailureSubject } from '../executor/failure-context';
import { beforeRead, singleRead } from '../util/observation';

const readScene = singleRead('采集步骤截图', 5000);

// Frame bindings live in the current operation. Only legacy exact IDs belong on the wire.
function exactId(target?: StepTarget): string | undefined {
  return typeof target === 'string' ? target : undefined;
}

/** IDs are unique after validation. Map iteration also visits children appended during the walk. */
function indexSteps(steps: readonly Step[]): ReadonlyMap<string, Step> {
  const index = new Map<string, Step>();
  for (const step of steps) index.set(step.id, step);
  for (const step of index.values()) {
    if (step.children) for (const child of step.children) index.set(child.id, child);
  }
  return index;
}

/** One server owns the operation, progress and terminal evidence for every connected client. */
export class KernelSession {
  readonly state: SessionSnapshot = { sessionId: randomUUID(), revision: 0, connected: false, targets: [], mode: 'idle' };
  private unsubscribeConnection?: () => void;
  constructor(readonly adapter: KernelAdapter, private emit: (event: string, data: unknown) => void) {
    this.syncConnection();
    this.unsubscribeConnection = adapter.onConnectionChanged?.(() => this.publish());
  }
  dispose(): void { this.unsubscribeConnection?.(); this.unsubscribeConnection = undefined; }
  private syncConnection(): void {
    const connection = this.adapter.getConnectionState?.();
    if (!connection) return;
    this.state.connected = connection.connected;
    // Disconnected capture modes end locally; an in-flight run keeps its own terminal evidence.
    if (!connection.connected && (this.state.mode === 'recording' || this.state.mode === 'picking')) this.state.mode = 'idle';
    if (connection.connected && connection.connectedPort !== undefined) this.state.connectedPort = connection.connectedPort;
    else delete this.state.connectedPort;
  }
  assertIdle(): void {
    if (this.state.mode !== 'idle') throw new SessionBusyError(this.state.mode);
    assertIdle(this); // an async recording install can still be pending
    assertIdle(this.adapter);
  }
  /** A direct command owns the same adapter as playback until its last reply. */
  async runDirect<T>(command: () => T | Promise<T>): Promise<T> {
    this.assertIdle();
    const release = acquireActivity(this.adapter, 'running');
    try { return await command(); }
    finally { release(); }
  }
  /** Active commands pin the current handles. A changing connection or an unfinished
   * enumeration has no reliable cached answer for another refresh request. */
  async refreshTargets() {
    const adapter = this.adapter;
    assertConnectionStable(adapter);
    if (!adapter.refreshTargets || !this.state.connected) return adapter.listTargets();
    try {
      this.assertIdle();
    } catch (error) {
      if (error instanceof SessionBusyError &&
          !['connecting', 'disconnecting', 'refreshing'].includes(error.activity)) return adapter.listTargets();
      throw error;
    }
    const release = acquireActivity(adapter, 'refreshing');
    try { return await adapter.refreshTargets(); }
    finally { release(); }
  }
  publish(): void {
    this.state.revision += 1;
    this.syncConnection();
    this.state.targets = this.state.connected ? this.adapter.listTargets() : [];
    this.emit('session-state', this.state);
  }
  load(script: Script): void { this.assertIdle(); this.state.script = script; this.state.run = undefined; this.emit('load-script', script); this.publish(); }

  async playback(
    script: Script, fromStepId?: string, kind: SharedRun['kind'] = 'script', receipt: boolean | 'trace' = false,
    plan?: ReadonlyMap<string, RunSceneOptions>,
    onAccepted?: (runId: string) => void,
  ) {
    this.assertIdle();
    // Shared playback consumes the selected connection; only an explicit connect may establish another one.
    if (this.adapter.getConnectionState?.().connected === false) {
      throw new CdpError('CDP_NOT_CONNECTED', '调试连接已断开，请先显式 connect 后再运行');
    }
    validateRunnableScript(script, fromStepId);
    return withRootRun(this.adapter, async () => {
      const trace = kind === 'script' && receipt === 'trace' ? new StepTrace() : undefined;
      const run: SharedRun = { id: randomUUID(), kind, status: 'running', fromStepId, steps: Object.create(null) };
      const shots: Script['shots'] = kind === 'script' ? Object.assign(Object.create(null), script.shots ?? {}) : undefined;
      const draft = shots ? { ...script, shots } : undefined;
      const index = indexSteps(script.steps);
      const pendingActions = new Map<string, { shot?: string; error?: string }>();
      // Nothing above this line may replace the last visible run if preparation fails.
      this.state.mode = 'running';
      this.state.run = run;
      if (draft) this.state.script = draft;
      try {
        onAccepted?.(run.id);
        this.publish();
        const result = await delegateRun(script, fromStepId, () => this.adapter.playback(script, async (stepId, status, decision) => {
          if (this.state.run !== run || run.status !== 'running') return;
          beginRunProgress(this.adapter);
          run.steps[stepId] = status;
          trace?.record(stepId, status, decision);
          const step = index.get(stepId);
          const progress = { runId: run.id, stepId, status };
          if (!shots || !step || !isLeafStep(step)) {
            this.emit('step-progress', progress);
            return;
          }
          // This attempt owns the executed leaf's evidence. Skipped leaves keep their historical images.
          delete shots[stepId];
          if (status === 'running') {
            // A change handler can immediately replace the form with another record
            // using the same locator. Keep the original scene until the action succeeds.
            const preview = isPureTimer(step) ? undefined : plan?.get(stepId);
            let shot: string | undefined;
            if (needsOriginalScene(step)) {
              const capture = await this.preActionScene(step);
              pendingActions.set(stepId, capture);
              if (preview) shot = capture.shot;
            }
            // 旧适配器的普通截图可给工作台预览，不能作为已确认点击对象的历史证据。
            if (preview && (!pendingActions.has(stepId) || (step.type === 'click' && !this.adapter.captureClickScene))) {
              shot = await this.previewScene(step, preview);
            }
            this.emit('step-progress', shot ? { ...progress, shot } : progress);
            return;
          }
          this.emit('step-progress', progress);
          if (needsOriginalScene(step)) {
            const capture = pendingActions.get(stepId);
            if (status === 'pass') {
              if (capture?.shot) shots[stepId] = 'data:image/png;base64,' + capture.shot;
              else run.error ??= capture?.error ?? `步骤 ${stepId} 缺少操作前截图`;
            }
            pendingActions.delete(stepId);
            return;
          }
          if (status === 'pass' && !isPureTimer(step)) {
            try {
              const locator = stepLocator(step);
              // Burn the executed object's frame into this step's PNG, so cached history needs no live coordinates.
              const options = { ...(typeof step.target === 'string' ? { target: step.target } : {}), ...(locator ? { highlight: locator } : {}) };
              const png = await readScene(runConnection(this.adapter),
                () => this.captureRunScene(Object.keys(options).length ? options : undefined));
              shots[stepId] = `data:image/png;base64,${png.toString('base64')}`;
            } catch (error) { run.error ??= `步骤 ${stepId} 截图缺失：${error instanceof Error ? error.message : String(error)}`; }
          }
        }, fromStepId));
        const subject = failureSubjectOf(result);
        // A disconnect can publish session state while we are gathering evidence.
        // Keep the run in progress until the result and its scene can be observed together.
        const failure = !result.ok && result.failedStepId
          ? await this.failureScene(result.failedStepId, index.get(result.failedStepId), subject)
          : undefined;
        run.result = result;
        if (failure) run.failure = failure;
        if (result.error) run.error = run.error ? `${result.error}；${run.error}` : result.error;
        run.status = subject?.phase === 'action-acknowledgement' ? 'unknown' : result.ok ? 'passed' : 'failed';
        // Bind the reply to its own completed run before publishing idle to the next caller.
        if (!receipt || kind !== 'script') return result;
        const progress = { ...run.steps };
        return { ...result, runId: run.id, progress, ...(trace ? { trace: trace.snapshot() } : {}) };
      } catch (error) {
        run.status = 'unknown'; run.error = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        this.state.mode = 'idle'; this.publish();
      }
    });
  }

  private async preActionScene(step: Step): Promise<{ shot?: string; error?: string }> {
    try {
      const { locator } = step;
      if (!locator) throw new Error('无法确认操作对象');
      const target = exactId(step.target);
      const png = await withStepTarget(this.adapter, step.target, true, () => {
        if (step.type === 'fill' && this.adapter.captureRunScene) {
          return this.adapter.captureRunScene({ target, highlight: locator }, 'editor');
        }
        if (step.type !== 'click') return this.captureRunScene({ target, highlight: locator });
        if (!this.adapter.captureClickScene) throw new Error('适配器无法确认本轮点击对象配图');
        return this.adapter.captureClickScene(locator, target);
      });
      return { shot: png.toString('base64') };
    } catch (error) {
      return { error: `步骤 ${step.id} 截图缺失：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** 预览只允许拍该步骤实际绑定的界面。截图失败不改变动作或条件的执行结果。 */
  private async previewScene(step: Step, preview: RunSceneOptions): Promise<string | undefined> {
    if (preview.target !== undefined && preview.target !== step.target) return;
    try {
      const png = await withStepTarget(this.adapter, step.target, true,
        () => readScene(runConnection(this.adapter),
          () => this.captureRunScene({ target: exactId(step.target), highlight: preview.highlight })));
      return Buffer.isBuffer(png) ? png.toString('base64') : undefined;
    } catch {
      return undefined;
    }
  }

  private captureRunScene(opts?: RunSceneOptions): Promise<Buffer> {
    if (!this.adapter.captureRunScene) return this.adapter.screenshot(opts);
    return opts?.highlight ? this.adapter.captureRunScene(opts, 'required') : this.adapter.captureRunScene(opts);
  }

  private async failureScene(stepId: string, step: Step | undefined, subject?: FailureSubject): Promise<NonNullable<SharedRun['failure']>> {
    const confirmed = subject?.stepId === stepId ? subject : undefined;
    const target = confirmed ? confirmed.target : step?.target;
    const id = exactId(target);
    const scene: NonNullable<SharedRun['failure']> = { stepId, target: id };
    if (confirmed?.phase === 'action-acknowledgement') {
      scene.error = '操作结果未确认，界面可能已改变。请先核对实际结果，不要自动重试。';
      return scene;
    }
    if (confirmed?.phase === 'observation-timeout') {
      scene.error = '等待期间界面未及时响应，未采集截图或高亮区域';
      return scene;
    }
    if (confirmed?.phase === 'target') {
      // The selected renderer never became trustworthy; photographing the previous page would invent evidence.
      scene.error = '目标选择失败，无法确认失败界面；未采集截图或高亮区域';
      return scene;
    }
    const unconfirmed = (subject !== undefined && !confirmed)
      || (!confirmed && step?.expect !== undefined && (isLeafStep(step)
        ? step.type !== 'assert' : step.control?.condition !== undefined));
    // The shared operation remains busy until evidence is acquired, so the next run cannot change the scene.
    try {
      // The run's frozen index resolves to the original entry, even if observation selected another interface.
      await readScene(runConnection(this.adapter), () => withStepTarget(this.adapter, target, true, async () => {
        if (id) await this.adapter.selectTarget(id);
        let locator = confirmed?.locator;
        if (!unconfirmed && !confirmed && step) {
          // Legacy adapters still use the actual observer's scope, never a redundant locator on a page-wide condition.
          if (!isLeafStep(step)) locator = assertionFailureLocator(step.expect ?? step.control?.condition);
          else if (step.type === 'assert' || step.type === 'waitUntil') locator = assertionFailureLocator(stepAssertion(step));
          else locator = step.locator;
        }
        // An overlay may appear or disappear while capturing the pixels.
        // A refused click can only use its retained subject, never a new match.
        const measure = async () => {
          if (unconfirmed) return;
          if (confirmed?.locatorError) return readRefusalRect(this.adapter);
          if (locator) return this.adapter.locateVisual(locator, 'highlight');
        };
        const before = await measure().catch(() => undefined);
        beforeRead();
        scene.pngBase64 = (await this.captureRunScene(id ? { target: id } : undefined)).toString('base64');
        beforeRead();
        const after = before?.visible && await measure().catch(() => undefined);
        if (before && after && after.visible && before.x === after.x && before.y === after.y &&
            before.width === after.width && before.height === after.height &&
            before.viewportWidth === after.viewportWidth && before.viewportHeight === after.viewportHeight &&
            before.devicePixelRatio === after.devicePixelRatio) scene.rect = after;
        else if (confirmed?.locatorError) scene.error = confirmed.locatorError;
        else if (unconfirmed) scene.error = '失败阶段未确认，无法确定高亮对象；已保留失败截图';
        else if (locator) scene.error = '定位目标未找到、不可见或位置发生变化；已保留失败截图，高亮区域不可用';
        else scene.error = '此步骤未提供元素定位（例如整页条件）；已保留失败截图，高亮区域不适用';
      }));
      return scene;
    } catch (error) {
      // The timed-out collector still owns its local object. Never publish that
      // reference or a late image could overwrite the completed failure.
      return { stepId, target: id, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
