import { EventEmitter, once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { WebviewCdpTarget } from '../src/cdp/webview-session';
import { JSDOM } from './helpers/dom';

type Packet = { id: number; method: string; params: Record<string, unknown> };
type Observation<T> = { state: 'pending' | 'fulfilled' | 'rejected'; value?: T; error?: unknown; settlements: number };

// The oracle observes the public promise immediately, so red tests do not create unhandled rejections.
function observe<T>(promise: Promise<T>): Observation<T> {
  const result: Observation<T> = { state: 'pending', settlements: 0 };
  void promise.then(
    (value) => { result.state = 'fulfilled'; result.value = value; result.settlements++; },
    (error) => { result.state = 'rejected'; result.error = error; result.settlements++; },
  );
  return result;
}

async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

function errorText(result: Observation<unknown>) {
  return result.error instanceof Error ? result.error.message : String(result.error);
}

const unknownResult = /结果未确认|结果不确定|outcome.{0,16}(unknown|uncertain)|result.{0,16}(unknown|unconfirmed)/i;
const partialOperation = /部分|partial|整体.*未确认|overall.*(unknown|uncertain)|按下.*确认|press.*(confirmed|completed)|已清空|清空.*确认|clear.*(confirmed|completed)|已聚焦|聚焦.*确认|focus.*(confirmed|completed)/i;

// This socket models documented ws readyState/send/error behavior, with explicit controls for races.
class ControlledWs extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  attempts: Packet[] = [];
  sent: Packet[] = [];
  closeCalls = 0;
  terminateCalls = 0;
  hold: (packet: Packet) => boolean = () => false;
  failure: 'throw' | 'callback' | undefined;
  callbackFailure?: (error?: Error) => void;

  constructor() {
    super();
    // A test-owned listener lets us emit another error after terminal cleanup without EventEmitter throwing.
    this.on('error', () => undefined);
  }

  send(raw: string, optionsOrCallback?: unknown, callbackArg?: (error?: Error) => void) {
    const packet = JSON.parse(raw) as Packet;
    this.attempts.push(packet);
    const callback = typeof optionsOrCallback === 'function'
      ? optionsOrCallback as (error?: Error) => void
      : callbackArg;
    if (this.readyState !== WebSocket.OPEN) throw new Error('fixture: socket is not open');
    if (this.failure === 'throw' && packet.method.startsWith('Input.')) throw new Error('fixture: synchronous write failure');
    if (this.failure === 'callback' && packet.method.startsWith('Input.')) {
      this.callbackFailure = callback;
      queueMicrotask(() => callback?.(new Error('fixture: asynchronous write failure')));
      return;
    }
    this.sent.push(packet);
    queueMicrotask(() => callback?.());
    if (!this.hold(packet)) queueMicrotask(() => this.reply(packet, { result: { type: 'string', value: 'ok' } }));
  }

  open() { this.readyState = WebSocket.OPEN; this.emit('open'); }
  reply(packet: Packet, result: unknown = {}) { this.push({ id: packet.id, result }); }
  push(message: unknown) { this.emit('message', Buffer.from(JSON.stringify(message))); }
  remoteClose() { this.readyState = WebSocket.CLOSED; this.emit('close', 1006, Buffer.alloc(0)); }
  close() { this.closeCalls++; this.remoteClose(); }
  terminate() { this.terminateCalls++; this.remoteClose(); }
}

const targets: WebviewCdpTarget[] = [];
const controlledUrl = 'ws://fixture/a14';

function controlled() {
  const ws = new ControlledWs();
  class SocketConstructor { constructor() { return ws; } }
  const target = new WebviewCdpTarget('a14-controlled', controlledUrl, SocketConstructor as unknown as new (url: string, opts?: any) => WebSocket);
  targets.push(target);
  return { target, ws };
}

function inputPackets(ws: ControlledWs) { return ws.sent.filter((packet) => packet.method.startsWith('Input.')); }
function context(ws: ControlledWs, id: number, isDefault = false) {
  ws.push({ method: 'Runtime.executionContextCreated', params: { context: { id, auxData: { isDefault } } } });
}

describe('A14 independent webview CDP lifecycle contract (controlled WS)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(async () => {
    for (const target of targets.splice(0)) target.dispose();
    await flush();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  async function pendingEnable() {
    const { target, ws } = controlled();
    ws.hold = (packet) => packet.method === 'Runtime.enable';
    const read = observe(target.evaluate('document.title'));
    ws.open();
    await flush();
    const enables = ws.sent.filter((packet) => packet.method === 'Runtime.enable');
    expect(enables).toHaveLength(1);
    return { target, ws, read, enable: enables[0] };
  }

  function businessAttempts(ws: ControlledWs) {
    return ws.attempts.map((packet) => packet.method)
      .filter((method) => method !== 'Runtime.enable' && method !== 'Runtime.runIfWaitingForDebugger');
  }

  it('Runtime.enable must succeed before an early execution context can receive a business query', async () => {
    const { target, ws, read, enable } = await pendingEnable();
    context(ws, 7);
    await flush();
    expect.soft(businessAttempts(ws)).toEqual([]);
    expect.soft(read.state).toBe('pending');
    ws.reply(enable);
    await flush();
    expect(read).toMatchObject({ state: 'fulfilled', value: 'ok', settlements: 1 });
    expect(ws.sent.filter((packet) => packet.method === 'Runtime.evaluate'))
      .toMatchObject([{ params: { contextId: 7, expression: 'document.title' } }]);
    expect(target.canReuse(controlledUrl)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['rejection', 'timeout'])('Runtime.enable %s reaches waiting readers and retires the connection', async (failure) => {
    const { target, ws, read, enable } = await pendingEnable();
    const screenshot = observe(target.screenshotContext());
    await flush();
    expect([read.state, screenshot.state]).toEqual(['pending', 'pending']);
    if (failure === 'rejection') {
      ws.push({ id: enable.id, error: { code: -32000, message: 'fixture: runtime access denied' } });
      await flush();
    } else {
      await vi.runAllTimersAsync();
    }
    for (const [name, reader] of Object.entries({ read, screenshot })) {
      expect.soft(reader.state, name).toBe('rejected');
      const reason = errorText(reader);
      if (failure === 'rejection') {
        expect.soft(reason, name).toContain('fixture: runtime access denied');
      } else {
        expect.soft(reason, name).toMatch(/Runtime\.enable/i);
        expect.soft(reason, name).toMatch(/timed?\s*out|超时/i);
      }
      expect.soft(reason, name).not.toMatch(unknownResult);
    }
    expect.soft(target.canReuse(controlledUrl)).toBe(false);
    expect.soft(ws.readyState).toBe(WebSocket.CLOSED);
    expect.soft(ws.closeCalls + ws.terminateCalls).toBe(1);
    for (const event of ['message', 'open', 'close']) expect.soft(ws.listenerCount(event), event).toBe(0);
    expect.soft(vi.getTimerCount()).toBe(0);

    // Late replies must not restore the connection or release either reader into the guest.
    ws.reply(enable);
    context(ws, 99);
    await flush();
    expect.soft(target.canReuse(controlledUrl)).toBe(false);
    expect.soft(target.listContexts()).toEqual([]);
    expect.soft([read.settlements, screenshot.settlements]).toEqual([1, 1]);
    expect.soft(ws.attempts.filter((packet) => packet.method === 'Runtime.enable')).toHaveLength(1);
    expect.soft(businessAttempts(ws)).toEqual([]);
    expect.soft(vi.getTimerCount()).toBe(0);
  });

  it('waits for open before sending, then sends each click phase exactly once', async () => {
    const { target, ws } = controlled();
    const result = observe(target.mouseClick(10, 20));
    await flush();
    expect(ws.attempts, 'no request can be attempted on CONNECTING socket').toEqual([]);
    expect(result.state).toBe('pending');
    ws.open();
    await flush();
    expect(result.state).toBe('fulfilled');
    expect(inputPackets(ws).map((packet) => packet.params.type)).toEqual(['mousePressed', 'mouseReleased']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a never-opened connection and never dispatches the waiting input', async () => {
    const { target, ws } = controlled();
    const result = observe(target.mouseClick(10, 20));
    await flush();
    expect(result.state, 'connection wait must not fail early by trying send').toBe('pending');
    await vi.runAllTimersAsync();
    expect(result.state, 'finite connection deadline must settle the call').toBe('rejected');
    expect(errorText(result)).toMatch(/connect|连接|timeout|超时/i);
    expect(errorText(result), 'nothing was sent, so no outcome uncertainty may be implied').not.toMatch(unknownResult);
    expect(ws.attempts).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('close before open rejects the waiter immediately and a late open cannot send it', async () => {
    const { target, ws } = controlled();
    const result = observe(target.mouseClick(10, 20));
    await flush();
    ws.remoteClose();
    await flush();
    expect(result.state).toBe('rejected');
    expect(errorText(result)).toMatch(/clos|关闭|断开|连接/i);
    expect(errorText(result)).not.toMatch(unknownResult);
    ws.open();
    await flush();
    expect(ws.attempts).toEqual([]);
    expect(result.settlements).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a sent input closed without response is unconfirmed, never retried and never released', async () => {
    const { target, ws } = controlled();
    ws.open();
    ws.hold = (packet) => packet.method.startsWith('Input.');
    const result = observe(target.mouseClick(10, 20));
    await flush();
    expect(inputPackets(ws)).toHaveLength(1);
    const pressed = inputPackets(ws)[0];
    ws.remoteClose();
    await flush();
    expect(result.state).toBe('rejected');
    expect(errorText(result)).toMatch(unknownResult);
    ws.reply(pressed);
    ws.emit('error', new Error('fixture: late socket error'));
    await vi.runAllTimersAsync();
    expect(result.settlements).toBe(1);
    expect(inputPackets(ws).map((packet) => packet.params.type)).toEqual(['mousePressed']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('socket error rejects every in-flight request once even when no close event follows', async () => {
    const { target, ws } = controlled();
    ws.open();
    ws.hold = (packet) => packet.method === 'Runtime.evaluate' || packet.method.startsWith('Input.');
    const input = observe(target.mouseClick(10, 20));
    const read = observe(target.evaluate('1 + 1', 7));
    await flush();
    ws.emit('error', new Error('fixture: transport failed'));
    await flush();
    expect(input.state).toBe('rejected');
    expect(read.state).toBe('rejected');
    expect(errorText(input)).toMatch(unknownResult);
    expect(errorText(input)).toMatch(/fixture: transport failed/);
    ws.remoteClose();
    await vi.runAllTimersAsync();
    expect(input.settlements).toBe(1);
    expect(read.settlements).toBe(1);
    expect(inputPackets(ws)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a synchronous send throw rejects once, keeps the reason and clears the request timer', async () => {
    const { target, ws } = controlled();
    ws.open();
    await flush();
    ws.failure = 'throw';
    const result = observe(target.mouseClick(10, 20));
    await flush();
    expect(result.state).toBe('rejected');
    expect(errorText(result)).toMatch(/fixture: synchronous write failure/);
    expect(ws.attempts.filter((packet) => packet.method.startsWith('Input.'))).toHaveLength(1);
    expect(inputPackets(ws)).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    ws.reply(ws.attempts.at(-1)!);
    await vi.runAllTimersAsync();
    expect(result.settlements).toBe(1);
    expect(inputPackets(ws)).toHaveLength(0);
  });

  it('a send callback error settles immediately without a close event or resend', async () => {
    const { target, ws } = controlled();
    ws.open();
    await flush();
    ws.failure = 'callback';
    const result = observe(target.mouseClick(10, 20));
    await flush();
    expect(result.state, 'write callback error must not wait for request timeout').toBe('rejected');
    expect(errorText(result)).toMatch(/fixture: asynchronous write failure/);
    expect(ws.attempts.filter((packet) => packet.method.startsWith('Input.'))).toHaveLength(1);
    ws.callbackFailure?.(new Error('fixture: duplicate callback'));
    ws.reply(ws.attempts.at(-1)!);
    await vi.runAllTimersAsync();
    expect(result.settlements).toBe(1);
    expect(inputPackets(ws)).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a missing response expires, reports uncertainty and ignores its late success response', async () => {
    const { target, ws } = controlled();
    ws.open();
    ws.hold = (packet) => packet.method.startsWith('Input.');
    const result = observe(target.mouseClick(10, 20));
    await flush();
    const pressed = inputPackets(ws)[0];
    expect(pressed).toBeDefined();
    await vi.runAllTimersAsync();
    expect(result.state, 'request deadline must settle a silent CDP peer').toBe('rejected');
    expect(errorText(result)).toMatch(unknownResult);
    expect(errorText(result)).toMatch(/timeout|超时/i);
    ws.reply(pressed);
    await flush();
    expect(result.settlements).toBe(1);
    expect(inputPackets(ws)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a definite CDP error keeps its reason, prevents the next click phase and cancels its timer', async () => {
    const { target, ws } = controlled();
    ws.open();
    ws.hold = (packet) => packet.method.startsWith('Input.');
    const result = observe(target.mouseClick(10, 20));
    await flush();
    const pressed = inputPackets(ws)[0];
    ws.push({ id: pressed.id, error: { code: -32000, message: 'fixture: input forbidden', data: 'blocked' } });
    await flush();
    expect(result.state).toBe('rejected');
    expect(errorText(result)).toMatch(/fixture: input forbidden/);
    expect(vi.getTimerCount()).toBe(0);
    ws.reply(pressed);
    await vi.runAllTimersAsync();
    expect(result.settlements).toBe(1);
    expect(inputPackets(ws)).toHaveLength(1);
  });

  it('an acknowledged press followed by close before release reports a partially dispatched click', async () => {
    const { target, ws } = controlled();
    ws.open();
    ws.hold = (packet) => packet.method.startsWith('Input.');
    const result = observe(target.mouseClick(10, 20));
    await flush();
    const pressed = inputPackets(ws)[0];
    expect(pressed.params.type).toBe('mousePressed');
    ws.reply(pressed);
    // Both events arrive before the promise continuation can begin the next request.
    ws.remoteClose();
    await flush();
    expect(result.state).toBe('rejected');
    expect(errorText(result), 'whole click must disclose the already dispatched press').toMatch(partialOperation);
    expect(inputPackets(ws).map((packet) => packet.params.type)).toEqual(['mousePressed']);
    expect(ws.attempts.filter((packet) => packet.method.startsWith('Input.'))).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports an unknown fill result when the renderer edits once and its reply is lost', async () => {
    const { target, ws } = controlled();
    const { window } = new JSDOM('<div contenteditable="true" data-testid="editor">previous content</div>', { runScripts: 'outside-only' });
    const editor = window.document.querySelector('[data-testid="editor"]')!;
    Object.defineProperties(editor, {
      isContentEditable: { value: true },
      innerText: { get: () => editor.textContent },
      getBoundingClientRect: { value: () => new window.DOMRect(0, 0, 120, 32) },
    });
    const values: (string | null)[] = [];
    editor.addEventListener('input', () => values.push(editor.textContent));
    window.document.execCommand = (command, _ui, value) => {
      const range = window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0) : undefined;
      if (command !== 'insertText' || !range || !editor.contains(range.commonAncestorContainer)) return false;
      range.deleteContents();
      range.insertNode(window.document.createTextNode(value ?? ''));
      editor.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
      return true;
    };
    try {
      ws.open();
      context(ws, 7);
      let attemptsAtLoss: number | undefined;
      ws.hold = packet => {
        if (packet.method !== 'Runtime.evaluate') return packet.method.startsWith('Input.');
        queueMicrotask(async () => {
          let value: unknown;
          try { value = await window.eval(String(packet.params.expression)); }
          catch (error) { ws.reply(packet, { exceptionDetails: { text: String(error) } }); return; }
          if (values.length) {
            // The renderer has delivered a business event. Drop the response before the caller sees success.
            attemptsAtLoss = ws.attempts.length;
            ws.remoteClose();
          } else {
            ws.reply(packet, { result: { type: typeof value, value } });
          }
        });
        return true;
      };
      const result = observe(target.fill('[data-testid="editor"]', 'replacement'));
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(values).toEqual(['replacement']);
      expect.soft(editor.textContent).toBe('replacement');
      expect.soft(result.state).toBe('rejected');
      expect.soft(errorText(result)).toMatch(unknownResult);
      expect(attemptsAtLoss).toBeDefined();
      expect(ws.attempts).toHaveLength(attemptsAtLoss!);
      expect(vi.getTimerCount()).toBe(0);
    } finally { window.close(); }
  });

  it('disposed pending inputs fail immediately and all future calls reject without attempting send', async () => {
    const { target, ws } = controlled();
    ws.open();
    ws.hold = (packet) => packet.method.startsWith('Input.');
    const pending = observe(target.mouseClick(10, 20));
    await flush();
    target.dispose();
    await flush();
    expect(pending.state).toBe('rejected');
    expect(errorText(pending)).toMatch(unknownResult);
    const attempts = ws.attempts.length;
    const next = observe(target.mouseClick(30, 40));
    await flush();
    expect(next.state).toBe('rejected');
    expect(ws.attempts).toHaveLength(attempts);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('close interrupts no-context waits immediately and forbids cache resurrection by late events', async () => {
    const { target, ws } = controlled();
    ws.open();
    const pending = observe(target.evaluate('document.title'));
    await flush();
    ws.remoteClose();
    await flush();
    expect(pending.state, 'no fake time advance is needed after close').toBe('rejected');
    context(ws, 99);
    await flush();
    expect(target.listContexts()).toEqual([]);
    expect(ws.sent.filter((packet) => packet.method === 'Runtime.evaluate')).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('executionContextDestroyed uses executionContextId and invalidates the selected UI context', async () => {
    const { target, ws } = controlled();
    ws.open();
    context(ws, 1, true);
    context(ws, 7);
    expect(await target.findUiContext()).toBe(7);
    ws.push({ method: 'Runtime.executionContextDestroyed', params: { executionContextId: 7, executionContextUniqueId: 'retired-7' } });
    expect(target.listContexts().map((entry) => entry.id)).toEqual([1]);
    expect(await target.findUiContext()).toBe(1);
    expect(await target.evaluate('document.title')).toBe('ok');
    expect(ws.sent.filter((packet) => packet.method === 'Runtime.evaluate').map((packet) => packet.params.contextId)).toEqual([1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('executionContextsCleared removes every context and next evaluation uses only a new context', async () => {
    const { target, ws } = controlled();
    ws.open();
    context(ws, 1, true);
    context(ws, 7);
    expect(await target.findUiContext()).toBe(7);
    ws.push({ method: 'Runtime.executionContextsCleared', params: {} });
    expect(target.listContexts()).toEqual([]);
    context(ws, 9);
    expect(await target.findUiContext()).toBe(9);
    expect(await target.evaluate('document.title')).toBe('ok');
    expect(ws.sent.filter((packet) => packet.method === 'Runtime.evaluate').map((packet) => packet.params.contextId)).toEqual([9]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('snapshot propagates a definite CDP failure instead of claiming an empty page', async () => {
    const { target, ws } = controlled();
    ws.open();
    context(ws, 7);
    ws.hold = (packet) => packet.method === 'Runtime.evaluate';
    const result = observe(target.snapshot());
    await flush();
    const query = ws.sent.find((packet) => packet.method === 'Runtime.evaluate')!;
    ws.push({ id: query.id, error: { code: -32000, message: 'fixture: snapshot unavailable' } });
    await flush();
    expect(result.state).toBe('rejected');
    expect(errorText(result)).toMatch(/fixture: snapshot unavailable/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('snapshot with no execution context fails after a bounded wait instead of an empty success', async () => {
    const { target, ws } = controlled();
    ws.open();
    const result = observe(target.snapshot());
    await vi.runAllTimersAsync();
    expect(result.state).toBe('rejected');
    expect(errorText(result)).toMatch(/context|上下文/i);
    expect(ws.sent.filter((packet) => packet.method === 'Runtime.evaluate')).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a genuinely successful empty snapshot remains an empty success', async () => {
    const { target, ws } = controlled();
    ws.open();
    context(ws, 7);
    ws.hold = (packet) => packet.method === 'Runtime.evaluate';
    const result = observe(target.snapshot());
    await flush();
    const query = ws.sent.find((packet) => packet.method === 'Runtime.evaluate')!;
    ws.reply(query, { result: { type: 'object', value: [] } });
    await flush();
    expect(result.state).toBe('fulfilled');
    expect(result.value).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('remote close rejects a new call without touching send even if the socket later says OPEN', async () => {
    const { target, ws } = controlled();
    ws.open();
    await flush();
    ws.remoteClose();
    const attempts = ws.attempts.length;
    ws.readyState = WebSocket.OPEN;
    const result = observe(target.mouseClick(10, 20));
    await flush();
    expect(result.state).toBe('rejected');
    expect(ws.attempts).toHaveLength(attempts);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a completed response is stable under duplicate responses and a later socket error', async () => {
    const { target, ws } = controlled();
    ws.open();
    const result = observe(target.mouseClick(10, 20));
    await flush();
    expect(result.state).toBe('fulfilled');
    for (const packet of inputPackets(ws)) ws.reply(packet);
    ws.emit('error', new Error('fixture: failed after response'));
    await vi.runAllTimersAsync();
    expect(result.state).toBe('fulfilled');
    expect(result.settlements).toBe(1);
    expect(inputPackets(ws)).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('terminal cleanup removes owned message/open/close listeners and leaves no timers', async () => {
    const { target, ws } = controlled();
    ws.open();
    await flush();
    target.dispose();
    await flush();
    expect(ws.listenerCount('message')).toBe(0);
    expect(ws.listenerCount('open')).toBe(0);
    expect(ws.listenerCount('close')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

async function realPeer(onRequest: (packet: Packet, peer: WebSocket) => void) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (typeof address === 'string' || !address) throw new Error('fixture requires local TCP address');
  const packets: Packet[] = [];
  let connectionReady!: () => void;
  const ready = new Promise<void>((resolve) => { connectionReady = resolve; });
  server.on('connection', (peer) => {
    peer.on('error', () => undefined);
    peer.on('message', (raw) => {
      const packet = JSON.parse(raw.toString()) as Packet;
      packets.push(packet);
      if (packet.method === 'Runtime.enable' || packet.method === 'Runtime.runIfWaitingForDebugger') {
        peer.send(JSON.stringify({ id: packet.id, result: {} }));
        if (packet.method === 'Runtime.enable') peer.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, auxData: { isDefault: false } } } }));
        connectionReady();
      } else onRequest(packet, peer);
    });
  });
  let client!: WebSocket;
  class ObservedWebSocket extends WebSocket {
    constructor(url: string, options?: any) {
      super(url, options);
      client = this;
      // Test-owned error drainage also makes failures in the frozen source safe to observe.
      this.on('error', () => undefined);
    }
  }
  const target = new WebviewCdpTarget('a14-real-ws', `ws://127.0.0.1:${address.port}`, ObservedWebSocket);
  return {
    target, packets, ready,
    close: async () => {
      const closed = client.readyState === WebSocket.CLOSED ? Promise.resolve() : new Promise<void>((resolve) => client.once('close', () => resolve()));
      target.dispose();
      for (const peer of server.clients) peer.terminate();
      await closed;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function boundedObservation<T>(promise: Promise<T>) {
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ state: 'fulfilled' as const, value }), (error) => ({ state: 'rejected' as const, error })),
      new Promise<{ state: 'unsettled' }>((resolve) => { watchdog = setTimeout(() => resolve({ state: 'unsettled' }), 1000); }),
    ]);
  } finally { clearTimeout(watchdog); }
}

describe('A14 independent webview lifecycle contract (actual local WS)', () => {
  it('supports input requested immediately after construction without pre-open send', async () => {
    const peer = await realPeer((packet, socket) => socket.send(JSON.stringify({ id: packet.id, result: {} })));
    try {
      const result = await boundedObservation(peer.target.mouseClick(10, 20));
      expect(result.state).toBe('fulfilled');
      expect(peer.packets.filter((packet) => packet.method.startsWith('Input.')).map((packet) => packet.params.type)).toEqual(['mousePressed', 'mouseReleased']);
    } finally { await peer.close(); }
  });

  it('wire-observed input followed by peer termination fails unconfirmed with exactly one side effect', async () => {
    let inputArrived!: () => void;
    const arrived = new Promise<void>((resolve) => { inputArrived = resolve; });
    const peer = await realPeer((packet, socket) => {
      if (packet.method === 'Runtime.evaluate') socket.send(JSON.stringify({ id: packet.id, result: { result: { type: 'number', value: 1 } } }));
      if (packet.method.startsWith('Input.')) { inputArrived(); socket.terminate(); }
    });
    try {
      // A successful round trip proves readiness before testing the distinct post-dispatch failure.
      expect((await boundedObservation(peer.ready)).state).toBe('fulfilled');
      expect((await boundedObservation(peer.target.evaluate('1'))).state).toBe('fulfilled');
      const resultPromise = boundedObservation(peer.target.mouseClick(10, 20));
      expect((await boundedObservation(arrived)).state).toBe('fulfilled');
      const result = await resultPromise;
      expect(result.state).toBe('rejected');
      if (result.state === 'rejected') expect(String(result.error)).toMatch(unknownResult);
      expect(peer.packets.filter((packet) => packet.method.startsWith('Input.')).map((packet) => packet.params.type)).toEqual(['mousePressed']);
    } finally { await peer.close(); }
  });
});
