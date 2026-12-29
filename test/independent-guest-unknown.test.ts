import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { Script, Step } from '../src/types/step';
import { ContextFixture, sourceModule } from './helpers/independent-default-operation-context';

const { exportScript, importScript } = await import(/* @vite-ignore */ sourceModule('src/script/io.ts')) as typeof import('../src/script/io');
const { runCli } = await import(/* @vite-ignore */ sourceModule('src/cli.ts')) as typeof import('../src/cli');

type Phase = 'none' | 'read' | 'lookup' | 'mousePressed' | 'mouseReleased' | 'selection' | 'fill' | 'evaluation';
type Delivery = 'confirmed' | 'disconnect' | 'silence' | 'null-result' | 'missing-remote-object' | 'empty-remote-object' |
  'invalid-type' | 'conflicting-reply' | 'null-error' | 'false-error' | 'missing-error-message' | 'blank-error-message';
type Fault = Delivery | 'reject' | 'rewrite' | { afterNavigation: Delivery };
type Packet = { id: number; method: string; params?: { type?: string; contextId?: number; objectId?: string } };
const click: Step = { id: 'send', target: 'B', source: 'agent', type: 'click', locator: { css: '#manage' } };
const title = 'Order review · 8291';
const read: Step = { id: 'inspect', target: 'B', source: 'agent', type: 'assert', params: { assertion: { kind: 'titleIs', value: title } } };
const select: Step = { id: 'choose', target: 'B', source: 'agent', type: 'select', locator: { css: '#statusChoice' }, params: { value: 'done' } };
const fill: Step = { id: 'edit', target: 'B', source: 'agent', type: 'fill', locator: { css: '#memo' }, params: { value: 'revised' } };
const evaluate: Step = { id: 'submit', target: 'B', source: 'agent', type: 'eval', params: { code: 'document.querySelector("#manage").click()' } };
const next: Step = { id: 'next', target: 'A', source: 'agent', type: 'click', locator: { css: '#manage' } };
const uncertain = /结果未确认|结果不确定|outcome.{0,16}(unknown|uncertain)|result.{0,16}(unknown|unconfirmed)/i;
const disconnected = /关闭|断开|断连|连接(?:已)?(?:中断|丢失|失效)|closed|disconnect|connection (?:lost|reset)/i;
const malformed = /无效|异常响应|响应异常|不合法|不完整|格式|协议|无法解析|缺少|缺失|malformed|invalid|protocol/i;
const rejected = 'Fixture rejected the pointer request before delivery';
const confirmedPress = /已确认按下|按下(?:鼠标)?(?:操作)?已确认|\bpress(?:\s+(?:was|is|has been))?\s+(?:confirmed|acknowledged)\b/i;
const readFailed = /(?:读取|查询|定位|检查|复核|读取请求).{0,16}(?:失败|中断|断开|超时|未完成)|(?:无法|未能)(?:读取|查询|定位|检查|复核)|\b(?:read|lookup|locat\w*)\b.{0,16}\b(?:failed|interrupted|aborted)\b/i;
const readReceipt = /(?:读取|查询|定位|检查|复核)(?:请求|指令)已经?(?:发出|发送|派发|提交)|已经?(?:发出|发送|派发|提交)(?:读取|查询|定位|检查|复核)(?:请求|指令)/g;
const dispatched = /(?:已经?|可能|或许|也许)(?:发出|发送|派发|执行|写入|按下|点击|提交|触发)|部分派发|已确认按下|\b(?:action|click|write|input)\s+(?:was\s+|may (?:have been |be ))?(?:sent|dispatched|performed|executed|triggered)\b/i;
const deniedDispatch = /只读操作|仅有读取|(?:未|没有)(?:发出|发送|执行|触发|派发|提交)(?:任何)?(?:业务)?(?:动作|写入|写操作|输入|选择|请求)|(?:动作|写入|操作|输入|选择|请求)(?:尚|并)?未(?:发出|发送|执行|触发|派发|提交)|未派发(?:[，。；：\s]|$)|\b(?:action|write|input|request) (?:was )?not (?:sent|dispatched|executed)\b/i;

function deliver(client: WebSocket, raw: string, outcome: Delivery) {
  if (outcome === 'confirmed') return client.send(raw);
  if (outcome === 'disconnect') return client.terminate();
  if (outcome === 'silence') return;
  const reply = JSON.parse(raw);
  switch (outcome) {
    case 'null-result': reply.result = null; break;
    case 'missing-remote-object': reply.result = {}; break;
    case 'empty-remote-object': reply.result.result = {}; break;
    case 'invalid-type': reply.result.result.type = 'not-a-CDP-type'; break;
    case 'conflicting-reply': reply.error = { code: -32602, message: 'Fixture denied this operation' }; break;
    case 'null-error': reply.error = null; break;
    case 'false-error': reply.error = false; break;
    case 'missing-error-message': delete reply.result; reply.error = { code: -32602 }; break;
    case 'blank-error-message': delete reply.result; reply.error = { code: -32602, message: '  ' }; break;
  }
  client.send(JSON.stringify(reply));
}

function trackEditor(doc: Document, rewrite: boolean, committed: () => void) {
  doc.body.insertAdjacentHTML('beforeend', '<input id="memo" value="draft" style="position:fixed;left:10px;top:150px;width:120px;height:30px">');
  const current = () => doc.querySelector<HTMLInputElement>('#memo')!;
  const original = current();
  const edits: string[] = [];
  function watch(editor: HTMLInputElement) {
    for (const name of ['beforeinput', 'input', 'change']) editor.addEventListener(name, () => {
      edits.push(name + ':' + editor.value);
      if (name === 'change' && editor.value === 'revised') committed();
    });
  }
  watch(original);
  if (rewrite) original.addEventListener('beforeinput', () => {
    // The same selector now resolves to a new draft. Retain the old node to
    // detect writes to either one after the document was rewritten.
    const html = doc.documentElement.outerHTML;
    doc.open();
    doc.write(html);
    doc.close();
    watch(current());
  }, { once: true });
  return () => ({ edits, original: original.value, current: current().value, same: current() === original });
}

// Route the guest's debugger through a private loopback relay. Intercept a
// successful reply only after the renderer handled the intended request.
async function replay(first: Step, phase: Phase, fault: Fault = 'disconnect', entry: 'session' | 'cli' = 'session') {
  const fixture = new ContextFixture();
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const upstream = new Set<WebSocket>();
  const packets: Packet[] = [];
  const errors: Error[] = [];
  const events: string[] = [];
  const changes: string[] = [];
  const evaluating = new Set<Packet>();
  const observed = new Map<Packet, Phase>();
  // Associate an actual DOM access with its outstanding command. If the fixture
  // can't identify one request unambiguously, it cannot claim a lost reply.
  function mark(effect: Phase) {
    const [request] = evaluating;
    if (evaluating.size !== 1 || (observed.has(request) && observed.get(request) !== effect)) {
      errors.push(new Error('Cannot attribute ' + effect + ' to one outstanding evaluation'));
      return;
    }
    observed.set(request, effect);
  }
  let intercepted: Phase | undefined;
  let evalReceipt: unknown;
  let beforeReply: { hostClicks: number; progress: (string | undefined)[] } | undefined;
  try {
    await once(relay, 'listening');
    await fixture.start();
    const scenes = vi.spyOn(fixture.adapter, 'captureRunScene');
    const screenshots = vi.spyOn(fixture.adapter, 'screenshot');
    const beforeEdit: unknown[] = [];
    const observeBeforeEdit = () => beforeEdit.push(...scenes.mock.calls.map(([options]) => options), ...screenshots.mock.calls.map(([options]) => options));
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
    function trackChoice(choice: HTMLSelectElement) {
      for (const name of ['input', 'change']) choice.addEventListener(name, () => changes.push(name + ':' + choice.value));
      choice.addEventListener('change', () => { if (choice.value === 'done') mark('selection'); });
    }
    trackChoice(field);
    const editor = first.type === 'fill' ? trackEditor(doc, fault === 'rewrite', () => mark('fill')) : undefined;
    if (first.type === 'select') field.addEventListener('input', observeBeforeEdit, { once: true });
    if (first.type === 'fill') doc.querySelector('#memo')!.addEventListener('beforeinput', observeBeforeEdit, { once: true, capture: true });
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
      let contextId: number | undefined;
      let retired: number | undefined;
      const oldHandles = new Set<string>();
      client.on('close', () => {
        for (const packet of pending.values()) evaluating.delete(packet);
        guest.terminate();
      });
      client.on('message', data => {
        const packet = JSON.parse(data.toString()) as Packet;
        packets.push(packet);
        if (retired !== undefined && (packet.params?.contextId === retired ||
            (packet.method === 'Runtime.callFunctionOn' && oldHandles.has(packet.params?.objectId ?? '')))) {
          errors.push(new Error('Request reused a destroyed execution context: ' + packet.method));
          client.send(JSON.stringify({ id: packet.id, error: { code: -32000, message: 'Execution context was destroyed' } }));
          return;
        }
        if (!intercepted && fault === 'reject' && packet.method === 'Input.dispatchMouseEvent' && packet.params?.type === phase) {
          intercepted = phase;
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
        if (retired === undefined && reply.result?.result?.objectId) oldHandles.add(reply.result.result.objectId);
        if (reply.method === 'Runtime.executionContextCreated') contextId = reply.params.context.id;
        const request = pending.get(reply.id);
        pending.delete(reply.id);
        if (request) evaluating.delete(request);
        if (!intercepted && request && reply.result && !reply.result.exceptionDetails) {
          if (observed.get(request) === 'evaluation') evalReceipt = reply.result.result;
          if ((observed.get(request) === phase && (phase !== 'read' || reply.result.result?.value === title)) ||
              (request.method === 'Input.dispatchMouseEvent' && request.params?.type === phase)) {
            intercepted = phase;
            if (typeof fault === 'object') {
              if (contextId === undefined) {
                errors.push(new Error('Guest never announced its execution context'));
                return client.terminate();
              }
              // Leave an equally actionable control in the new document so a
              // retry on this still open connection would edit another order.
              const replacement = field.cloneNode(true) as HTMLSelectElement;
              replacement.value = 'new';
              trackChoice(replacement);
              doc.body.innerHTML = '<div id="status">Next order</div>';
              doc.body.append(replacement);
              retired = contextId;
              client.send(JSON.stringify({ method: 'Runtime.executionContextDestroyed', params: { executionContextId: contextId } }));
              client.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: contextId + 1, auxData: { isDefault: false } } } }));
              // A pong follows delivery of both notifications on the same
              // socket. Only then release the intercepted command's reply.
              client.once('pong', () => {
                beforeReply = {
                  hostClicks: fixture.counts().A,
                  progress: fixture.trace.filter(entry => entry.operation === 'step-progress').map(entry => entry.detail),
                };
                deliver(client, data.toString(), fault.afterNavigation);
              });
              client.ping();
              return;
            }
            if (fault !== 'rewrite' && fault !== 'reject') deliver(client, data.toString(), fault);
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
    const result = entry === 'cli' ? await runCli({ adapter: fixture.adapter, script: saved }) : await fixture.session.playback(saved);
    const { run, mode } = fixture.session.state;
    expect(errors).toEqual([]);
    if (first.type === 'select' || first.type === 'fill') {
      if (entry === 'cli') expect(beforeEdit).toEqual([]);
      else expect(beforeEdit).toContainEqual(expect.objectContaining({ target: 'B', highlight: first.locator }));
    }
    if (typeof fault === 'object') {
      expect(beforeReply).toEqual({ hostClicks: 0, progress: [first.id + ':running'] });
      expect(doc.querySelector('select')!.value).toBe('new');
    }
    if (first.type === 'eval') expect(evalReceipt, 'the original click returned undefined').toEqual({ type: 'undefined' });
    expect(intercepted, 'the relay intercepted the intended CDP exchange').toBe(phase === 'none' ? undefined : phase);
    const input = packets.filter(p => p.method.startsWith('Input.') && p.params?.type !== 'mouseMoved')
      .map(p => p.params?.type ?? p.method);
    const completion = doc.querySelector('#status')!.textContent;
    return {
      result, run, mode, input, events, changes, value: field.value, counts: fixture.counts(),
      effects: [...observed.values()], completion, editor: editor?.(),
    };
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
    expect.soft(result.error).not.toMatch(deniedDispatch);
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
    { step: select, loss: 'selection', fault: 'invalid-type' },
    { step: select, loss: 'selection', fault: 'conflicting-reply' },
    { step: select, loss: 'selection', fault: 'null-error' },
    { step: select, loss: 'selection', fault: 'false-error' },
    { step: select, loss: 'selection', fault: 'missing-error-message' },
    { step: select, loss: 'selection', fault: 'blank-error-message' },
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
    expect(observed.effects).toEqual(['selection']);
    expect(observed.input).toEqual([]);
    expect(observed.value).toBe('done');
    expect(observed.changes).toEqual(['input:done', 'change:done']);
    expect(observed.counts).toEqual({ A: 0, B: 0 });
    stopped(observed, select, 'unknown');
    expect(observed.result.error).toMatch(disconnected);
  });

  it.each(['none', 'selection'] as const)('checks the same selection without a screenshot plan (loss=%s)', async loss => {
    const observed = await replay(select, loss, 'disconnect', 'cli');
    expect(observed.effects).toEqual(['selection']);
    expect(observed.value).toBe('done');
    expect(observed.changes).toEqual(['input:done', 'change:done']);
    expect(observed.counts).toEqual({ A: loss === 'none' ? 1 : 0, B: 0 });
    if (loss === 'none') expect(observed.result).toMatchObject({ ok: true });
    else {
      expect(observed.result).toMatchObject({ ok: false, failedStepId: select.id, error: expect.stringMatching(disconnected) });
      expect(observed.result.error).toMatch(uncertain);
      expect(observed.result.error).not.toMatch(deniedDispatch);
      expect(observed.result.error).toMatch(/(?:勿|不要|不可|禁止|不能)[^。；\n]*(?:重试|重发)/);
    }
  });

  it.each([
    { delivery: 'confirmed', reason: null },
    { delivery: 'disconnect', reason: disconnected },
    { delivery: 'invalid-type', reason: malformed },
    { delivery: 'conflicting-reply', reason: malformed },
    { delivery: 'silence', reason: /超时|timeout|timed out/i },
  ] as const)('waits for the selection reply after navigation and handles $delivery', async ({ delivery, reason }) => {
    const observed = await replay(select, 'selection', { afterNavigation: delivery });
    expect(observed.effects).toEqual(['selection']);
    expect(observed.value).toBe('done');
    expect(observed.changes).toEqual(['input:done', 'change:done']);
    expect(observed.completion).toBe('Next order');
    expect(observed.input).toEqual([]);
    if (reason === null) {
      expect.soft(observed.result, observed.result.error).toMatchObject({ ok: true });
      expect.soft(observed.run).toMatchObject({ status: 'passed', steps: { choose: 'pass', next: 'pass' } });
      expect(observed.counts).toEqual({ A: 1, B: 0 });
    } else {
      expect.soft(observed.counts).toEqual({ A: 0, B: 0 });
      stopped(observed, select, 'unknown');
      expect(observed.result.error).toMatch(reason);
    }
  }, 30_000);

  it.each(['none', 'fill'] as const)('writes the guest draft once and advances only on acknowledgement (loss=%s)', async loss => {
    const observed = await replay(fill, loss);
    expect(observed.editor).toEqual({
      edits: ['beforeinput:draft', 'input:revised', 'change:revised'], original: 'revised', current: 'revised', same: true,
    });
    expect(observed.effects).toEqual(['fill']);
    expect(observed.changes).toEqual([]);
    expect(observed.counts).toEqual({ A: loss === 'none' ? 1 : 0, B: 0 });
    if (loss === 'none') {
      expect(observed.result).toMatchObject({ ok: true });
      expect(observed.run).toMatchObject({ status: 'passed', steps: { edit: 'pass', next: 'pass' } });
    } else {
      stopped(observed, fill, 'unknown');
      expect(observed.result.error).toMatch(disconnected);
    }
  });

  it('fails before writing either draft when the guest rewrites its document during beforeinput', async () => {
    const observed = await replay(fill, 'none', 'rewrite');
    expect(observed.editor).toEqual({ edits: ['beforeinput:draft'], original: 'draft', current: 'draft', same: false });
    expect(observed.effects).toEqual([]);
    expect(observed.changes).toEqual([]);
    expect(observed.counts).toEqual({ A: 0, B: 0 });
    stopped(observed, fill, 'failed');
    expect(observed.result.error).toMatch(/替换|脱离|移除|失效|已变|改变|变化|变更|失去焦点|丢失焦点|detached|replaced|stale|changed|lost focus/i);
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
