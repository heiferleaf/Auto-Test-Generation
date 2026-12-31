import { EventEmitter } from 'node:events';
import { chromium, type Page } from 'playwright';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { captureReconnectedFrame } from '../src/cdp/reconnected-frame';
import { type GuestScreenshotDocument, WebviewCdpTarget } from '../src/cdp/webview-session';
import { runCli } from '../src/cli';
import { pollObservation } from '../src/util/observation';
import { ContextFixture, gate } from './helpers/independent-default-operation-context';

const timeoutMs = 1000;
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const deadline = /超时|时限|期限|timed?\s*out|deadline/i;
const missingOwner = /宿主|承载|归属|父页|父框架|所属窗口|host|owner|parent frame/i;
function clock() {
  vi.useFakeTimers({ now: 0, toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
}

// The loopback fixture normally announces only its context number. Here B is the
// default world of an out-of-process frame, with the same frame ID as its target.
function guestTransport() {
  const requests: { method: string; objectId?: string; objectGroup?: string }[] = [];
  const send = WebSocket.prototype.send;
  vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, ...args: Parameters<typeof send>) {
    if (typeof args[0] === 'string') {
      const packet = JSON.parse(args[0]);
      if (packet.method === 'Runtime.executionContextCreated' && packet.params.context.id === 7) {
        Object.assign(packet.params.context, { uniqueId: '107.701', origin: 'https://b.fixture.invalid', name: '',
          auxData: { isDefault: true, type: 'default', frameId: 'B' } });
        args[0] = JSON.stringify(packet);
      } else if (packet.id !== undefined && packet.method) {
        requests.push({ method: packet.method, objectId: packet.params?.objectId, objectGroup: packet.params?.objectGroup });
      }
    }
    return send.apply(this, args);
  });
  return requests;
}

it.each([false, true])('独立内嵌页回复跨进程关系，迟到 %s', async late => {
  const f = new ContextFixture();
  const hold = gate();
  onTestFinished(async () => {
    hold.release();
    try { if (vi.isFakeTimers()) await tick(10_001); }
    finally {
      vi.useRealTimers();
      try { await f.stop(); }
      finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
    }
  });
  guestTransport();
  await f.start();
  const browser = await vi.mocked(chromium.connectOverCDP).mock.results[0].value;
  const context = browser.contexts()[0];
  const page = context.pages()[0];
  const observers = {
    attach: vi.spyOn(context, 'newCDPSession'), evaluate: vi.spyOn(page, 'evaluate'),
    evaluateHandle: vi.spyOn(page, 'evaluateHandle'), frames: vi.spyOn(page, 'frames'), main: vi.spyOn(page, 'mainFrame'),
  };
  const counts = () => Object.fromEntries(Object.entries(observers).map(([key, spy]) => [key, spy.mock.calls.length]));
  f.b.reconfigure({ windowTop: f.a.window });
  const guest = f.b.window;
  let inspected = false, held = false;
  Object.defineProperty(guest, 'frameElement', { get() { inspected = true; return null; } });
  const evaluate = guest.eval.bind(guest);
  const answer = (value: unknown) => {
    if (inspected && value === true && !held) { held = true; return hold.wait().then(() => value); }
    return value;
  };
  vi.spyOn(guest, 'eval').mockImplementation((source: unknown) => {
    inspected = false;
    const value = evaluate(source);
    if (typeof value !== 'function') return answer(value);
    return function (this: unknown, ...args: unknown[]) {
      inspected = false;
      return answer(value.apply(this, args));
    };
  });
  const judge = vi.fn(async () => ({ passed: true }));
  const done = vi.fn();
  clock();
  void runCli({ adapter: f.adapter, ctx: { judge: { judge } }, script: {
    schema: 'electron-auto-test/step/v2', app: { name: 'desk' }, steps: [
      { id: 'invoice', source: 'agent', type: 'waitUntil', target: 'B', params: {
        timeoutMs, assertion: { kind: 'visionPrompt', value: 'Is the invoice ready?' },
      } },
      { id: 'post', source: 'agent', type: 'eval', target: 'A', params: { code: 'document.getElementById("manage").click()' } },
    ],
  } }).then(result => done('fulfilled', result), error => done('rejected', error));
  // Let the owned loopback transport exchange its packets while the observation clock remains stopped.
  for (let i = 0; i < 64 && !held && !done.mock.calls.length; i++) await tick(0);
  expect(held, JSON.stringify([f.trace.map(t => t.operation), done.mock.calls])).toBe(true);
  await tick(timeoutMs - 1);
  expect(done).not.toHaveBeenCalled();
  const before = counts();
  if (late) {
    await tick(1);
    expect(done).toHaveBeenCalledWith('fulfilled', expect.objectContaining({ ok: false, failedStepId: 'invoice',
      error: expect.stringMatching(deadline) }));
  }
  hold.release();
  for (let i = 0; i < 32; i++) await tick(0);
  await tick(10_001);
  const after = counts();
  expect(done).toHaveBeenCalledOnce();
  expect(done).toHaveBeenCalledWith('fulfilled', expect.objectContaining({ ok: false, failedStepId: 'invoice',
    error: expect.stringMatching(late ? deadline : missingOwner) }));
  if (!late) expect(done.mock.calls[0][1].error).not.toMatch(deadline);
  expect(judge).not.toHaveBeenCalled();
  expect(f.counts()).toEqual({ A: 0, B: 0 });
  if (late) expect(after).toEqual(before);
  else expect(after).not.toEqual(before);
});

it('观察等待已过期，禁止业务读取，但仍在原文档取消观察再释放引用', async () => {
  const f = new ContextFixture();
  const hold = gate();
  const requests = guestTransport();
  let guest: WebviewCdpTarget | undefined;
  onTestFinished(async () => {
    hold.release();
    try { if (vi.isFakeTimers()) await tick(10_001); }
    finally {
      vi.useRealTimers();
      try { guest?.dispose(); await f.stop(); }
      finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
    }
  });
  await f.start();
  const targets = await (await fetch('http://127.0.0.1:39441/json')).json() as { id: string; webSocketDebuggerUrl?: string }[];
  const url = targets.find(target => target.id === 'B')?.webSocketDebuggerUrl;
  expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/B$/);
  const frame = new WebviewCdpTarget('B', url!);
  guest = frame;
  const doc = await frame.pinScreenshotDocument();
  expect(doc.world.auxData?.frameId).toBe('B');
  const group = requests.filter(request => request.method === 'Runtime.evaluate').at(-1)?.objectGroup;
  const titleOf = 'evidence => document.title';
  expect(await frame.evaluateInDocument(doc, titleOf, 'subject')).toBe('B');
  requests.length = 0;
  const expired = new Error('invoice observation expired');
  const done = vi.fn(), cleaned = vi.fn(), read = vi.fn();
  let beforeAbort = -1;
  clock();
  // Delay the observation inside the polling context. A finally outside the
  // read would lose its expired context and could conceal a blocked abort.
  void pollObservation(timeoutMs, async () => {
    await hold.wait();
    try {
      const title = await frame.evaluateInDocument(doc, titleOf, 'subject');
      read(title);
      return { passed: true };
    } finally {
      beforeAbort = requests.length;
      try { await frame.cancelScreenshotObservation(doc); }
      finally { await doc.release(); cleaned(); }
    }
  }, () => expired).then(() => done('fulfilled'), error => done('rejected', error));
  await tick(timeoutMs - 1);
  expect(done).not.toHaveBeenCalled();
  await tick(1);
  expect(done).toHaveBeenCalledWith('rejected', expired);
  hold.release();
  for (let i = 0; i < 64 && !cleaned.mock.calls.length; i++) await tick(0);
  expect(cleaned).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  expect(beforeAbort).toBe(0);
  expect(requests[0], JSON.stringify({ original: doc.objectId, requests })).toMatchObject({
    method: 'Runtime.callFunctionOn', objectId: doc.objectId,
  });
  const releases = requests.slice(1);
  expect(releases.every(({ method }) => method === 'Runtime.releaseObject' || method === 'Runtime.releaseObjectGroup')).toBe(true);
  expect(releases.some(request => request.method === 'Runtime.releaseObject'
    ? request.objectId === doc.objectId : !!group && request.objectGroup === group)).toBe(true);
  expect(done).toHaveBeenCalledOnce();
});

it.each([false, true])('重连查询宿主，调试会话迟到 %s', async late => {
  const hold = gate();
  const expired = new Error('invoice not confirmed');
  const done = vi.fn();
  const requests: string[] = [];
  const detach = vi.fn(async () => {});
  const attach = vi.fn(async () => {
    await hold.wait();
    return Object.assign(new EventEmitter(), {
      send: async (method: string) => {
        requests.push(method);
        throw new Error('Unrelated host refused to supply ' + method);
      }, detach,
    });
  });
  const main = { parentFrame: () => null };
  const page = {
    isClosed: () => false, context: () => ({ newCDPSession: attach }),
    mainFrame: () => main, frames: () => [main], url: () => 'https://other.test/',
  } as unknown as Page;
  const guest = {} as WebviewCdpTarget;
  const doc = { world: { auxData: { frameId: 'invoice' } } } as GuestScreenshotDocument;
  clock();
  try {
    void pollObservation(timeoutMs, async () => {
      await captureReconnectedFrame([page], 'invoice', guest, doc, {}, 5000);
      return { passed: true };
    }, () => expired).then(() => done('fulfilled'), error => done('rejected', error));
    await tick(timeoutMs - 1);
    expect(attach, String(done.mock.calls[0]?.[1])).toHaveBeenCalledOnce();
    expect(done).not.toHaveBeenCalled();
    if (late) {
      await tick(1);
      expect(done).toHaveBeenCalledWith('rejected', expired);
    }
    hold.release();
    await tick(10_001);
    expect(done).toHaveBeenCalledOnce();
    expect(done).toHaveBeenCalledWith('rejected', expect.any(Error));
    const failure = done.mock.calls[0][1] as Error;
    if (late) expect(failure).toBe(expired);
    else {
      expect(failure).not.toBe(expired);
      expect(failure.message).toMatch(missingOwner);
      expect(failure.message).not.toMatch(deadline);
    }
    expect(detach).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    if (late) expect(requests).toEqual([]);
    else expect(requests.length).toBeGreaterThan(0);
  } finally {
    hold.release();
    try { await tick(10_001); } finally { vi.useRealTimers(); }
  }
});
