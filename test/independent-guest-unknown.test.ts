import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { Script, Step } from '../src/types/step';
import { ContextFixture, sourceModule } from './helpers/independent-default-operation-context';

const { exportScript, importScript } = await import(/* @vite-ignore */ sourceModule('src/script/io.ts')) as typeof import('../src/script/io');

type Loss = 'none' | 'read' | 'lookup' | 'mousePressed' | 'mouseReleased' | 'selection' | 'evaluation';
type Fault = 'disconnect' | 'silence' | 'null-result' | 'missing-remote-object' | 'empty-remote-object' | 'reject';
type Packet = { id: number; method: string; params?: { type?: string } };
const click: Step = { id: 'send', target: 'B', source: 'agent', type: 'click', locator: { css: '#manage' } };
const title = 'Order review · 8291';
const read: Step = { id: 'inspect', target: 'B', source: 'agent', type: 'assert', params: { assertion: { kind: 'titleIs', value: title } } };
const select: Step = { id: 'choose', target: 'B', source: 'agent', type: 'select', locator: { css: '#statusChoice' }, params: { value: 'done' } };
const evaluate: Step = { id: 'submit', target: 'B', source: 'agent', type: 'eval', params: { code: 'document.querySelector("#manage").click()' } };
const next: Step = { id: 'next', target: 'A', source: 'agent', type: 'click', locator: { css: '#manage' } };
const uncertain = /结果未确认|结果不确定|outcome.{0,16}(unknown|uncertain)|result.{0,16}(unknown|unconfirmed)/i;
const disconnected = /关闭|断开|连接|closed|disconnect/i;
const malformed = /无效|异常响应|响应异常|不合法|不完整|格式|协议|无法解析|缺少|缺失|malformed|invalid|protocol/i;
const rejected = 'Fixture rejected the pointer request before delivery';
const confirmedPress = /已确认按下|按下(?:鼠标)?(?:操作)?已确认|\bpress(?:\s+(?:was|is|has been))?\s+(?:confirmed|acknowledged)\b/i;
const readFailed = /(?:读取|查询|定位|检查|复核|读取请求).{0,16}(?:失败|中断|断开|超时|未完成)|(?:无法|未能)(?:读取|查询|定位|检查|复核)|\b(?:read|lookup|locat\w*)\b.{0,16}\b(?:failed|interrupted|aborted)\b/i;
const readReceipt = /(?:读取|查询|定位|检查|复核)(?:请求|指令)已经?(?:发出|发送|派发|提交)|已经?(?:发出|发送|派发|提交)(?:读取|查询|定位|检查|复核)(?:请求|指令)/g;
const dispatched = /(?:已经?|可能|或许|也许)(?:发出|发送|派发|执行|写入|按下|点击|提交|触发)|部分派发|已确认按下|\b(?:action|click|write|input)\s+(?:was\s+|may (?:have been |be ))?(?:sent|dispatched|performed|executed|triggered)\b/i;

// Route the guest's debugger through a private loopback relay. Except for a
// deliberate rejection, interfere only after the renderer handled the request.
async function replay(first: Step, loss: Loss, fault: Fault = 'disconnect') {
  const fixture = new ContextFixture();
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const upstream = new Set<WebSocket>();
  const packets: Packet[] = [];
  const errors: Error[] = [];
  const events: string[] = [];
  const changes: string[] = [];
  const evaluating = new Set<Packet>();
  const observed = new Map<Packet, Loss>();
  // Associate an actual DOM access with its outstanding command. If the fixture
  // can't identify one request unambiguously, it cannot claim a lost reply.
  function mark(effect: Loss) {
    const [request] = evaluating;
    if (evaluating.size !== 1 || (observed.has(request) && observed.get(request) !== effect)) {
      errors.push(new Error('Cannot attribute ' + effect + ' to one outstanding evaluation'));
      return;
    }
    observed.set(request, effect);
  }
  let lost: Loss | undefined;
  let evalReceipt: unknown;
  try {
    await once(relay, 'listening');
    await fixture.start();
    const doc = fixture.b.window.document as Document;
    doc.title = title;
    const titleGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(doc), 'title')!.get!;
    Object.defineProperty(doc, 'title', { get() {
      if (first.type === 'assert') mark('read');
      return titleGetter.call(doc);
    } });
    const button = doc.querySelector<HTMLButtonElement>('#manage')!;
    if (first.type === 'eval') button.addEventListener('click', () => mark('evaluation'));
    let hover: MouseEvent | undefined;
    button.addEventListener('mousemove', event => { hover = event; });
    const hit = doc.elementFromPoint.bind(doc);
    doc.elementFromPoint = (x, y) => {
      const found = hit(x, y);
      // Never target preview capture, a mouse packet's own hit test or a
      // generic evaluation that happened to follow a previous movement.
      if (hover && x === hover.clientX && y === hover.clientY && found === button &&
          evaluating.size && !events.length) mark('lookup');
      return found;
    };
    doc.body.insertAdjacentHTML('beforeend', `<select id="statusChoice" style="position:fixed;left:10px;top:100px;width:120px;height:30px">
      <option value="new">New</option><option value="done">Done</option></select>`);
    const field = doc.querySelector('select')!;
    for (const name of ['input', 'change']) field.addEventListener(name, () => changes.push(name + ':' + field.value));
    field.addEventListener('change', () => { if (field.value === 'done') mark('selection'); });
    for (const name of ['mousedown', 'mouseup', 'click']) {
      doc.addEventListener(name, event => events.push(name + ':' + (event.target as Element).id));
    }

    // ContextFixture owns the discovery response and both isolated documents.
    const targets = await (await fetch('http://127.0.0.1:39441/json')).json() as { id: string; webSocketDebuggerUrl?: string }[];
    const guestUrl = targets.find(target => target.id === fixture.webviewId)!.webSocketDebuggerUrl!;
    const url = 'ws://127.0.0.1:' + (relay.address() as AddressInfo).port + '/B';
    relay.on('connection', client => {
      const guest = new WebSocket(guestUrl);
      upstream.add(guest);
      guest.on('error', error => errors.push(error));
      client.on('error', error => errors.push(error));
      guest.on('close', () => { upstream.delete(guest); client.terminate(); });
      const pending = new Map<number, Packet>();
      client.on('close', () => {
        for (const packet of pending.values()) evaluating.delete(packet);
        guest.terminate();
      });
      client.on('message', data => {
        const packet = JSON.parse(data.toString()) as Packet;
        packets.push(packet);
        if (!lost && fault === 'reject' && packet.method === 'Input.dispatchMouseEvent' && packet.params?.type === loss) {
          lost = loss;
          client.send(JSON.stringify({ id: packet.id, error: { code: -32602, message: rejected } }));
          return;
        }
        pending.set(packet.id, packet);
        const forward = () => {
          if (guest.readyState !== WebSocket.OPEN) return;
          if (['Runtime.evaluate', 'Runtime.callFunctionOn'].includes(packet.method)) evaluating.add(packet);
          guest.send(data.toString());
        };
        if (guest.readyState === WebSocket.CONNECTING) guest.once('open', forward);
        else forward();
      });
      guest.on('message', data => {
        const reply = JSON.parse(data.toString());
        const request = pending.get(reply.id);
        pending.delete(reply.id);
        if (request) evaluating.delete(request);
        if (!lost && request && reply.result && !reply.result.exceptionDetails) {
          if (observed.get(request) === 'evaluation') evalReceipt = reply.result.result;
          if ((observed.get(request) === loss && (loss !== 'read' || reply.result.result?.value === title)) ||
              (request.method === 'Input.dispatchMouseEvent' && request.params?.type === loss)) {
            lost = loss;
            if (fault === 'disconnect') client.terminate();
            if (fault === 'null-result') client.send(JSON.stringify({ id: reply.id, result: null }));
            if (fault === 'missing-remote-object') client.send(JSON.stringify({ id: reply.id, result: {} }));
            if (fault === 'empty-remote-object') client.send(JSON.stringify({ id: reply.id, result: { result: {} } }));
            return;
          }
        }
        if (client.readyState === WebSocket.OPEN) client.send(data.toString());
      });
    });
    vi.stubGlobal('fetch', async () => Response.json(targets.map(target =>
      target.id === fixture.webviewId ? { ...target, webSocketDebuggerUrl: url } : target)));
    await fixture.adapter.refreshTargets();
    const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'Orders' }, steps: [first, next] };
    const saved = first.type === 'eval' ? importScript(exportScript(script)) : script;
    if (first.type === 'eval') expect(saved.steps).toEqual([first, next]);
    const result = await fixture.session.playback(saved);
    const { run, mode } = fixture.session.state;
    expect(errors).toEqual([]);
    if (first.type === 'eval') expect(evalReceipt, 'the original click returned undefined').toEqual({ type: 'undefined' });
    expect(lost, 'the relay intercepted the intended CDP exchange').toBe(loss === 'none' ? undefined : loss);
    const input = packets.filter(p => p.method.startsWith('Input.') && p.params?.type !== 'mouseMoved')
      .map(p => p.params?.type ?? p.method);
    const completion = doc.querySelector('#status')!.textContent;
    return { result, run, mode, input, events, changes, value: field.value, counts: fixture.counts(), effects: [...observed.values()], completion };
  } finally {
    for (const client of relay.clients) client.terminate();
    for (const guest of upstream) guest.terminate();
    await new Promise<void>(resolve => relay.close(() => resolve()));
    try { await fixture.stop(); }
    finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  }
}

function stopped(observed: Awaited<ReturnType<typeof replay>>, step: Step, status: 'unknown' | 'failed') {
  const { result, run, mode } = observed;
  expect(result).toMatchObject({ ok: false, failedStepId: step.id, error: expect.stringMatching(/\S/) });
  expect(mode).toBe('idle');
  expect(run?.steps).toEqual({ [step.id]: 'fail' });
  expect(run?.result).toMatchObject(result);
  expect.soft(run?.status, result.error).toBe(status);
  if (status === 'unknown') {
    expect.soft(result.error).toMatch(uncertain);
    expect.soft(result.error).toMatch(/(?:勿|不要|不可|禁止|不能)[^。；\n]*(?:重试|重发)/);
  } else {
    expect.soft(result.error).not.toMatch(uncertain);
    // A read request can have gone out without any business action being sent.
    expect.soft(result.error?.replace(readReceipt, '')).not.toMatch(dispatched);
  }
}

describe('UC-09 shared replay across a native guest debugger', () => {
  it('can reach both surfaces when delivery is acknowledged', async () => {
    const observed = await replay(click, 'none');
    expect(observed.result).toMatchObject({ ok: true });
    expect(observed.run).toMatchObject({ status: 'passed', steps: { send: 'pass', next: 'pass' } });
    expect(observed.input).toEqual(['mousePressed', 'mouseReleased']);
    expect(observed.effects).toContain('lookup');
    expect(observed.counts).toEqual({ A: 1, B: 1 });
  });

  it.each([
    { step: read, effect: 'read', changes: [], value: 'new' },
    { step: select, effect: 'selection', changes: ['input:done', 'change:done'], value: 'done' },
  ])('continues to the host after the acknowledged $effect', async ({ step, effect, changes, value }) => {
    const observed = await replay(step, 'none');
    expect(observed.result).toMatchObject({ ok: true });
    expect(observed.run).toMatchObject({ status: 'passed', steps: { [step.id]: 'pass', next: 'pass' } });
    expect(observed.effects).toContain(effect);
    expect(observed.value).toBe(value);
    expect(observed.changes).toEqual(changes);
    expect(observed.input).toEqual([]);
    expect(observed.counts).toEqual({ A: 1, B: 0 });
  });

  it.each(['mousePressed', 'mouseReleased'] as const)('loses the %s reply without repeating or advancing', async phase => {
    const observed = await replay(click, phase);
    const released = phase === 'mouseReleased';
    expect(observed.input).toEqual(released ? ['mousePressed', 'mouseReleased'] : ['mousePressed']);
    expect(observed.events).toEqual(released ? ['mousedown:manage', 'mouseup:manage', 'click:manage'] : ['mousedown:manage']);
    expect(observed.counts).toEqual({ A: 0, B: released ? 1 : 0 });
    stopped(observed, click, 'unknown');
    expect(observed.result.error).toMatch(disconnected);
    if (released) expect(observed.result.error).toMatch(confirmedPress);
    else expect(observed.result.error).not.toMatch(confirmedPress);
  });

  it('does not retry after a release reply times out on a still usable connection', async () => {
    const observed = await replay(click, 'mouseReleased', 'silence');
    expect(observed.input).toEqual(['mousePressed', 'mouseReleased']);
    expect(observed.events).toEqual(['mousedown:manage', 'mouseup:manage', 'click:manage']);
    expect(observed.counts).toEqual({ A: 0, B: 1 });
    stopped(observed, click, 'unknown');
    expect(observed.result.error).toMatch(/超时|timeout|timed out/i);
  }, 30_000);

  it('rejects a definite CDP error before the press reaches the button', async () => {
    const observed = await replay(click, 'mousePressed', 'reject');
    expect(observed.input).toEqual(['mousePressed']);
    expect(observed.events).toEqual([]);
    expect(observed.counts).toEqual({ A: 0, B: 0 });
    stopped(observed, click, 'failed');
    expect(observed.result.error).toContain(rejected);
  });

  it('a matching id with a null result cannot authorize release after a press', async () => {
    const observed = await replay(click, 'mousePressed', 'null-result');
    expect.soft(observed.input).toEqual(['mousePressed']);
    expect.soft(observed.events).toEqual(['mousedown:manage']);
    expect.soft(observed.counts).toEqual({ A: 0, B: 0 });
    expect.soft(observed.run?.status).toBe('unknown');
    stopped(observed, click, 'unknown');
    expect(observed.result.error).toMatch(malformed);
    expect(observed.result.error).not.toMatch(confirmedPress);
  });

  it.each([
    { step: evaluate, loss: 'evaluation', fault: 'null-result' },
    { step: select, loss: 'selection', fault: 'null-result' },
    { step: evaluate, loss: 'evaluation', fault: 'missing-remote-object' },
    { step: evaluate, loss: 'evaluation', fault: 'empty-remote-object' },
    { step: select, loss: 'selection', fault: 'empty-remote-object' },
  ] as const)('a matching id with $fault cannot confirm the $loss write', async ({ step, loss, fault }) => {
    const observed = await replay(step, loss, fault);
    const submitted = loss === 'evaluation';
    expect(observed.effects).toEqual([loss]);
    expect(observed.input).toEqual([]);
    expect(observed.events).toEqual(submitted ? ['click:manage'] : []);
    expect(observed.changes).toEqual(submitted ? [] : ['input:done', 'change:done']);
    expect(observed.value).toBe(submitted ? 'new' : 'done');
    expect(observed.completion).toBe(submitted ? 'completed:B:1' : 'idle');
    expect.soft(observed.counts).toEqual({ A: 0, B: submitted ? 1 : 0 });
    stopped(observed, step, 'unknown');
    expect(observed.result.error).toMatch(malformed);
  });

  it('loses the reply to a selection after one input/change pair', async () => {
    const observed = await replay(select, 'selection');
    expect(observed.value).toBe('done');
    expect(observed.changes).toEqual(['input:done', 'change:done']);
    expect(observed.counts).toEqual({ A: 0, B: 0 });
    stopped(observed, select, 'unknown');
    expect(observed.result.error).toMatch(disconnected);
  });

  it.each(['evaluation', 'none'] as const)('replays an exported eval step that triggers one guest action (loss=%s)', async loss => {
    const observed = await replay(evaluate, loss);
    expect(observed.effects).toEqual(['evaluation']);
    expect(observed.events).toEqual(['click:manage']);
    expect(observed.completion).toBe('completed:B:1');
    expect(observed.input).toEqual([]);
    expect(observed.counts).toEqual({ A: loss === 'none' ? 1 : 0, B: 1 });
    if (loss === 'none') {
      expect(observed.result).toMatchObject({ ok: true });
      expect(observed.run).toMatchObject({ status: 'passed', steps: { submit: 'pass', next: 'pass' } });
    } else {
      stopped(observed, evaluate, 'unknown');
      expect(observed.result.error).toMatch(disconnected);
      // Keep the transport reason if present, but never state that no write was sent.
      expect(observed.result.error).not.toMatch(/只读操作|仅有读取|未(?:发出|执行|触发|派发)(?:业务)?(?:动作|写入|写操作)/);
    }
  });

  it.each([
    { loss: 'read', step: read },
    { loss: 'lookup', step: click },
    { loss: 'none', step: { ...click, locator: { css: '#missing' } } },
  ] as const)('fails before any write with a lost read or absent object (loss=$loss)', async ({ loss, step }) => {
    const observed = await replay(step, loss);
    expect(observed.input).toEqual([]);
    expect(observed.events).toEqual([]);
    expect(observed.changes).toEqual([]);
    expect(observed.value).toBe('new');
    expect(observed.counts).toEqual({ A: 0, B: 0 });
    stopped(observed, step, 'failed');
    expect(observed.result.error).toMatch(loss === 'none' ? /未找到|找不到|not found/i : disconnected);
    if (loss !== 'none') expect(observed.result.error).toMatch(readFailed);
  });
});
