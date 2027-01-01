// 真机桥（Node 侧）：WebSocket server + 持有 PlaywrightCdpAdapter。
// 浏览器页面无法直接运行 PlaywrightCdpAdapter（依赖 Node 原生模块），
// 故由本 Node 进程持有真机 adapter，页面通过 WS 把 UiKernel 调用转交此处执行并回传结果。
//
// 这是 M3「UI 壳真实录制 CODEBUDDY」的关键桥接层（DIP：页面只认 UiKernel 接口，
// 真机能力由桥内的 PlaywrightCdpAdapter 提供）。

import { WebSocketServer, type WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { PlaywrightCdpAdapter } from '../cdp/adapter';
import { CdpError, DEFAULT_CDP_PORT } from '../cdp/contracts';
import { readRegionSnapshot, readTargetSnapshot } from '../cdp/target-snapshot';
import { runAssertion } from '../executor/assert';
import { SCRIPT_CAPABILITIES } from '../script/capabilities';
import { restoreTargetWindow } from '../cdp/window-restore';
import { readTargetOptions } from '../cdp/option-observation';
import { readTargetText } from '../cdp/text-observation';
import type { UiKernel } from './shell';
import type { SessionSnapshot, SessionUpdate, SharedRun } from '../session/shared-state';
import { WORKBENCH_MESSAGE_BYTES } from '../session/transfer-limit';
import { acceptsWorkbenchRequest } from './workbench-access';
import type { Script, Locator } from '../types/step';
import { validateScript, validateRunnableScript } from '../script/validate';
import { parseLoadScriptArg } from '../script/io';
import { KernelSession } from '../session/kernel-session';
import { assertConnectionStable, SessionBusyError } from '../session/activity';
import { assertResume } from '../session/connection-resume';
import { exportRun } from '../session/run-export';
import { RecordingBridge } from './recording-bridge';
import { PickBridge, readPickScope } from './pick-bridge';
import type { KernelAdapter, RunSceneOptions } from '../session/kernel-adapter';

type RpcReq = { id: number; method: keyof UiKernel | 'startScopedPick' | 'loadScript' | 'previewScript' | 'exportRun' | 'script.capabilities' | 'session.state' | 'refreshTargets' | 'snapshotTarget' | 'snapshotRegion' | 'readText' | 'readOptions' | 'restoreWindow' | 'playbackTrace' | 'captureStepShot' | 'locateHighlight'; args: unknown[]; expectedPort?: number };
type RpcRes = { id: number; ok: true; result?: unknown } | { id: number; ok: false; error: string };
/** 服务端主动推送消息（非请求/响应），用于录制增量事件、运行进度等。 */
type WsEvent = { type: 'event'; event: string; data: unknown };

/** 把结果中的 Node Buffer 递归转为 base64 字符串（跨 WS 序列化安全）。 */
export function serializeBuffers(v: unknown): unknown {
  if (v == null) return v;
  if (Buffer.isBuffer(v)) return { __base64: v.toString('base64') };
  if (Array.isArray(v)) return v.map(serializeBuffers);
  if (typeof v === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = serializeBuffers(val);
    }
    return out;
  }
  return v;
}

/** WS 边界兜底：JSON.stringify 把 undefined 元素变 null，服务端默认参数对 null 不生效，
 * 会导致 null.target 等崩溃（CODEBUDDY.md §4.1 血泪教训）。此处把 null 还原为 undefined，
 * 让各方法体内 `x ?? {}` 兜底生效。 */
export function sanitizeArgs(args: unknown[]): unknown[] {
  return (args ?? []).map((a) => (a === null ? undefined : a));
}

export { parseLoadScriptArg };

// Share the same whole-script preflight as CLI and direct executor entry.
export const assertRunnableScript = validateRunnableScript;

/** 桥端所需的 adapter 能力（DIP：桥只依赖此抽象，不绑定 Playwright 实现）。 */
export type BridgeAdapter = KernelAdapter;

/** 单步截图参数（浏览器侧随 playback 一并送来；必须 JSON 可序列化）。 */
export type StepShot = RunSceneOptions;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 第三个参数兼容 MCP 选项和工作台截图计划。步骤 ID 也可能叫 kind 或 includeProgress。 */
function playbackOptions(raw: unknown): {
  kind?: SharedRun['kind']; includeProgress?: boolean; plan?: Map<string, StepShot>;
} {
  if (!isObject(raw)) return {};
  const { kind, includeProgress } = raw;
  if ((kind !== undefined && !isObject(kind)) || (includeProgress !== undefined && !isObject(includeProgress))) {
    if (kind !== undefined && kind !== 'script' && kind !== 'probe') throw new Error('playback.kind 必须为 script 或 probe');
    if (includeProgress !== undefined && typeof includeProgress !== 'boolean') throw new Error('includeProgress 必须为布尔值');
    return { kind, includeProgress };
  }
  const plan = new Map<string, StepShot>();
  for (const [id, entry] of Object.entries(raw)) {
    if (!isObject(entry)) continue;
    const { target, highlight } = entry;
    if (target !== undefined && typeof target !== 'string') continue;
    if (highlight !== undefined && !isObject(highlight)) continue;
    plan.set(id, { target, highlight });
  }
  return { plan };
}

/**
 * 在已有 http server 上升级出 /kernel-ws 端点，桥接真机 adapter。
 *
 * @param adapter 可选注入（DIP）。缺省构造 `PlaywrightCdpAdapter`，生产调用方
 *   （`src/ui/serve.ts`）无需改动。开放此参数是为了让「真实 WS 线路」可被测试覆盖 ——
 *   此前桥内部直接 `new PlaywrightCdpAdapter()`，导致 WS 线路必须有 9222 靶机才能测，
 *   于是 `step-progress` 跨 WS 传输这段（恰是 CODEBUDDY.md §4.1 的出事点）长期无测试。
 *   不可测本身即是设计缺陷，故在此收口。
 */
export function attachKernelBridge(
  server: import('node:http').Server,
  port: number = DEFAULT_CDP_PORT,
  // 直接赋值（不用 as unknown as 强转）：若将来 BridgeAdapter 收窄而
  // PlaywrightCdpAdapter 未跟上，此处会**编译期报错**，而非被强转静默掩盖。
  adapter: BridgeAdapter = new PlaywrightCdpAdapter(),
): {
  close: () => Promise<void>;
  loadScript: (raw: unknown) => Script;
  getState: () => import('../session/shared-state').SessionSnapshot;
  getPreview: (id: string) => string | undefined;
} {
  const clients = new Set<WebSocket>();
  const connectionOnly = new WeakSet<WebSocket>();
  // Count actual destination changes, not script revisions or ordinary refreshes.
  let previous: number | undefined | false = false;
  let publishedScript: Script | undefined;
  let activeProbeId: string | undefined;
  let previousPort: number | undefined;
  let connectionChange: 'connecting' | 'disconnecting' | undefined;
  let connectionGeneration = 0;
  const connectionView = ({ sessionId, connected, connectedPort, targets }: SessionSnapshot) =>
    ({ sessionId, connected, connectedPort, targets, connectionGeneration });
  // 只保留独立的序列化快照。刷新预览不改变登记顺序，也不触碰在线会话。
  const previews = new Map<string, string>();

  const wss = new WebSocketServer({ noServer: true });

  /** 向所有已连接客户端广播服务端事件（录制增量 / 运行进度）。 */
  const pushEvent = (event: string, data: unknown, only?: WebSocket, except?: WebSocket) => {
    let pageData = data;
    if (event === 'session-state') {
      const state = data as SessionSnapshot;
      const destination = state.connected ? state.connectedPort : false;
      // Every page gets a full greeting before these ordered broadcasts. A completed
      // probe stays in state.run, so only its own terminal event may use the shortcut.
      const probe = state.run?.kind === 'probe' ? state.run : undefined;
      if (probe && (probe.status === 'running' || probe.id === activeProbeId) &&
          state.connected && destination === previous && state.script === publishedScript) {
        const { script: _script, ...progress } = state;
        pageData = { ...progress, run: probe, scriptUnchanged: true } satisfies SessionUpdate;
      }
      activeProbeId = probe?.status === 'running' ? probe.id : undefined;
      publishedScript = state.script;
      if (state.connected) previousPort = state.connectedPort;
      if (destination !== previous) connectionGeneration++;
      previous = destination;
    }
    if (event === 'session-state' && (data as { connected?: boolean }).connected === false) {
      // The adapter has ended capture on CDP loss; retired clients no longer own a later session.
      recording.disconnected();
      picking.disconnected();
    }
    // Do not serialize a whole image history when the only listener is an MCP client.
    let full: string | undefined, compact: string | undefined;
    const message = (body: unknown) => JSON.stringify({ type: 'event', event, data: body } satisfies WsEvent);
    for (const c of only ? [only] : clients) {
      if (c === except || c.readyState !== c.OPEN) continue;
      if (connectionOnly.has(c)) {
        if (event === 'session-state') c.send(compact ??= message(connectionView(data as SessionSnapshot)));
      } else {
        c.send(full ??= message(pageData));
      }
    }
  };
  const session = new KernelSession(adapter, pushEvent);
  // A borrowed adapter can already be connected when the first client joins.
  // Publishing the first page list must not look like switching applications.
  previous = session.state.connected ? session.state.connectedPort : false;
  previousPort = session.state.connectedPort;
  const recording = new RecordingBridge(session, pushEvent);
  const picking = new PickBridge(session, pushEvent);

  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    if (req.url !== '/kernel-ws' || !acceptsWorkbenchRequest(req)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws: WebSocket, request: IncomingMessage) => {
    clients.add(ws);
    if (request.headers['x-atg-session-view'] === 'connection') connectionOnly.add(ws);
    const visibleState = () => connectionOnly.has(ws) ? connectionView(session.state) : session.state;
    ws.send(JSON.stringify({ type: 'event', event: 'session-state', data: visibleState() }));
    recording.joined(ws);
    ws.on('error', () => { /* 单连接错误不应影响 server 进程 */ });
    ws.on('close', () => {
      clients.delete(ws);
      picking.left(ws);
      recording.left(ws);
    });
    ws.on('message', async (raw: Buffer) => {
      let req: RpcReq;
      try {
        req = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const send = (r: RpcRes) => {
        if (ws.readyState !== ws.OPEN) return;
        const payload = JSON.stringify(r);
        if (req.method === 'exportRun' && Buffer.byteLength(payload) > WORKBENCH_MESSAGE_BYTES) {
          ws.send(JSON.stringify({ id: req.id, ok: false, error: '配图超过传输上限，请在工作台下载当前脚本。无需重跑。' }));
        } else {
          ws.send(payload);
        }
      };
      try {
        const method = req.method;
        // The page can still be displaying the previous application while a switch
        // notification is in flight. Reject stale operations before touching the adapter.
        if (req.expectedPort !== undefined &&
            (!session.state.connected || session.state.connectedPort !== req.expectedPort)) {
          throw new Error('被测软件连接已变更，本次操作未执行。请重新打开正确的工作台。');
        }
        if (method === 'script.capabilities') {
          const features = SCRIPT_CAPABILITIES.filter(feature =>
            feature === 'groupExpectation' || typeof adapter[feature] === 'function');
          send({ id: req.id, ok: true, result: features });
          return;
        }
        if (method === 'session.state') { send({ id: req.id, ok: true, result: visibleState() }); return; }
        // Legacy adapters can be between endpoints without exposing an activity lease.
        if (connectionChange && method !== 'previewScript' && method !== 'loadScript' && method !== 'exportRun') {
          throw new SessionBusyError(connectionChange);
        }
        if (method === 'refreshTargets') {
          const original = connectionGeneration;
          const list = await session.refreshTargets();
          if (original !== connectionGeneration) throw new Error('查找页面时软件连接已变化，请重新确认目标');
          if (JSON.stringify(session.state.targets) !== JSON.stringify(list)) { session.state.targets = list; session.publish(); }
          send({ id: req.id, ok: true, result: list }); return;
        }
        // connect 需真连；其余直接转发到 adapter 实例。
        if (method === 'connect') {
          assertConnectionStable(adapter);
          const opts = (req.args[0] as { port?: number; appPath?: string }) ?? {};
          if (req.args.length > 1) {
            assertResume(req.args[1], opts, session.state, previousPort);
            session.assertIdle();
          }
          const sameRecording = recording.active && opts.port === session.state.connectedPort;
          if (session.state.connected && !opts.appPath && (opts.port === undefined || sameRecording)) {
            send({ id: req.id, ok: true });
            return;
          }
          if (recording.active) throw new Error('SESSION_BUSY: 录制期间不能切换应用连接');
          // Reserve this attempt before the first await, including for borrowed adapters.
          connectionChange = 'connecting';
          try {
            const destination = opts.port === undefined && port !== DEFAULT_CDP_PORT ? { ...opts, port } : opts;
            await adapter.connect(destination);
            // An adapter that reports its actual endpoint always takes precedence in publish().
            if (!adapter.getConnectionState) session.state.connectedPort = destination.port;
            session.state.connected = true; session.publish();
          } finally {
            connectionChange = undefined;
          }
          send({ id: req.id, ok: true, result: undefined });
          return;
        }
        if (method === 'disconnect') {
          if (recording.active) throw new Error('SESSION_BUSY: 请先结束录制再断开应用');
          connectionChange = 'disconnecting';
          try {
            await adapter.disconnect();
            delete session.state.connectedPort;
            session.state.connected = false; session.publish();
          } finally {
            connectionChange = undefined;
          }
          send({ id: req.id, ok: true, result: undefined });
          return;
        }
        if (method === 'startRecording' || method === 'startPick' || method === 'startScopedPick') {
          session.assertIdle();
          // Reject before changing ownership or dispatching to an adapter that may start polling.
          // Older adapters only report connection success through this bridge.
          if (!(adapter.getConnectionState?.().connected ?? session.state.connected)) {
            throw new CdpError('CDP_NOT_CONNECTED', '尚未连接软件，请先连接后再录制或点选');
          }
        }
        if (method === 'startRecording') {
          await recording.start(ws);
          send({ id: req.id, ok: true, result: undefined });
          return;
        }
        if (method === 'stopRecording') {
          send({ id: req.id, ok: true, result: await recording.stop(ws) });
          return;
        }
        if (method === 'startPick' || method === 'startScopedPick') {
          const args = req.args ?? [];
          if (method === 'startPick' && (!Array.isArray(args) || args.length)) {
            throw new Error('普通点选不接受参数');
          }
          await picking.start(ws, method === 'startScopedPick' ? readPickScope(args) : undefined);
          send({ id: req.id, ok: true, result: undefined });
          return;
        }
        if (method === 'cancelPick') {
          await picking.cancel(ws);
          send({ id: req.id, ok: true, result: undefined });
          return;
        }
        if (method === 'previewScript') {
          if (!Array.isArray(req.args) || req.args.length !== 1) throw new Error('previewScript 需要一份脚本');
          const json = JSON.stringify(validateScript(req.args[0]));
          const id = randomUUID();
          previews.set(id, json);
          if (previews.size > 4) previews.delete(previews.keys().next().value!);
          send({ id: req.id, ok: true, result: { id } });
          return;
        }
        if (method === 'exportRun') {
          if (!Array.isArray(req.args) || req.args.length !== 1 || typeof req.args[0] !== 'string' || !req.args[0].trim()) {
            throw new Error('exportRun 需要一个非空运行标识 runId');
          }
          send({ id: req.id, ok: true, result: exportRun(session.state, req.args[0]) });
          return;
        }
        if (method === 'loadScript') {
          session.assertIdle();
          // 把 Script JSON 推进当前工作台会话（将来 MCP script.open 一行调这里）。
          // 不走 adapter：这是 UI 会话，不是 CDP。校验失败不广播。
          const args = sanitizeArgs(req.args as unknown[]);
          const script = parseLoadScriptArg(args[0]);
          session.load(script);
          send({ id: req.id, ok: true, result: { ok: true } });
          return;
        }
        if (method === 'playback' || method === 'playbackTrace') {
          // 运行全部 / 从此处运行（R3 / spec §2.7）：函数不可跨 WS 传递，故在桥端注册进度回调，
          // 用 R1 的单向推送通道把每步 running/pass/fail 下发给浏览器端。
          // 必须走专门分支（同 startRecording），不能落到下方通用 fn.apply。
          // 边界校验：null/undefined/缺 steps 直接回明确错误，
          // 不让它流到 runScript 里变成 "failedStepId:undefined" 的静默误提示。
          const args = sanitizeArgs(req.args as unknown[]);
          const script = assertRunnableScript(args[0]);
          // fromStepId 可选（第 2 参）；跨 WS 的 undefined 经 JSON 变 null，统一还原。
          const fromStepId = args[1] ?? undefined;
          if (fromStepId !== undefined && (typeof fromStepId !== 'string' || !fromStepId.trim())) {
            throw new Error('fromStepId 必须是脚本中存在的非空步骤 ID');
          }
          const { kind, includeProgress, plan } = playbackOptions(args[2]);
          // A client can still be parsing a large file while a connection change is in flight.
          // Compare on the server immediately before the runner acquires the session.
          const generation = isObject(args[2]) ? args[2].connectionGeneration : undefined;
          if (kind && generation !== undefined && generation !== connectionGeneration) {
            throw new Error('读取脚本后软件连接已变化，未执行操作');
          }
          // Announce ownership once, before the first shared snapshot. Each
          // connection sees its own role without receiving another client's ID.
          const accepted = (runId: string) => {
            pushEvent('playback-origin', { runId, local: true }, ws);
            pushEvent('playback-origin', { runId, local: false }, undefined, ws);
          };
          const res = method === 'playbackTrace'
            ? await session.playback(script, fromStepId, 'script', 'trace', undefined, accepted)
            : await session.playback(script, fromStepId, kind, includeProgress, plan, accepted);
          send({ id: req.id, ok: true, result: res });
          return;
        }
        // A second client must not mutate the active run's target or inject extra input around the lock.
        if (method === 'query' && (req.args?.[1] === 'visible' || req.args?.[1] === 'exists')) {
          // Only the owner can distinguish a definitive miss from a snapshot-only adapter.
          const result = await runAssertion(adapter, { kind: req.args[1], locator: req.args[0] as Locator });
          send({ id: req.id, ok: true, result });
          return;
        }
        if (method === 'readExpression') {
          session.assertIdle();
          if (!adapter.readExpression) throw new Error('当前适配器不支持只读表达式');
          if (!Array.isArray(req.args) || req.args.length !== 1 || typeof req.args[0] !== 'string') {
            throw new Error('readExpression 需要一个同步表达式');
          }
          const result = await adapter.readExpression(req.args[0]);
          send({ id: req.id, ok: true, result });
          return;
        }
        if (method === 'restoreWindow') {
          session.assertIdle();
          if (!Array.isArray(req.args) || req.args.length !== 1) throw new Error('restoreWindow 需要一个窗口请求');
          const result = await restoreTargetWindow(adapter, req.args[0]);
          send({ id: req.id, ok: true, result });
          return;
        }
        if (method === 'readText' || method === 'readOptions') {
          session.assertIdle();
          if (!Array.isArray(req.args) || req.args.length !== 1) throw new Error(method + ' 需要一个读取请求');
          const result = method === 'readOptions'
            ? await readTargetOptions(adapter, req.args[0])
            : await readTargetText(adapter, req.args[0]);
          send({ id: req.id, ok: true, result });
          return;
        }
        if (method === 'snapshotRegion') {
          session.assertIdle();
          if (!Array.isArray(req.args) || req.args.length !== 2) throw new Error('snapshotRegion 需要目标和区域定位');
          const nodes = await readRegionSnapshot(adapter, req.args[0], req.args[1]);
          send({ id: req.id, ok: true, result: nodes });
          return;
        }
        if (method === 'snapshotTarget') {
          session.assertIdle();
          if (!Array.isArray(req.args) || req.args.length !== 1) throw new Error('snapshotTarget 需要一个目标界面 ID');
          // Other clients can change the shared UI selection outside a legacy adapter's read queue.
          if (!adapter.snapshotTarget) throw new Error('工作台适配器不支持绑定目标读取快照');
          const nodes = await readTargetSnapshot(adapter, req.args[0]);
          send({ id: req.id, ok: true, result: nodes });
          return;
        }
        // An unmarked screenshot is useful for inspection but is not evidence of a step's subject.
        if (method === 'captureStepShot') {
          const shot = req.args?.[0] as StepShot | undefined;
          if (!shot?.highlight || !adapter.captureRunScene) throw new Error('当前服务无法确认步骤高亮，未保存配图');
          const png = await adapter.captureRunScene({ target: shot.target, highlight: shot.highlight }, 'required');
          send({ id: req.id, ok: true, result: serializeBuffers(png) });
          return;
        }
        if (method === 'locateHighlight') {
          const locator = req.args?.[0];
          if (!isObject(locator)) throw new Error('高亮需要定位信息');
          const rect = await adapter.locateVisual(locator, 'highlight');
          send({ id: req.id, ok: true, result: rect });
          return;
        }
        const exclusive = ['click', 'fill', 'select', 'hover', 'selectTarget', 'eval'].includes(method);
        const publicMethods = ['listTargets', 'refreshTargets', 'selectTarget', 'click', 'fill', 'select', 'hover', 'wait', 'eval', 'snapshot', 'query', 'pageText', 'screenshot', 'locateVisual', 'lastRecordingCoverage'];
        if (!publicMethods.includes(method)) throw new Error(`未知方法: ${String(method)}`);
        const fn = (adapter as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
        if (typeof fn !== 'function') {
          send({ id: req.id, ok: false, error: `未知方法: ${String(method)}` });
          return;
        }
        // WS 边界兜底，null 入参还原为 undefined。
        const invoke = () => fn.apply(adapter, sanitizeArgs(req.args as unknown[]));
        const result = exclusive ? await session.runDirect(invoke) : await invoke();
        // 跨进程序列化：Node Buffer 经 JSON.stringify 会变成 {type:'Buffer',data:[...]}，
        // 浏览器无法解码为 PNG。故在桥端（Node 侧）把 Buffer 转 base64 字符串，
        // ws-kernel 端再还原为浏览器可用的 base64，供截图流渲染。
        send({ id: req.id, ok: true, result: serializeBuffers(result) });
      } catch (err) {
        send({ id: req.id, ok: false, error: (err as Error).message });
      }
    });
  });

  return {
    getState: () => session.state,
    getPreview: id => previews.get(id),
    close: () => new Promise<void>((resolve) => {
      previews.clear();
      session.dispose();
      for (const client of clients) client.terminate();
      wss.close(() => resolve());
    }),
    /** 进程内入口：将来 MCP `script.open` = 这一行。工作台导入按钮仍保留。 */
    loadScript: (raw: unknown): Script => {
      session.assertIdle();
      const script = parseLoadScriptArg(raw);
      session.load(script);
      return script;
    },
  };
}

export type { Locator, Script };
