import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import type { InteractionEvent } from '../src/recorder/recorder';
import type { Step } from '../src/types/step';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

const click = (testId: string): InteractionEvent => ({ type: 'click', target: 'main', locator: { testId } });
const archived = [click('add'), click('add')];
const partial = click('unconfirmed');
const fresh = [click('submit')];

type StopRequest = { peer: WebSocket; id: unknown };

function stopReply(peer: WebSocket, request: StopRequest | undefined, data: unknown) {
  if (request?.peer !== peer || request.id == null || typeof data !== 'string') return;
  const frame = JSON.parse(data);
  if (frame.id === request.id && typeof frame.ok === 'boolean') return frame;
}

// 只统计本夹具 HTTP 端口接受的连接，包括重新接入的连接。桥可能在调用适配器前拒绝请求。
function observeRequests(port: number) {
  const starts: WebSocket[] = [];
  const stops: StopRequest[] = [];
  const upgrade = WebSocketServer.prototype.handleUpgrade;
  vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementation(function (
    this: WebSocketServer, request, socket, head, ready,
  ) {
    if (request.socket.localPort !== port || request.url?.split('?')[0] !== '/kernel-ws') {
      return upgrade.call(this, request, socket, head, ready);
    }
    return upgrade.call(this, request, socket, head, (peer, req) => {
      peer.on('message', (data: WebSocket.RawData) => {
        const frame = JSON.parse(data.toString());
        if (frame.method === 'startRecording') starts.push(peer);
        if (frame.method === 'stopRecording') stops.push({ peer, id: frame.id });
      });
      ready(peer, req);
    });
  });
  return { starts, stopRequests: () => stops };
}

async function setup(emitPartial = true) {
  onTestFinished(() => { vi.restoreAllMocks(); });
  const adapter = new PlaywrightCdpAdapter();
  const start = vi.spyOn(adapter, 'startRecording').mockImplementation(() => {});
  const stop = vi.spyOn(adapter, 'stopRecording').mockResolvedValue(structuredClone(archived));
  const server = createServer((req, res) => {
    if (req.url !== '/health') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: bridge.getState().sessionId }));
  });
  const bridge = attachKernelBridge(server, 9222, adapter);
  let session: ReturnType<typeof createLiveSession> | undefined;
  onTestFinished(async () => {
    try { await session?.dispose(); }
    finally {
      try { await bridge.close(); }
      finally { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); }
    }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const workbenchUrl = `http://127.0.0.1:${port}/`;
  function prepareTarget() {
    prepareTransportConnection();
    // 仅允许夹具预置的一次 CDP 连接。发现接口由夹具响应，其余请求只可到本轮工作台。
    vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('本轮未授权额外 CDP 连接'));
    const fixtureFetch = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url !== 'http://127.0.0.1:9222/json' && !url.startsWith(workbenchUrl)) {
        throw new Error('拒绝向夹具之外的目标发出请求');
      }
      return fixtureFetch(input, init);
    });
  }
  prepareTarget();
  const owner = createLiveSession(undefined, { workbenchUrl });
  session = owner;
  const call = (name: string, args = {}) => dispatchTool(name, args, owner);
  const { starts, stopRequests } = observeRequests(port);

  expect((await call('app.connect', { port: 9222 })).ok).toBe(true);
  expect((await call('record.start')).ok).toBe(true);
  expect(await call('record.stop')).toEqual({ ok: true, data: { events: archived } });
  expect(stopRequests()).toHaveLength(1);
  expect(stopRequests()[0].peer).toBe(starts[0]);
  const original = structuredClone(await call('record.get_steps'));
  expect(original).toMatchObject({ ok: true, data: { steps: archived.map(() => ({
    type: 'click', locator: { testId: 'add' }, id: expect.stringMatching(/\S/),
  })) } });
  if (!original.ok) throw new Error(original.error);
  const ids = (original.data as { steps: Step[] }).steps.map(step => step.id);
  expect(new Set(ids).size).toBe(2);

  expect((await call('record.start')).ok).toBe(true);
  expect(starts).toHaveLength(2);
  const record = start.mock.calls[1][0];
  if (!record) throw new Error('第二轮没有订阅操作');
  if (emitPartial) record(structuredClone(partial));
  return { call, original, stop, starts, stopRequests, bridge, prepareTarget };
}

it('Node 默认栈下正常停录保留 16 万次操作，空闲只读归档，下一轮可用短稿替换', async () => {
  // Vitest 工作线程的调用栈可能更大。让独立 Node 走实际 MCP 调度，只回传小摘要。
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  const probe = promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-'], {
    encoding: 'utf8', windowsHide: true, signal: controller.signal,
  });
  probe.child.stdin!.end(`
    import assert from 'node:assert/strict';
    import { dispatchTool } from './src/mcp/dispatch.ts';
    import { createLiveSession } from './src/mcp/session.ts';

    const click = testId => ({ type: 'click', target: 'main', locator: { testId } });
    const session = createLiveSession();
    const transitions = [];
    let captured = [click('add'), click('add')];
    session.adapter.startRecording = () => { transitions.push('start'); };
    session.adapter.stopRecording = async () => {
      transitions.push('stop');
      return structuredClone(captured);
    };
    async function call(name) {
      const result = await dispatchTool(name, {}, session);
      if (!result.ok) throw new Error(name + ' ' + result.error);
      return result.data;
    }

    try {
      await call('record.start');
      assert.deepEqual((await call('record.stop')).events, captured);
      const previous = structuredClone((await call('record.get_steps')).steps);
      assert.deepEqual(previous.map(step => step.locator.testId), ['add', 'add']);
      assert.notEqual(previous[0].id, previous[1].id);

      await call('record.start');
      assert.deepEqual((await call('record.get_steps')).steps, previous);
      const count = 160_000;
      const repeat = [click('add'), click('add'), click('remove')];
      captured = Array.from({ length: count }, (_, index) => {
        if (index === 0) return click('first');
        if (index === count - 1) return {
          type: 'fill', target: 'main', locator: { testId: 'note' }, params: { value: '末次编辑' },
        };
        return index % 1024 === 0 ? click('section-' + index) : repeat[index % repeat.length];
      });
      const lengths = [];
      let recordedIds;
      for (let i = 0; i < 2; ++i) {
        const { events } = await call('record.stop');
        lengths.push(events.length);
        assert.equal(events.length, count);
        assert.deepEqual(events.slice(0, 6), captured.slice(0, 6));
        assert.deepEqual(events.slice(-4), captured.slice(-4));
        assert.equal(events.findIndex((event, index) => event?.type !== captured[index].type
          || event.target !== captured[index].target
          || event.locator?.testId !== captured[index].locator.testId), -1);
        const { steps } = await call('record.get_steps');
        assert.equal(steps.length, count);
        assert.equal(steps.findIndex((step, index) => typeof step?.id !== 'string' || !step.id.trim()
          || step.type !== captured[index].type || step.target !== captured[index].target
          || step.locator?.testId !== captured[index].locator.testId), -1);
        assert.equal(steps.at(-1).params?.value, '末次编辑');
        const ids = steps.map(step => step.id);
        if (i === 0) {
          assert.equal(new Set(ids).size, count);
          recordedIds = ids;
        } else assert.equal(ids.findIndex((id, index) => id !== recordedIds[index]), -1);
        assert.deepEqual(transitions, ['start', 'stop', 'start', 'stop']);
      }

      captured = [click('submit')];
      await call('record.start');
      for (let i = 0; i < 2; ++i) {
        const { events } = await call('record.stop');
        lengths.push(events.length);
        assert.equal(events.length, 1);
        assert.deepEqual(events[0], captured[0]);
      }
      const { steps } = await call('record.get_steps');
      assert.equal(steps.length, 1);
      assert.equal(steps[0].type, 'click');
      assert.equal(steps[0].locator.testId, 'submit');
      assert.deepEqual((await call('record.get_steps')).steps, steps);
      console.log(JSON.stringify({ lengths, transitions }));
    } finally {
      await session.dispose();
    }
  `);
  const { stdout } = await probe;
  expect(JSON.parse(stdout)).toEqual({
    lengths: [160_000, 160_000, 1, 1],
    transitions: ['start', 'stop', 'start', 'stop', 'start', 'stop'],
  });
});

it('确认收尾但未收齐时报告失败，空闲只读上轮完整稿和原步骤 ID，再开录可替换归档', async () => {
  const { call, original, stop, starts, stopRequests, bridge } = await setup();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  stop.mockImplementationOnce(async () => {
    await held;
    throw new Error('最后一批操作无法排空');
  });
  const wire = vi.spyOn(starts[1], 'send');
  const stopping = call('record.stop');
  try {
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(2));
    // 末批还未确认，查询只能读上轮完整稿，不向软件重发停录或交付本轮增量。
    const queried = vi.fn();
    void call('record.get_steps').then(queried, queried);
    await vi.waitFor(() => expect(queried).toHaveBeenCalledWith(original));
    expect(stopRequests()).toHaveLength(2);
  } finally { release(); }
  const failed = await stopping;
  expect.soft(failed).toMatchObject({ ok: false, error: expect.stringMatching(/不完整|RECORDING_INCOMPLETE/i) });
  expect.soft(wire.mock.calls.some(([data]) => {
    const frame = stopReply(starts[1], stopRequests()[1], data);
    return frame?.ok === false && /^RECORDING_INCOMPLETE\b/.test(frame.error);
  })).toBe(true);
  expect(bridge.getState()).toMatchObject({ connected: true, mode: 'idle' });
  expect(stopRequests()).toHaveLength(2);
  expect(stop).toHaveBeenCalledTimes(2);
  expect(await call('record.get_steps')).toEqual(original);
  for (let i = 0; i < 2; ++i) {
    expect.soft(await call('record.stop')).toEqual({ ok: true, data: { events: archived } });
    expect.soft(await call('record.get_steps')).toEqual(original);
  }
  expect.soft(stopRequests()).toHaveLength(2);
  expect.soft(stop).toHaveBeenCalledTimes(2);

  stop.mockResolvedValue(structuredClone(fresh));
  expect((await call('record.start')).ok).toBe(true);
  expect(await call('record.stop')).toEqual({ ok: true, data: { events: fresh } });
  expect(await call('record.get_steps')).toMatchObject({
    ok: true, data: { steps: [{ type: 'click', locator: { testId: 'submit' } }] },
  });
  expect(stopRequests()).toHaveLength(3);
  expect(stop).toHaveBeenCalledTimes(3);
});

it.each([
  { name: 'null', batch: null },
  { name: '首项有效、次项为 null', batch: [partial, null] },
  { name: '仅余装饰角色', batch: [partial, { type: 'click', target: 'main', locator: { role: 'none' } }] },
  { name: '旧端仅余未标精确的超长帮助名称', batch: [partial, { type: 'click', target: 'main', locator: {
    name: 'The editor is not accessible. To enable screen reader optimized mode, use Shift+Alt+F1',
  } }] },
  ...Object.entries({ durationMs: -1, key: null, code: false, assertion: null }).map(([field, value]) => ({
    name: '单条 click 的非法 params.' + field, batch: [{ ...partial, params: { [field]: value } }],
  })),
  { name: '字符串', batch: 'bad batch' },
  { name: '合法空数组', batch: [] },
])('跨服务停录只接受完整的事件数组，核对 $name 和上轮归档', async ({ batch }) => {
  const empty = Array.isArray(batch) && !batch.length;
  const { call, original, stop, starts, stopRequests, bridge } = await setup(!empty);
  const actual = empty ? [] : [partial];
  stop.mockResolvedValueOnce(structuredClone(actual));
  const send = starts[1].send;
  const delivered: unknown[] = [];
  // The service really stops. Only alter the contents of its successful
  // stop reply, after the adapter and bridge have finished their own checks.
  const intercept = vi.spyOn(starts[1], 'send').mockImplementation(function (this: WebSocket, ...args: Parameters<typeof send>) {
    const reply = stopReply(this, stopRequests()[1], args[0]);
    if (reply?.ok === true && Array.isArray(reply.result) && JSON.stringify(reply.result) === JSON.stringify(actual)) {
      delivered.push(reply.result);
      args[0] = JSON.stringify({ ...reply, result: batch });
    }
    return send.apply(this, args);
  });
  const result = await call('record.stop').finally(() => intercept.mockRestore());
  expect(delivered).toEqual([actual]);
  expect(bridge.getState()).toMatchObject({ connected: true, mode: 'idle' });
  if (empty) expect(result).toEqual({ ok: true, data: { events: [] } });
  else {
    expect.soft(result).toMatchObject({ ok: false, error: expect.stringMatching(
      /RECORDING_INCOMPLETE|(?:录制|停录|操作记录|事件|回执)[^。]*(?:不完整|无效|不合法|损坏|未收齐|格式错误|未确认|无法确认)/i,
    ) });
  }
  const expected = empty ? { ok: true, data: { steps: [] } } : original;
  expect.soft(await call('record.get_steps')).toEqual(expected);
  // 空闲停录和步骤查询必须读取同一份完整归档，不能从损坏轮的直播缓存拼回事件。
  expect.soft(await call('record.stop')).toEqual({ ok: true, data: { events: empty ? [] : archived } });
  expect.soft(await call('record.get_steps')).toEqual(expected);
  expect(stopRequests()).toHaveLength(2);
  expect(stop).toHaveBeenCalledTimes(2);

  stop.mockResolvedValueOnce(structuredClone(fresh));
  expect((await call('record.start')).ok).toBe(true);
  expect(await call('record.stop')).toEqual({ ok: true, data: { events: fresh } });
  expect(await call('record.get_steps')).toMatchObject({ ok: true, data: { steps: [fresh[0]] } });
  expect(stopRequests()).toHaveLength(3);
  expect(stop).toHaveBeenCalledTimes(3);
});

const named: InteractionEvent = {
  type: 'click', target: 'main', locator: { name: '打开' + '装配区检测设备复核记录'.repeat(12) + ' A17', textExact: true },
};
const legalParams: Step['params'] = {
  durationMs: 50, key: '保存确认', code: 'document.title', assertion: { kind: 'visible', locator: { testId: 'receipt' } },
};
it.each([
  { name: '只有精确超长业务名称的定位', expected: [partial, named] },
  { name: '单条 click 的合法 params', expected: [{ ...partial, params: legalParams }] },
])('跨服务停录保留$name和完整原稿', async ({ expected }) => {
  const { call, stop, stopRequests } = await setup();
  stop.mockResolvedValueOnce(structuredClone(expected));
  expect(await call('record.stop')).toEqual({ ok: true, data: { events: expected } });
  const archive = structuredClone(await call('record.get_steps'));
  expect(archive).toMatchObject({ ok: true, data: { steps: expected } });
  expect(await call('record.stop')).toEqual({ ok: true, data: { events: expected } });
  expect(await call('record.get_steps')).toEqual(archive);
  expect(stopRequests()).toHaveLength(2);
  expect(stop).toHaveBeenCalledTimes(2);
});

it('服务端已结束但停录回执丢失时，不能用上轮完整稿冒充这次的停录结果', async () => {
  const { call, original, stop, starts, stopRequests } = await setup();
  stop.mockResolvedValue([structuredClone(partial)]);
  let dropped = false;
  const send = starts[1].send;
  vi.spyOn(starts[1], 'send').mockImplementation(function (this: WebSocket, ...args: Parameters<typeof send>) {
    const frame = stopReply(this, stopRequests()[1], args[0]);
    if (frame?.ok === true && frame.result?.[0]?.locator?.testId === 'unconfirmed') {
      dropped = true;
      this.terminate();
      return;
    }
    return send.apply(this, args);
  });
  const failed = await call('record.stop');
  expect(dropped).toBe(true);
  expect.soft(failed).toMatchObject({
    ok: false,
    error: expect.stringMatching(/(?:停录|录制|执行)(?:结果|回执|状态)?(?:尚未确认|未确认|无法确认|不确定)|无法确认(?:本次|本轮)?(?:停录|录制)|未收到(?:本次|本轮)?停录回执/),
  });
  if (!failed.ok) expect(failed.error).not.toMatch(/请求未发出|(?:停录|录制|执行)(?:已|返回)*成功/);
  expectUnknown(failed);
  expect(await call('record.get_steps')).toEqual(original);
  const retry = await call('record.stop');
  expect.soft(retry).toMatchObject({ ok: false, error: expect.stringMatching(/连接(?:不可用|已断开|已改变)|请求未发出|未发送|未重发/) });
  if (!retry.ok) expect(retry.error).not.toMatch(/(?:停录|录制|执行)(?:已|返回)*成功/);
  expectUnknown(retry);
  expect(await call('record.get_steps')).toEqual(original);
  expect(stopRequests()).toHaveLength(2);
  expect(stop).toHaveBeenCalledTimes(2);
});

const incomplete = /RECORDING_INCOMPLETE\b|录制不完整|本轮录制[^。]*未完整/;
const staleReply = /(?:未|没有|不(?:会|予|再|能)?)(?:被|予|写入|更新|覆盖|替换)?(?:归档|存档)|(?:回执|停录|录制|轮次|结果|旧轮|上轮|本轮)[^，。；]*(?:过期|失效|已被替换|已作废|已忽略|被忽略|已丢弃|不再有效|不属于当前)|(?:忽略|丢弃|拒绝)[^，。；]*(?:旧轮|上轮|过期|迟到)的?(?:停录)?回执|RECORDING_(?:STALE|SUPERSEDED|EXPIRED)\b/;
const unconfirmed = /(?:停录|录制|执行|操作|结果|回执|状态)[^，。；]*(?:未确认|无法确认|不能确认|不确定|未知)|(?:无法确认|不能确认|未确认|未收到)[^，。；]*(?:录制|停录|结果|回执|状态)/;
const noRetry = /(?:不|禁止|勿|不要|不可|避免|不得|不能|未)(?:会|自动|自行|主动|继续|再)*(?:重发|重试|重复(?:发送|提交|执行|尝试|停录)|再次(?:发送|提交|执行|尝试|停录))/;
const recommendsRetry = /(?<![不未禁无])(?:请|建议|可以|应当|需要|允许|务必)(?:再|稍后|立即|继续|直接|自动|重新|再次)*(?:重试|重发|重复发送|重新发送|再次发送|再次停录|重新停录|再试(?:一次)?|尝试一次)/;
const definiteFailure = /(?:停录|录制|执行|操作)(?:结果|状态|请求)?(?:已|已经|确定|确认|明确|返回|为)*失败/;
const wrongConclusion = /NOT_OWNER|(?:非|不是|并非|仅|只有)(?:本轮|当前|本次|录制|的)*发起|(?:停录|录制)(?:已|返回)*成功(?!的?(?:回执|消息|响应))/i;

async function recordingInProgress() {
  const h = await setup();
  const { bridge, starts, call, original, stop, stopRequests } = h;
  const connect = vi.mocked(chromium.connectOverCDP);
  const browser = await connect.mock.results[0].value;
  expect(browser.isConnected()).toBe(true);
  expect(bridge.getState()).toMatchObject({ mode: 'recording', connected: true });
  expect(starts).toHaveLength(2);
  const peer = starts[1];

  // 同一条连接上先发通知后发 ping。收到 pong 后才允许模拟下一次断线。
  async function delivered() {
    expect(peer.readyState).toBe(WebSocket.OPEN);
    const pong = vi.fn();
    peer.once('pong', pong);
    peer.ping();
    await vi.waitFor(() => expect(pong).toHaveBeenCalledOnce());
  }
  await delivered();
  async function loseTarget() {
    const sent = vi.spyOn(peer, 'send');
    try {
      await browser.close();
      await vi.waitFor(() => {
        expect(bridge.getState()).toMatchObject({ mode: 'idle', connected: false });
        expect(sent.mock.calls.some(([data]) => {
          const frame = typeof data === 'string' ? JSON.parse(data) : undefined;
          // 录制已释放由桥状态核实。发起连接订阅的视图只需明确发布目标已断开。
          return typeof frame?.event === 'string' && frame.data?.connected === false;
        })).toBe(true);
      });
      await delivered();
    } finally { sent.mockRestore(); }
  }
  async function restart() {
    h.prepareTarget();
    expect((await call('app.connect', { port: 9222 })).ok).toBe(true);
    expect((await call('record.start')).ok).toBe(true);
    expect(starts).toHaveLength(3);
    expect(bridge.getState()).toMatchObject({ mode: 'recording', connected: true });
    expect(await call('record.get_steps')).toEqual(original);
  }
  async function finishNewRound(priorStops: number) {
    const stopped = stop.mock.calls.length;
    expect(stopRequests()).toHaveLength(priorStops);
    expect(bridge.getState()).toMatchObject({ mode: 'recording', connected: true });
    expect(await call('record.get_steps')).toEqual(original);
    stop.mockResolvedValueOnce(structuredClone(fresh));
    expect(await call('record.stop')).toEqual({ ok: true, data: { events: fresh } });
    expect(bridge.getState()).toMatchObject({ mode: 'idle', connected: true });
    const current = structuredClone(await call('record.get_steps'));
    expect(current).toMatchObject({ ok: true, data: { steps: [{ ...fresh[0], id: expect.stringMatching(/\S/) }] } });
    expect(await call('record.stop')).toEqual({ ok: true, data: { events: fresh } });
    expect(await call('record.get_steps')).toEqual(current);
    expect(stopRequests()).toHaveLength(priorStops + 1);
    expect(stopRequests().at(-1)?.peer).toBe(starts[2]);
    expect(stop).toHaveBeenCalledTimes(stopped + 1);
    return current;
  }
  return { ...h, peer, browser, connect, delivered, loseTarget, restart, finishNewRound };
}

function expectUnknown(result: Awaited<ReturnType<typeof dispatchTool>>) {
  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(unconfirmed) });
  if (result.ok) throw new Error('停录回执未知却报告成功');
  expect(result.error).toMatch(noRetry);
  expect(result.error).not.toMatch(recommendsRetry);
  expect(result.error).not.toMatch(definiteFailure);
  expect(result.error).not.toMatch(wrongConclusion);
  expect(result.error).not.toContain('RECORDING_INCOMPLETE');
}

it.each(['受测软件退出', '工作台传输中断', '受测软件退出后工作台传输也中断'])(
  '%s后不重发停录，只有明确的目标断开通知才允许恢复空闲读档', async cause => {
    const { call, original, stop, starts, stopRequests, bridge, peer, browser, connect, loseTarget, restart, finishNewRound } =
      await recordingInProgress();
    const targetLost = cause !== '工作台传输中断';
    if (targetLost) await loseTarget();
    if (cause !== '受测软件退出') {
      peer.terminate();
      await vi.waitFor(() => {
        expect(peer.readyState).toBe(WebSocket.CLOSED);
        expect(bridge.getState()).toMatchObject({ mode: 'idle', connected: !targetLost });
      });
      expect(browser.isConnected()).toBe(!targetLost);
    }
    const stopped = stop.mock.calls.length;
    expect(await call('record.get_steps')).toEqual(original);
    const first = await call('record.stop');
    if (targetLost) {
      expect(first).toMatchObject({ ok: false, error: expect.stringMatching(incomplete) });
      if (!first.ok) expect(first.error).not.toMatch(wrongConclusion);
    } else expectUnknown(first);
    for (let i = 0; i < 2; ++i) {
      expect(await call('record.get_steps')).toEqual(original);
      const next = await call('record.stop');
      if (targetLost) expect(next).toEqual({ ok: true, data: { events: archived } });
      else expectUnknown(next);
    }
    expect(await call('record.get_steps')).toEqual(original);
    expect(stopRequests()).toHaveLength(1);
    expect(stop).toHaveBeenCalledTimes(stopped);
    expect(starts).toHaveLength(2);
    expect(connect).toHaveBeenCalledOnce();
    if (!targetLost) return;
    await restart();
    await finishNewRound(1);
  },
);

// 只截留这一连接上本次 stop 请求的回执。其它请求、事件和目标断开通知实时通过。
function holdStopReply({ peer, stopRequests }: Awaited<ReturnType<typeof recordingInProgress>>) {
  const index = stopRequests().length;
  let release: (() => void) | undefined;
  let captured: { ok: boolean; error?: string; result?: unknown } | undefined;
  const send = peer.send;
  const spy = vi.spyOn(peer, 'send').mockImplementation(function (this: WebSocket, ...args: Parameters<typeof send>) {
    const frame = stopReply(this, stopRequests()[index], args[0]);
    if (frame) {
      captured = frame;
      release = () => send.apply(this, args);
      spy.mockRestore();
      return;
    }
    return send.apply(this, args);
  });
  return {
    async wait() {
      await vi.waitFor(() => expect(captured).toBeDefined());
      return captured!;
    },
    release() {
      const deliver = release;
      release = undefined;
      deliver?.();
    },
  };
}

it.each(['成功', '失败'].flatMap(outcome => [
  { outcome, phase: '开录' }, { outcome, phase: '完成归档' },
]))('同一 MCP 会话重连后，B $phase 后收到 A 的$outcome停录回执，归档和停录权仍正确', async ({ outcome, phase }) => {
  const h = await recordingInProgress();
  const { call, original, stop, stopRequests, loseTarget, restart, finishNewRound } = h;
  if (outcome === '成功') stop.mockResolvedValueOnce([structuredClone(partial)]);
  else stop.mockRejectedValueOnce(new Error('A 的末批无法排空'));
  const held = holdStopReply(h);
  const stopping = call('record.stop');
  const settled = vi.fn();
  void stopping.then(settled, settled);
  let expected: Awaited<ReturnType<typeof call>> = original;
  try {
    const frame = await held.wait();
    if (outcome === '成功') expect(frame).toMatchObject({ ok: true, result: [partial] });
    else expect(frame).toMatchObject({ ok: false, error: expect.stringMatching(/^RECORDING_INCOMPLETE\b/) });
    expect(await call('record.get_steps')).toEqual(original);
    await loseTarget();
    await restart();
    expect(stopRequests()).toHaveLength(2);
    if (phase === '完成归档') expected = await finishNewRound(2);
    // 确认 B 的通知已经送达，A 仍须等待自己的停录回执。
    await h.delivered();
    expect(settled).not.toHaveBeenCalled();
  } finally { held.release(); }
  const old = await stopping;
  await h.delivered();
  expect(settled).toHaveBeenCalledOnce();
  expect(settled).toHaveBeenCalledWith(old);
  if (old.ok) throw new Error('已被新录制替换的回执不能当成本轮停录成功');
  expect(old.error).not.toMatch(wrongConclusion);
  // A 的服务端成功回执也可能被明确判为过期。无需把它描述成排空失败。
  if (!incomplete.test(old.error)) expect(old.error).toMatch(staleReply);
  expect(await call('record.get_steps')).toEqual(expected);
  if (phase === '开录') await finishNewRound(2);
  else {
    expect(h.bridge.getState()).toMatchObject({ mode: 'idle', connected: true });
    expect(await call('record.stop')).toEqual({ ok: true, data: { events: fresh } });
    expect(await call('record.get_steps')).toEqual(expected);
  }
  expect(stopRequests()).toHaveLength(3);
  expect(stop).toHaveBeenCalledTimes(3);
});

it('已发送的停录先超时，之后软件退出也不能将未知回执改成已确认中断或补发停录', async () => {
  const h = await recordingInProgress();
  const { call, original, stop, stopRequests, peer, loseTarget } = h;
  stop.mockResolvedValueOnce([structuredClone(partial)]);
  const held = holdStopReply(h);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const pending = call('record.stop');
    expect(await held.wait()).toMatchObject({ ok: true, result: [partial] });
    await vi.advanceTimersByTimeAsync(600_000);
    const first = await pending;
    expectUnknown(first);
    if (!first.ok) expect(first.error).not.toMatch(/请求未发出|未发送|未派发|未下发/);
  } finally { vi.useRealTimers(); }
  expect(peer.readyState).toBe(WebSocket.OPEN);
  expect(await call('record.get_steps')).toEqual(original);
  await loseTarget();
  for (let i = 0; i < 2; ++i) {
    expectUnknown(await call('record.stop'));
    expect(await call('record.get_steps')).toEqual(original);
  }
  held.release();
  await h.delivered();
  expect(await call('record.get_steps')).toEqual(original);
  expectUnknown(await call('record.stop'));
  expect(await call('record.get_steps')).toEqual(original);
  expect(stopRequests()).toHaveLength(2);
  expect(stop).toHaveBeenCalledTimes(2);
});
