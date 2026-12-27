import { execFile } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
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

async function setup(emitPartial = true) {
  onTestFinished(() => { vi.restoreAllMocks(); });
  prepareTransportConnection();
  const adapter = new PlaywrightCdpAdapter();
  const start = vi.spyOn(adapter, 'startRecording').mockImplementation(() => {});
  const stop = vi.spyOn(adapter, 'stopRecording').mockResolvedValue(archived);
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
  const owner = createLiveSession(undefined, { workbenchUrl: `http://127.0.0.1:${port}/` });
  session = owner;
  const call = (name: string, args = {}) => dispatchTool(name, args, owner);
  // 在接收端计数。桥可能在转到适配器前就拒绝空闲请求，只数适配器调用会漏掉重发。
  const wire = vi.spyOn(WebSocket.prototype as EventEmitter, 'emit');
  const stopRequests = () => wire.mock.calls.filter(([event, data]) =>
    event === 'message' && JSON.parse(String(data)).method === 'stopRecording');

  expect((await call('app.connect', { port: 9222 })).ok).toBe(true);
  expect((await call('record.start')).ok).toBe(true);
  expect(await call('record.stop')).toEqual({ ok: true, data: { events: archived } });
  expect(stopRequests()).toHaveLength(1);
  const original = structuredClone(await call('record.get_steps'));
  expect(original).toMatchObject({ ok: true, data: { steps: archived.map(() => ({
    type: 'click', locator: { testId: 'add' }, id: expect.stringMatching(/\S/),
  })) } });
  if (!original.ok) throw new Error(original.error);
  const ids = (original.data as { steps: Step[] }).steps.map(step => step.id);
  expect(new Set(ids).size).toBe(2);

  expect((await call('record.start')).ok).toBe(true);
  const record = start.mock.calls[1][0];
  if (!record) throw new Error('第二轮没有订阅操作');
  if (emitPartial) record(partial);
  return { call, original, stop, stopRequests, bridge };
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
      for (let i = 0; i < 2; ++i) {
        const { events } = await call('record.stop');
        lengths.push(events.length);
        assert.equal(events.length, count);
        assert.deepEqual(events.slice(0, 6), captured.slice(0, 6));
        assert.deepEqual(events.slice(-4), captured.slice(-4));
        assert.equal(events.findIndex((event, index) => event?.type !== captured[index].type
          || event.target !== captured[index].target
          || event.locator?.testId !== captured[index].locator.testId), -1);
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
  const { call, original, stop, stopRequests, bridge } = await setup();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  stop.mockImplementationOnce(async () => {
    await held;
    throw new Error('最后一批操作无法排空');
  });
  const wire = vi.spyOn(WebSocket.prototype, 'send');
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
    if (typeof data !== 'string') return false;
    const frame = JSON.parse(data);
    return frame.ok === false && /^RECORDING_INCOMPLETE\b/.test(frame.error);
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

  stop.mockResolvedValue(fresh);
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
  const { call, original, stop, stopRequests, bridge } = await setup(!empty);
  const actual = empty ? [] : [partial];
  stop.mockResolvedValueOnce(actual);
  const send = WebSocket.prototype.send;
  const delivered: unknown[] = [];
  // The service really stops. Only alter the contents of its successful
  // stop reply, after the adapter and bridge have finished their own checks.
  const intercept = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, ...args: Parameters<typeof send>) {
    const reply = typeof args[0] === 'string' ? JSON.parse(args[0]) : undefined;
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

  stop.mockResolvedValueOnce(fresh);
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
  const archive = await call('record.get_steps');
  expect(archive).toMatchObject({ ok: true, data: { steps: expected } });
  expect(await call('record.stop')).toEqual({ ok: true, data: { events: expected } });
  expect(await call('record.get_steps')).toEqual(archive);
  expect(stopRequests()).toHaveLength(2);
  expect(stop).toHaveBeenCalledTimes(2);
});

it('服务端已结束但停录回执丢失时，不能用上轮完整稿冒充这次的停录结果', async () => {
  const { call, original, stop, stopRequests } = await setup();
  stop.mockResolvedValue([partial]);
  let dropped = false;
  const send = WebSocket.prototype.send;
  vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, ...args: Parameters<typeof send>) {
    const frame = typeof args[0] === 'string' ? JSON.parse(args[0]) : undefined;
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
  expect(await call('record.get_steps')).toEqual(original);
  const retry = await call('record.stop');
  expect.soft(retry).toMatchObject({ ok: false, error: expect.stringMatching(/连接(?:不可用|已断开|已改变)|请求未发出|未发送|未重发/) });
  if (!retry.ok) expect(retry.error).not.toMatch(/(?:停录|录制|执行)(?:已|返回)*成功/);
  expect(await call('record.get_steps')).toEqual(original);
  expect(stopRequests()).toHaveLength(2);
  expect(stop).toHaveBeenCalledTimes(2);
});
