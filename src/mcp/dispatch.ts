// MCP Tool 分发：全部 1:1 调内核，不重写 CDP。
// 每个 case 入口 `args = args ?? {}`；targetId 的 null 当缺省。

import { randomUUID } from 'node:crypto';
import type { CdpAdapter, ScreenshotOptions, TargetInfo } from '../cdp/contracts';
import { appName, type AppMatches } from './app-discovery';
import { restoreTargetWindow } from '../cdp/window-restore';
import { readTargetOptions } from '../cdp/option-observation';
import { readTargetText } from '../cdp/text-observation';
import { readRegionSnapshot, readTargetSnapshot } from '../cdp/target-snapshot';
import type { Assertion, Locator, Script, Step, StepType } from '../types/step';
import type { RunProgress, RunResult, RunResultWithProgress, RunResultWithTrace } from '../types/run';
import { StepTrace } from '../session/step-trace';
import { DEFAULT_WAIT_UNTIL_TIMEOUT_MS, isDurationMs, SCRIPT_SCHEMA } from '../types/step';
import { runCli } from '../cli';
import { runAssertion } from '../executor/assert';
import { validateRunnableAssertion } from '../script/validate';
import { exportDraft, importDraft, inlineDraft, previewDraft, readExecutionDraft, type ScriptDelivery } from './script-delivery';
import { Recorder, type InteractionEvent } from '../recorder/recorder';
import { checkedRecording, incompleteRecording, isIncompleteRecording } from '../session/recording-status';
import { resolveHostJudge } from '../vision/host';
import { asArgs, asOptionalString, omitted } from './json-args';
import { TOOL_NAMES } from './tool-catalog';

export type McpAdapter = CdpAdapter & {
  refreshTargets?: () => Promise<TargetInfo[]>;
  screenshot?: (opts?: ScreenshotOptions) => Promise<Buffer>;
  startRecording?: (onEvent?: (e: InteractionEvent) => void) => void | Promise<void>;
  stopRecording?: () => Promise<InteractionEvent[]>;
};

export type LaunchTargetFn = (opts: { name?: string; port?: number }) => Promise<{
  name: string;
  port: number;
  jsonUrl: string;
  label?: string;
}>;

export type McpDeps = ScriptDelivery & {
  adapter: McpAdapter;
  /** Pin the first workbench connection for the duration of a composite tool call. */
  withWorkbenchRequest?: (call: () => Promise<ToolResult>) => Promise<ToolResult>;
  loadScript: (raw: unknown) => Promise<Script> | Script;
  launchTarget: LaunchTargetFn;
  discoverApp?: (name: string) => Promise<AppMatches>;
  stopTarget: (opts?: { port?: number }) => Promise<{ stopped: boolean; port?: number }>;
  startWorkbench: (opts?: { port?: number; cdpPort?: number }) => Promise<{ url: string; reused?: boolean }>;
  stopWorkbench: () => Promise<{ stopped: boolean; url?: string; reused?: boolean }>;
  /** 最近一次录制事件，供 record.get_steps；可选。 */
  recorded?: InteractionEvent[];
  /** IDs for the completed batch only; keep identity without retaining another copy of recorded values. */
  recordedStepIds?: string[];
  /** A late stop can only publish the round it started with, even across a reconnect. */
  recordingRound?: symbol;
  executeWithTrace?: (script: Script, fromStepId?: string) => Promise<RunResultWithTrace>;
  executeScript?: (script: Script, fromStepId?: string, kind?: 'script' | 'probe', includeProgress?: boolean) => Promise<RunResult | RunResultWithProgress>;
};

export type ToolOk = { ok: true; data: unknown };
export type ToolErr = { ok: false; error: string };
export type ToolResult = ToolOk | ToolErr;

function fail(error: string): ToolErr {
  return { ok: false, error };
}

function ok(data: unknown): ToolOk {
  return { ok: true, data };
}

function targetIdOf(args: Record<string, unknown>): string | undefined {
  const id = args.targetId ?? args.target;
  if (omitted(id)) return undefined;
  if (typeof id !== 'string' || !id.trim()) throw new Error('目标界面 ID 必须是非空字符串');
  return id;
}

function locatorOf(raw: unknown): Locator | undefined {
  if (omitted(raw) || typeof raw !== 'object') return undefined;
  return raw as Locator;
}

function probeScript(step: Step): Script {
  return { schema: SCRIPT_SCHEMA, app: { name: 'mcp-probe' }, steps: [step] };
}

function withTarget(step: Step, targetId: string | undefined): Step {
  if (!targetId) return step;
  return { ...step, target: targetId };
}

async function runProbe(deps: McpDeps, step: Step): Promise<ToolResult> {
  const script = probeScript(step);
  const res = deps.executeScript
    ? await deps.executeScript(script, undefined, 'probe')
    : await runCli({ adapter: deps.adapter, script, ctx: { judge: resolveHostJudge() } });
  if (!res.ok) return fail(`步骤失败${res.failedStepId ? `（${res.failedStepId}）` : ''}${res.error ? `：${res.error}` : ''}`);
  return ok({ ok: true, stepId: step.id });
}

async function executeSteps(deps: McpDeps, script: Script, fromStepId: string | undefined, includeProgress: boolean, includeTrace: boolean) {
  if (deps.executeScript) {
    if (includeTrace) {
      if (!deps.executeWithTrace) throw new Error('当前工作台不支持执行轨迹，请先升级工作台');
      const result = await deps.executeWithTrace(script, fromStepId);
      if (!result?.trace || !result.runId || !result.progress) {
        throw new Error('工作台未提供本次执行轨迹，请先核对软件中的实际结果，避免重复提交');
      }
      return result;
    }
    // The owning workbench resolves its own judge. A function must never cross JSON-RPC.
    if (!includeProgress) return deps.executeScript(script, fromStepId);
    const result = await deps.executeScript(script, fromStepId, 'script', true);
    if (!('runId' in result && 'progress' in result)) {
      // A reused workbench may predate step receipts. Its reported business result still matters.
      const outcome = result.ok ? '成功' : `失败（${result.failedStepId ?? '步骤未知'}）：${result.error ?? '原因未知'}`;
      throw new Error(`脚本已返回${outcome}，工作台未提供该次运行的步骤回执。请先核对软件中的业务记录。`);
    }
    return result;
  }
  const options = { script, fromStepId, adapter: deps.adapter, ctx: { judge: resolveHostJudge() } };
  if (!includeProgress && !includeTrace) return runCli(options);
  // An injected adapter has no shared workbench. Collect events from the same runCli call.
  const runId = randomUUID();
  const progress: RunProgress = Object.create(null);
  const trace = includeTrace ? new StepTrace() : undefined;
  const result = await runCli({
    ...options,
    onStep(id, status, decision) {
      progress[id] = status;
      trace?.record(id, status, decision);
    },
  });
  return { ...result, runId, progress, ...(trace ? { trace: trace.snapshot() } : {}) };
}

function asAssertion(args: Record<string, unknown>): Assertion {
  let condition = args.assertion;
  if (omitted(condition)) {
    if (omitted(args.kind)) throw new Error('需要 assertion 或 kind');
    const flat: Record<string, unknown> = { kind: args.kind };
    for (const key of ['locator', 'value', 'waitMs']) {
      if (!omitted(args[key])) flat[key] = args[key];
    }
    condition = flat;
  }
  validateRunnableAssertion(condition);
  if (condition.kind === 'textContains' && condition.locator === undefined && !omitted(args.locator)) {
    throw new Error('嵌套的文字检查请把范围放入 assertion.locator。检查整页时请移除外层定位');
  }
  return condition;
}

/** An invalid explicit port must never become an instruction to use the last connected process. */
function optionalPort(value: unknown): number | undefined {
  if (omitted(value)) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error('port 必须是 1–65535 之间的整数');
  }
  return value;
}

let seq = 0;
function probeId(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

export function dispatchTool(name: string, rawArgs: unknown, deps: McpDeps): Promise<ToolResult> {
  const invoke = () => dispatchRequest(name, rawArgs, deps);
  return deps.withWorkbenchRequest ? deps.withWorkbenchRequest(invoke) : invoke();
}

async function dispatchRequest(name: string, rawArgs: unknown, deps: McpDeps): Promise<ToolResult> {
  const args = asArgs(rawArgs);
  try {
    switch (name) {
      case 'app.discover': {
        const name = appName(args.name);
        if (!deps.discoverApp) throw new Error('当前运行环境不支持按应用名查询');
        return ok(await deps.discoverApp(name));
      }
      case 'launch-target': {
        const data = await deps.launchTarget({
          name: asOptionalString(args.name),
          port: optionalPort(args.port),
        });
        return ok(data);
      }
      case 'target.stop': {
        return ok(await deps.stopTarget({ port: optionalPort(args.port) }));
      }
      case 'workbench.start': {
        return ok(await deps.startWorkbench({
          port: optionalPort(args.port),
          cdpPort: optionalPort(args.cdpPort),
        }));
      }
      case 'workbench.stop': {
        return ok(await deps.stopWorkbench());
      }
      case 'app.connect': {
        await deps.adapter.connect({
          port: optionalPort(args.port),
          appPath: asOptionalString(args.appPath),
        });
        const connection = deps.adapter.getConnectionState?.();
        const port = connection?.connectedPort;
        return ok({ connected: connection?.connected ?? true, ...(port !== undefined ? { port } : {}) });
      }
      case 'app.disconnect': {
        await deps.adapter.disconnect();
        return ok({ disconnected: true });
      }
      case 'app.list_targets': {
        if (typeof deps.adapter.refreshTargets === 'function') {
          const list = await deps.adapter.refreshTargets();
          return ok(list);
        }
        return ok(deps.adapter.listTargets());
      }
      case 'app.restore_window':
        return ok(await restoreTargetWindow(deps.adapter, rawArgs));
      case 'page.read_options':
        return ok(await readTargetOptions(deps.adapter, rawArgs));
      case 'page.read_text':
        return ok(await readTargetText(deps.adapter, rawArgs));
      case 'page.snapshot': {
        const scoped = Object.hasOwn(args, 'locator');
        if (Object.keys(args).some(key => key !== 'targetId' && key !== 'locator' && (scoped || key !== 'target'))) {
          return fail('page.snapshot 参数无效，限定区域只接受 targetId 和 locator');
        }
        if (scoped) return ok(await readRegionSnapshot(deps.adapter, args.targetId, args.locator));
        const tid = targetIdOf(args);
        if (typeof deps.adapter.refreshTargets === 'function') {
          await deps.adapter.refreshTargets();
        }
        if (tid) return ok(await readTargetSnapshot(deps.adapter, tid));
        return ok(await deps.adapter.snapshot());
      }
      case 'page.click': {
        const locator = locatorOf(args.locator);
        if (!locator) return fail('page.click 需要 locator');
        const step: Step = withTarget({
          id: probeId('click'),
          type: 'click' as StepType,
          source: 'agent',
          locator,
        }, targetIdOf(args));
        return await runProbe(deps, step);
      }
      case 'page.fill': {
        const locator = locatorOf(args.locator);
        if (!locator) return fail('page.fill 需要 locator');
        if (typeof args.value !== 'string') return fail('page.fill 需要显式的字符串 value，清空请传空串');
        const step: Step = withTarget({
          id: probeId('fill'),
          type: 'fill',
          source: 'agent',
          locator,
          params: { value: args.value },
        }, targetIdOf(args));
        return await runProbe(deps, step);
      }
      case 'page.wait': {
        const { durationMs } = args;
        if (durationMs !== undefined && !isDurationMs(durationMs)) return fail('durationMs 必须是非负有限数值');
        // Preserve the exact user-visible text, including meaningful surrounding spaces.
        const text = omitted(args.text) ? undefined : String(args.text);
        if (durationMs === undefined && text === undefined) {
          return fail('page.wait 需要 durationMs 或 text');
        }
        const step: Step = withTarget({
          id: probeId('wait'),
          type: 'wait',
          source: 'agent',
          params: { durationMs, key: text },
        }, targetIdOf(args));
        return await runProbe(deps, step);
      }
      case 'page.waitUntil': {
        const assertion = asAssertion(args);
        const { timeoutMs = DEFAULT_WAIT_UNTIL_TIMEOUT_MS } = args;
        if (!isDurationMs(timeoutMs)) return fail('timeoutMs 必须是非负有限数值');
        const step: Step = withTarget({
          id: probeId('waitUntil'),
          type: 'waitUntil',
          source: 'agent',
          params: {
            assertion,
            timeoutMs,
          },
        }, targetIdOf(args));
        return await runProbe(deps, step);
      }
      case 'page.screenshot': {
        const shot = deps.adapter.screenshot;
        if (typeof shot !== 'function') return fail('当前适配器不支持截图');
        const opts: ScreenshotOptions = {};
        const tid = targetIdOf(args);
        if (tid) opts.target = tid;
        const hl = locatorOf(args.highlight);
        if (hl) opts.highlight = hl;
        if (args.fullPage === true) opts.fullPage = true;
        const savePath = asOptionalString(args.savePath);
        if (savePath) opts.savePath = savePath;
        const buf = await shot.call(deps.adapter, opts);
        return ok({
          pngBase64: buf.toString('base64'),
          byteLength: buf.length,
          ...(savePath ? { savePath } : {}),
        });
      }
      case 'actions.execute_steps': {
        // Flat calls mix Script fields with tool options. Only authored fields belong in the workbench's draft.
        const { fromStepId: requestedStart, includeProgress, includeTrace, ...scriptArgs } = args;
        const fromStepId = requestedStart ?? undefined;
        if (fromStepId !== undefined && (typeof fromStepId !== 'string' || !fromStepId.trim())) {
          return fail('fromStepId 必须是脚本中存在的非空步骤 ID');
        }
        if (includeProgress !== undefined && typeof includeProgress !== 'boolean') return fail('includeProgress 必须为布尔值');
        if (includeTrace !== undefined && typeof includeTrace !== 'boolean') return fail('includeTrace 必须为布尔值');
        const script = await readExecutionDraft(scriptArgs, deps);
        return ok(await executeSteps(deps, script, fromStepId, includeProgress === true, includeTrace === true));
      }
      case 'script.import':
        return ok(await importDraft(args));
      case 'script.preview':
        return ok(await previewDraft(args, deps));
      case 'script.export':
        return ok(await exportDraft(args, deps));
      case 'script.open': {
        const opened = await deps.loadScript(inlineDraft(args));
        return ok({ opened: true, steps: opened.steps?.length ?? 0 });
      }
      case 'assert.run': {
        const assertion = asAssertion(args);
        // 宿主进程侧注入判定函数（apikey 只存在进程里，绝不进 Script JSON / 工具参数）。
        const result = await runAssertion(deps.adapter, assertion, { judge: resolveHostJudge() });
        return ok(result);
      }
      case 'record.start': {
        if (typeof deps.adapter.startRecording !== 'function') {
          return fail('当前适配器不支持录制');
        }
        await deps.adapter.startRecording();
        deps.recordingRound = Symbol();
        return ok({ recording: true });
      }
      case 'record.stop': {
        if (typeof deps.adapter.stopRecording !== 'function') {
          return fail('当前适配器不支持录制');
        }
        // An idle stop reads this session's archive, never another client's last backend recording.
        const round = deps.recordingRound;
        if (!round) return ok({ events: deps.recorded?.slice() ?? [] });
        let events: InteractionEvent[];
        try {
          const received = await deps.adapter.stopRecording();
          if (deps.recordingRound !== round) {
            throw incompleteRecording('已开始新一轮录制，未保存迟到的旧回执');
          }
          const batch = checkedRecording(received);
          // The workbench needs edit boundaries only until the final rows have been reconciled.
          events = batch.map(event => {
            if (event.__atgFillSlot === undefined) return event;
            const { __atgFillSlot, ...publicEvent } = event;
            return publicEvent;
          });
        } catch (error) {
          if (deps.recordingRound === round && isIncompleteRecording(error)) deps.recordingRound = undefined;
          throw error;
        }
        if (deps.recorded) {
          if (deps.recorded !== events) {
            // Keep the archive reference without passing a long recording as call arguments.
            deps.recorded.length = 0;
            for (const event of events) deps.recorded.push(event);
          }
          deps.recordedStepIds = [];
        }
        deps.recordingRound = undefined;
        return ok({ events });
      }
      case 'record.get_steps': {
        if (!deps.recorded) return ok({ steps: [] });
        const rec = new Recorder();
        const ids = deps.recordedStepIds ?? (deps.recordedStepIds = []);
        const steps = deps.recorded.map((event, index) => {
          const step = rec.toSingleStep(event, ids[index]);
          ids[index] = step.id;
          return step;
        });
        ids.length = steps.length;
        return ok({ steps });
      }
      default:
        if (!TOOL_NAMES.includes(name)) {
          return fail(`未知 MCP Tool: ${name}`);
        }
        return fail(`Tool ${name} 未实现`);
    }
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}
