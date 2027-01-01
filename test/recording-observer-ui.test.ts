import { once, type EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { build } from 'esbuild';
import { beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { runCli } from '../src/cli';
import type { InteractionEvent } from '../src/recorder/recorder';
import { acquireActivity } from '../src/session/activity';
import { RpcClient } from '../src/transport/rpc-client';
import type { Script } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { independentDom } from './helpers/independent-dom';

const originalImage = 'data:image/png;base64,' + readFileSync('test/fixtures/independent-png/red-1x2-stored.png').toString('base64');
const liveImage = readFileSync('test/fixtures/independent-png/blue-2x1-stored.png');
const draft: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: '订单' },
  steps: [
    { id: 's1', type: 'click', source: 'agent', locator: { testId: 'open' } },
    { id: 'memo', type: 'fill', source: 'agent', locator: { testId: 'memo' }, params: { value: '原稿' } },
  ],
  shots: { s1: originalImage, memo: originalImage },
};
const fill = (value: string, testId = 'city'): InteractionEvent => ({
  type: 'fill', target: 'orders', locator: { testId, name: testId === 'city' ? '城市' : '区县' }, params: { value },
});
const plus: InteractionEvent = { type: 'click', target: 'orders', locator: { testId: 'plus', name: '增加数量' } };
const confirm: InteractionEvent = { type: 'click', target: 'orders', locator: { testId: 'confirm', name: '确认地址' } };
let bundle: string;
beforeAll(async () => {
  const result = await build({ entryPoints: ['src/ui/app.ts'], bundle: true, platform: 'browser', write: false });
  bundle = result.outputFiles[0].text;
});

// Only the controlled application's device boundary is simulated. Both clients use the real bridge.
async function fixture(initial: Script = draft) {
  const actions: string[] = [];
  let release: (() => void) | undefined;
  let push: ((event: InteractionEvent) => void) | undefined;
  let history: InteractionEvent[] = [];
  const unexpected = () => { throw new Error('Unexpected target operation'); };
  const screenshot = vi.fn(async () => readFileSync('test/fixtures/independent-png/red-2x1-stored.png'));
  type CaptureRunScene = NonNullable<BridgeAdapter['captureRunScene']>;
  const captureRunScene = vi.fn<Parameters<CaptureRunScene>, ReturnType<CaptureRunScene>>(async (options, framing) => {
    const { target, highlight } = options ?? {};
    const known = [...initial.steps, ...history].some(step =>
      (step.target ?? 'orders') === target && isDeepStrictEqual(step.locator, highlight));
    if (framing !== 'required' || !highlight || !known) throw new Error('无法确认录制目标高亮');
    return liveImage;
  });
  const adapter: BridgeAdapter = {
    connect: async () => {}, disconnect: async () => {},
    getConnectionState: () => ({ connected: true, connectedPort: 9222 }),
    listTargets: () => [{ id: 'orders', type: 'page', title: '订单', isMain: true }],
    selectTarget(id) { if (id !== 'orders') unexpected(); },
    click: async locator => { actions.push('click:' + locator.testId); },
    fill: async (locator, value) => { actions.push('fill:' + locator.testId + '=' + value); },
    screenshot, captureRunScene,
    locateVisual: async () => ({ x: 0, y: 0, width: 1, height: 1, visible: true, inViewport: true }),
    startRecording(onEvent) {
      release = acquireActivity(adapter, 'recording');
      history = [];
      push = onEvent;
    },
    async stopRecording() {
      release?.();
      release = undefined;
      push = undefined;
      return history;
    },
    playback: (script, onStep, fromStepId) => runCli({ adapter, script, onStep, fromStepId }),
    hover: unexpected, select: unexpected, wait: unexpected, snapshot: unexpected, query: unexpected,
    eval: unexpected, startPick: unexpected, cancelPick: unexpected,
  };
  const http = createServer();
  const bridge = attachKernelBridge(http, 9222, adapter);
  let owner: RpcClient | undefined;
  let dom: ReturnType<typeof independentDom> | undefined;
  onTestFinished(async () => {
    owner?.close();
    try { await bridge.close(); }
    finally {
      release?.();
      dom?.window.close();
      if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
    }
  });
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const host = '127.0.0.1:' + (http.address() as AddressInfo).port;
  owner = new RpcClient('ws://' + host + '/kernel-ws', { createSocket: url => new WebSocket(url) });
  await owner.call('connect', [{ port: 9222 }]);
  await owner.call('loadScript', [initial]);
  dom = independentDom(readFileSync('src/ui/index.html', 'utf8'), 'http://' + host);
  const win = dom.window;
  const doc = win.document as Document;
  let observer: WebSocket | undefined;
  win.WebSocket = class extends WebSocket {
    constructor(url: string) { super(url); observer = this; }
  };
  win.Blob = Blob;
  const files: Blob[] = [];
  win.URL.createObjectURL = (file: Blob) => { files.push(file); return 'blob:recording'; };
  win.URL.revokeObjectURL = () => {};
  win.HTMLAnchorElement.prototype.click = () => {};
  // jsdom has no layout. Check the actual text nodes and all their ancestors, including the CFG.
  const visible = (element: Element | null) => {
    if (!element?.isConnected) return false;
    for (let node: Element | null = element; node; node = node.parentElement) {
      const style = win.getComputedStyle(node);
      if (node.hasAttribute('hidden') || style.display === 'none' || style.visibility === 'hidden'
        || style.visibility === 'collapse' || style.opacity === '0' || style.contentVisibility === 'hidden') return false;
    }
    return true;
  };
  const visibleText = (root: Element | null) => {
    if (!root) return '';
    const walker = doc.createTreeWalker(root, win.NodeFilter.SHOW_TEXT);
    const text: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.textContent?.trim() && visible(node.parentElement)) text.push(node.textContent);
    }
    return text.join(' ');
  };
  const button = (action: string) => doc.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
  const click = (action: string) => {
    const control = button(action);
    if (!control || control.disabled || !visible(control)) throw new Error('Unavailable control ' + action);
    control.click();
  };
  const card = (id: string) => doc.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`);
  const preview = () => doc.querySelector<HTMLElement>('[data-cfg] [data-recording-preview]');
  const rows = () => Array.from(preview()?.querySelectorAll<HTMLElement>('[data-recording-step]') ?? []);
  const edit = (id: string, value: string, path = 'params.value') => {
    card(id)!.click();
    click('edit');
    const field = doc.querySelector<HTMLInputElement>(`[data-edit-field="${path}"]`)!;
    field.value = value;
    field.dispatchEvent(new win.Event('input', { bubbles: true }));
    return field;
  };
  const connectedSocket = () => {
    if (observer?.readyState !== WebSocket.OPEN) throw new Error('Observer not connected');
    return observer;
  };
  return {
    owner, actions, doc, button, click, card, preview, rows, edit, visible, visibleText, screenshot, captureRunScene,
    disconnectObserver() { connectedSocket().terminate(); },
    refuseNextStart() {
      const refusal = vi.spyOn(adapter, 'startRecording').mockImplementationOnce(() => {
        throw new Error('应用尚未就绪，本次录制未开始');
      });
      onTestFinished(() => { refusal.mockRestore(); });
      return refusal;
    },
    // Hold the browser's request in transit. The bridge still produces every event and reply.
    holdLocalStart() {
      const wire = connectedSocket();
      const send = wire.send.bind(wire);
      let pending: string | undefined;
      let rejected = false;
      const observed: string[] = [];
      wire.send = (data: unknown) => {
        const raw = String(data);
        const request = JSON.parse(raw);
        if (request.method !== 'startRecording') return send(raw);
        pending = raw;
        wire.on('message', frame => {
          const reply = JSON.parse(String(frame));
          if (reply.id === request.id) rejected = reply.ok === false;
          if (reply.event === 'recording-preview' || reply.event === 'recording') observed.push(String(frame));
        });
      };
      return {
        held: () => pending !== undefined,
        rejected: () => rejected,
        async disconnect() {
          if (!pending || wire.readyState !== WebSocket.OPEN) throw new Error('No pending start to disconnect');
          wire.send = send;
          const closed = once(wire, 'close');
          wire.terminate();
          await closed;
          const queued = observed.slice();
          return {
            frames: queued.map(raw => JSON.parse(raw)),
            // Replay the old transport's queued notifications, not a fresh
            // recording. A surviving subscriber must not react to either.
            deliverLate() {
              for (const raw of queued) wire.emit('message', Buffer.from(raw), false);
            },
          };
        },
        release() {
          if (!pending) throw new Error('No start request');
          wire.send = send;
          send(pending);
          pending = undefined;
        },
      };
    },
    damageNextComplete() {
      // 仅破坏旁观者收到的终批中间项。发起方回执、直播首项、终批尾项和空闲通知原样传递。
      const wire: EventEmitter = connectedSocket();
      const forward = wire.emit.bind(wire);
      const originals: InteractionEvent[][] = [];
      const intercept = vi.spyOn(wire, 'emit').mockImplementation((event, ...args) => {
        if (event === 'message') {
          const frame = JSON.parse(String(args[0]));
          if (frame.event === 'recording-preview' && frame.data.phase === 'complete') {
            originals.push(structuredClone(frame.data.events));
            frame.data.events[1].locator = { role: 'presentation' };
            args[0] = Buffer.from(JSON.stringify(frame));
            intercept.mockRestore();
          }
        }
        return forward(event, ...args);
      });
      onTestFinished(() => { intercept.mockRestore(); });
      return originals;
    },
    dropAfterComplete() {
      const wire = connectedSocket();
      // Attach after app.boot so the browser receives the complete frame, but no following idle.
      wire.on('message', frame => {
        const message = JSON.parse(String(frame));
        if (message.event !== 'recording-preview' || message.data.phase !== 'complete') return;
        wire.removeAllListeners('message');
        wire.terminate();
      });
      return once(wire, 'close');
    },
    async boot() {
      win.eval(bundle);
      await vi.waitFor(() => expect(card('memo')).toBeTruthy());
    },
    emit(...events: InteractionEvent[]) {
      if (!push) throw new Error('No active capture');
      for (const event of events) { history.push(structuredClone(event)); push(structuredClone(event)); }
    },
    tail(...events: InteractionEvent[]) { history.push(...events); },
    async exported(): Promise<Script> {
      const before = files.length;
      click('export');
      await vi.waitFor(() => expect(files).toHaveLength(before + 1));
      return JSON.parse(await files[before].text());
    },
  };
}

it('旁观时保留编辑，核对停录尾部后只追加一次，可再编辑并实际回放', async () => {
  const ui = await fixture();
  await ui.boot();
  await vi.waitFor(() => expect(ui.button('toggle-record')?.disabled).toBe(false));
  const field = ui.edit('memo', '未保存');
  await ui.owner.call('startRecording');
  ui.emit(fill('北'));
  await vi.waitFor(() => expect(ui.rows().map(ui.visibleText)).toEqual([expect.stringContaining('北')]));
  expect(ui.button('toggle-record')?.disabled).toBe(true);
  expect(ui.button('append-recording')?.disabled).not.toBe(false);
  expect(ui.button('discard-recording')?.disabled).not.toBe(false);
  const firstCard = ui.card('s1');
  ui.emit(fill('北京'), fill('海淀', 'district'), plus, plus, fill('上'));
  await vi.waitFor(() => expect(ui.rows().map(ui.visibleText)).toEqual(
    ['北京', '海淀', '增加数量', '增加数量', '上'].map(label => expect.stringContaining(label)),
  ));
  expect(ui.visibleText(ui.preview())).toMatch(/录制中|正在录制|跟看中/);
  expect(ui.visibleText(ui.preview())).toMatch(/5\s*(步|条|个)/);
  expect(ui.card('s1')).toBe(firstCard);
  expect(ui.doc.querySelector('[data-edit-field="params.value"]')).toBe(field);
  expect(field.value).toBe('未保存');
  const live = await ui.exported();
  expect(live.steps).toEqual(draft.steps);
  expect(live.shots).toEqual(draft.shots);
  // Stop drains a correction AND two unseen actions. Patching just the last row loses the latter.
  ui.tail(fill('上海'), confirm, fill('浦东', 'district'));
  await ui.owner.call('stopRecording');
  await vi.waitFor(() => {
    expect(ui.rows().map(ui.visibleText)).toEqual(
      ['北京', '海淀', '增加数量', '增加数量', '上海', '确认地址', '浦东'].map(label => expect.stringContaining(label)),
    );
    expect(ui.visibleText(ui.preview())).toMatch(/7\s*(步|条|个)/);
    expect(ui.button('append-recording')).toBeTruthy();
  });
  const pending = ui.button('append-recording')!;
  pending.click();
  expect(ui.visibleText(ui.doc.body) + pending.title).toMatch(/先.{0,10}(保存|取消)|保存.{0,6}取消/);
  expect(ui.doc.querySelector<HTMLInputElement>('[data-edit-field="params.value"]')?.value).toBe('未保存');
  expect((await ui.exported()).steps).toEqual(draft.steps);
  ui.click('save-edit');
  const saved = await ui.exported();
  expect(saved.steps).toMatchObject([draft.steps[0], { id: 'memo', params: { value: '未保存' } }]);
  expect(saved.shots?.s1).toBe(originalImage);
  const append = ui.button('append-recording')!;
  ui.click('append-recording');
  append.click();
  await vi.waitFor(() => expect(ui.preview()).toBeNull());
  const joined = await ui.exported();
  expect(joined.steps.slice(0, 2)).toEqual(saved.steps);
  expect(joined.shots).toEqual(saved.shots);
  expect(joined.steps.slice(2)).toMatchObject([
    fill('北京'), fill('海淀', 'district'), plus, plus, fill('上海'), confirm, fill('浦东', 'district'),
  ]);
  expect(new Set(joined.steps.map(step => step.id)).size).toBe(9);
  expect(ui.actions).toEqual([]);
  ui.edit(joined.steps[2].id, '杭州');
  ui.click('save-edit');
  expect((await ui.exported()).steps[2]).toMatchObject(fill('杭州'));
  ui.click('run-all');
  await vi.waitFor(() => {
    expect(ui.button('run-all')?.disabled).toBe(false);
    expect(ui.card(joined.steps[8].id)?.dataset.cfgStatus).toBe('pass');
  });
  expect(ui.actions).toEqual([
    'click:open', 'fill:memo=未保存', 'fill:city=杭州', 'fill:district=海淀', 'click:plus', 'click:plus',
    'fill:city=上海', 'click:confirm', 'fill:district=浦东',
  ]);
});

it('中途打开工作台可继续跟看，忽略后保留原稿，下一轮不会混入旧预览', async () => {
  const ui = await fixture();
  await ui.owner.call('startRecording');
  ui.emit(fill('旧城'), plus);
  await ui.boot();
  await vi.waitFor(() => expect(ui.rows().map(ui.visibleText)).toEqual([
    expect.stringContaining('旧城'), expect.stringContaining('增加数量'),
  ]));
  const first = ui.rows()[0];
  ui.emit(plus);
  await vi.waitFor(() => expect(ui.rows()).toHaveLength(3));
  expect(ui.rows()[0]).toBe(first);
  await ui.owner.call('stopRecording');
  await vi.waitFor(() => expect(ui.button('discard-recording')?.disabled).toBe(false));
  ui.click('discard-recording');
  expect(ui.preview()).toBeNull();
  expect(ui.button('append-recording')).toBeNull();
  expect(await ui.exported()).toMatchObject({ steps: draft.steps, shots: draft.shots });
  await ui.owner.call('startRecording');
  ui.emit(fill('新城'));
  await vi.waitFor(() => expect(ui.rows().map(ui.visibleText)).toEqual([expect.stringContaining('新城')]));
  await ui.owner.call('stopRecording');
  await vi.waitFor(() => expect(ui.button('append-recording')?.disabled).toBe(false));
  ui.click('append-recording');
  expect((await ui.exported()).steps).toMatchObject([...draft.steps, fill('新城')]);
  expect(ui.actions).toEqual([]);
});

it('旁观者收到损坏终批时不能追加残稿，保留编辑并能跟看下一轮和追加精确超长业务名称', async () => {
  const ui = await fixture();
  await ui.boot();
  await ui.owner.call('startRecording');
  const first = fill('旧地址');
  ui.emit(first);
  await vi.waitFor(() => expect(ui.rows().map(ui.visibleText)).toEqual([expect.stringContaining('旧地址')]));
  ui.tail(plus, confirm);
  const originals = ui.damageNextComplete();
  expect(await ui.owner.call('stopRecording')).toMatchObject([first, plus, confirm]);
  await vi.waitFor(() => {
    expect(originals).toMatchObject([[first, plus, confirm]]);
    expect(ui.button('toggle-record')?.disabled).toBe(false);
  });
  expect.soft(ui.button('append-recording')?.disabled).not.toBe(false);
  expect.soft(ui.rows().map(ui.visibleText)).toEqual([]);
  expect.soft(ui.visibleText(ui.doc.body)).toMatch(/中断|未完成|未完整|不完整|未收齐|损坏|无效|无法确认|格式错误/);
  expect(await ui.exported()).toMatchObject({ steps: draft.steps, shots: draft.shots });
  ui.edit('memo', '收货前来电');
  ui.click('save-edit');
  const saved = await ui.exported();
  expect(saved.steps).toEqual([draft.steps[0], { ...draft.steps[1], params: { value: '收货前来电' } }]);
  expect(saved.shots?.s1).toBe(originalImage);
  // 下一轮仍在同一连接上直播。合法长名称不能因没有备用定位而被误丢。
  const named: InteractionEvent = {
    type: 'click', target: 'orders', locator: { name: '确认' + '装配区检测设备收货地址'.repeat(12) + ' A17', textExact: true },
  };
  await ui.owner.call('startRecording');
  ui.emit(fill('新地址'));
  await vi.waitFor(() => expect(ui.rows().map(ui.visibleText)).toEqual([expect.stringContaining('新地址')]));
  ui.tail(named);
  expect(await ui.owner.call('stopRecording')).toMatchObject([fill('新地址'), named]);
  await vi.waitFor(() => expect(ui.button('append-recording')?.disabled).toBe(false));
  ui.click('append-recording');
  const joined = await ui.exported();
  expect(joined.steps).toMatchObject([...saved.steps, fill('新地址'), named]);
  expect(joined.shots).toEqual(saved.shots);
  expect(ui.actions).toEqual([]);
});

it('发起方掉线时残稿不可追加，工作台自行再录只增加一次并保留配图', async () => {
  const ui = await fixture();
  await ui.boot();
  await ui.owner.call('startRecording');
  ui.emit(fill('中断前'));
  await vi.waitFor(() => expect(ui.visibleText(ui.preview())).toContain('中断前'));
  ui.owner.close();
  await vi.waitFor(() => {
    expect(ui.visibleText(ui.doc.body)).toMatch(/中断|未完成|未完整|不完整/);
    expect(ui.button('toggle-record')?.disabled).toBe(false);
    expect(ui.rows()).toHaveLength(0);
  });
  expect(ui.button('append-recording')?.disabled).not.toBe(false);
  expect((await ui.exported()).steps).toEqual(draft.steps);
  ui.click('toggle-record');
  await vi.waitFor(() => expect(ui.button('toggle-record')?.dataset.recording).toBe('true'));
  ui.emit(plus);
  await vi.waitFor(() => expect(ui.doc.querySelectorAll('[data-cfg-top][data-cfg-node]')).toHaveLength(3));
  expect(ui.preview()).toBeNull();
  ui.click('toggle-record');
  await vi.waitFor(() => expect(ui.button('toggle-record')?.dataset.recording).toBe('false'));
  const own = await ui.exported();
  expect(own.steps).toMatchObject([...draft.steps, plus]);
  expect(ui.captureRunScene.mock.calls).toEqual([[{ target: plus.target, highlight: plus.locator }, 'required']]);
  expect(ui.screenshot).not.toHaveBeenCalled();
  expect(own.shots?.[own.steps[2].id]).toBe('data:image/png;base64,' + liveImage.toString('base64'));
  expect(ui.preview()).toBeNull();
  expect(ui.actions).toEqual([]);
});

it('旁观工作台自己的 WebSocket 断开时丢弃残稿，发起方仍能继续并停录', async () => {
  const ui = await fixture();
  await ui.boot();
  await ui.owner.call('startRecording');
  ui.emit(fill('旁观中'));
  await vi.waitFor(() => expect(ui.visibleText(ui.preview())).toContain('旁观中'));
  ui.disconnectObserver();
  await vi.waitFor(() => {
    expect(ui.visibleText(ui.doc.body)).toMatch(/中断|未完成|未完整|不完整/);
    expect(ui.rows()).toHaveLength(0);
    expect(ui.button('append-recording')?.disabled).not.toBe(false);
  });
  ui.emit(plus);
  expect(await ui.owner.call('stopRecording')).toMatchObject([fill('旁观中'), plus]);
  expect((await ui.exported()).steps).toEqual(draft.steps);
  expect(ui.actions).toEqual([]);
});

it.each(['断线后追加', '断线后忽略', '拒绝后追加', '拒绝后忽略', '确认新一轮', '编辑中断线'])('本机准备开录期间保留上轮完整预览，%s', async outcome => {
  const ui = await fixture();
  await ui.boot();
  await ui.owner.call('startRecording');
  ui.emit(plus);
  const previous = () => ui.rows().map(ui.visibleText);
  const expected = [expect.stringContaining('增加数量')];
  await vi.waitFor(() => expect(previous()).toEqual(expected));
  expect(await ui.owner.call('stopRecording')).toMatchObject([plus]);
  await vi.waitFor(() => {
    expect(ui.button('append-recording')?.disabled).toBe(false);
    expect(ui.button('discard-recording')?.disabled).toBe(false);
    expect(ui.button('toggle-record')?.disabled).toBe(false);
  });
  const start = ui.holdLocalStart();
  ui.click('toggle-record');
  await vi.waitFor(() => expect(start.held()).toBe(true));
  expect.soft(previous()).toEqual(expected);
  expect(ui.button('toggle-record')?.dataset.recording).not.toBe('true');
  if (outcome === '编辑中断线') {
    const value = '  正在修订的备注  ';
    const field = ui.edit('memo', value);
    expect(field.matches(':disabled, [readonly]')).toBe(false);
    field.focus();
    expect(ui.doc.activeElement).toBe(field);
    await start.disconnect();
    await vi.waitFor(() => expect(ui.doc.querySelector('[data-conn-status]')?.textContent).toMatch(/未连接|断开|失联/));
    expect.soft(ui.doc.activeElement === field, '开录准备中断线仍保留焦点').toBe(true);
    expect.soft(ui.doc.querySelector<HTMLInputElement>('[data-edit-field="params.value"]')?.value).toBe(value);
    expect(previous()).toEqual(expected);
    expect(await ui.exported()).toEqual(draft);
    ui.click('save-edit');
    ui.click('append-recording');
    expect((await ui.exported()).steps).toMatchObject([draft.steps[0], { id: 'memo', params: { value } }, plus]);
  } else if (outcome === '确认新一轮') {
    start.release();
    await vi.waitFor(() => expect(ui.button('toggle-record')?.dataset.recording).toBe('true'));
    expect(ui.preview()).toBeNull();
    ui.emit(confirm);
    await vi.waitFor(() => expect(ui.doc.querySelectorAll('[data-cfg-top][data-cfg-node]')).toHaveLength(3));
    ui.click('toggle-record');
    await vi.waitFor(() => expect(ui.button('toggle-record')?.dataset.recording).toBe('false'));
    expect((await ui.exported()).steps).toMatchObject([...draft.steps, confirm]);
  } else {
    if (outcome.startsWith('拒绝')) {
      const refusal = ui.refuseNextStart();
      start.release();
      await vi.waitFor(() => {
        expect(start.rejected()).toBe(true);
        expect(refusal).toHaveBeenCalledTimes(1);
        expect(ui.button('toggle-record')?.disabled).toBe(false);
        expect(ui.button('toggle-record')?.dataset.recording).not.toBe('true');
      });
    } else await start.disconnect();
    await vi.waitFor(() => {
      expect(previous()).toEqual(expected);
      expect(ui.button('append-recording')?.disabled).toBe(false);
      expect(ui.button('discard-recording')?.disabled).toBe(false);
    });
    expect(await ui.exported()).toMatchObject({ steps: draft.steps, shots: draft.shots });
    const append = outcome.endsWith('追加');
    ui.click(append ? 'append-recording' : 'discard-recording');
    expect(ui.preview()).toBeNull();
    expect(await ui.exported()).toMatchObject({ steps: append ? [...draft.steps, plus] : draft.steps, shots: draft.shots });
  }
  expect(ui.actions).toEqual([]);
});

async function editDuringLocalStart() {
  // 把正在修改的备注放在首位，才能区分追加到稿末和误插到当前编辑项后面。
  const original: Script = { ...draft, steps: [draft.steps[1], draft.steps[0]] };
  const ui = await fixture(original);
  await ui.boot();
  await vi.waitFor(() => expect(ui.button('toggle-record')?.disabled).toBe(false));
  const start = ui.holdLocalStart();
  ui.click('toggle-record');
  await vi.waitFor(() => expect(start.held()).toBe(true));
  expect(ui.button('toggle-record')?.dataset.recording).not.toBe('true');
  const value = '  收货前致电\n保留外包装  ';
  const input = ui.edit('memo', value);
  expect(input.matches(':enabled:not([readonly])')).toBe(true);
  input.focus();
  expect(ui.doc.activeElement).toBe(input);
  expect(input.value).toBe(value);
  expect((await ui.exported()).steps).toEqual(original.steps);
  expect(start.held()).toBe(true);
  const revised = [{ ...original.steps[0], params: { value } }, original.steps[1]];
  const confirmDraft = () => {
    const field = () => ui.doc.querySelector<HTMLInputElement>(
      '[data-detail-open="true"] [data-edit-field="params.value"]:enabled:not([readonly])',
    );
    if (!field()) {
      ui.card('memo')!.click();
      ui.click('edit');
    }
    const current = field()!;
    expect(current.value).toBe(value);
    current.focus();
    expect(ui.doc.activeElement).toBe(current);
    ui.click('save-edit');
  };
  return { ui, original, revised, confirmDraft, start };
}

it('准备开录时修改原动作，服务拒绝开录后仍可确认同一份未保存输入', async () => {
  const { ui, original, revised, confirmDraft, start } = await editDuringLocalStart();
  const refused = ui.refuseNextStart();
  start.release();
  await vi.waitFor(() => {
    expect(start.rejected()).toBe(true);
    expect(refused).toHaveBeenCalledTimes(1);
    expect(ui.button('toggle-record')?.disabled).toBe(false);
    expect(ui.button('toggle-record')?.dataset.recording).not.toBe('true');
  });
  const unchanged = await ui.exported();
  expect(unchanged.steps).toEqual(original.steps);
  expect(unchanged.shots).toEqual(original.shots);
  confirmDraft();
  const saved = await ui.exported();
  expect(saved.steps).toEqual(revised);
  expect(saved.shots?.s1).toBe(originalImage);
  expect(ui.actions).toEqual([]);
});

it('准备开录时修改原动作，确认录制后暂停修改并追加到末尾，停录后只确认原备注', async () => {
  const { ui, original, revised, confirmDraft, start } = await editDuringLocalStart();
  const cards = () => Array.from(ui.doc.querySelectorAll<HTMLElement>('[data-cfg-top][data-cfg-node]'), node => node.dataset.cfgNode!);
  const checkLock = () => {
    const fields = ui.doc.querySelectorAll<HTMLElement>(
      '[data-detail-open="true"] :is([data-edit-field="params.value"],[data-edit-field^="locator."]):enabled:not([readonly])',
    );
    const editable = Array.from(fields).filter(field => !field.closest('[hidden],[inert],[aria-hidden="true"]'));
    expect.soft(editable.map(field => field.dataset.editField), '录制期间暂停手动修改动作').toEqual([]);
    // 允许隐藏或禁用确定。若按钮仍能点击，也不能让准备阶段填写的内容提前进入稿件。
    const save = ui.button('save-edit');
    if (save?.matches(':enabled') && ui.visibleText(save)) ui.click('save-edit');
  };
  start.release();
  await vi.waitFor(() => {
    expect(ui.button('toggle-record')?.dataset.recording).toBe('true');
    expect(ui.button('toggle-record')?.disabled).toBe(false);
  });
  checkLock();
  expect((await ui.exported()).steps).toEqual(original.steps);
  const event = fill('新录制的城市');
  ui.emit(event);
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
  const id = cards()[2];
  expect(id).toMatch(/\S/);
  expect(new Set(cards()).size).toBe(3);
  expect(cards()).toEqual(['memo', 's1', id]);
  expect(ui.visibleText(ui.card(id))).toContain('新录制的城市');
  checkLock();
  const live = await ui.exported();
  expect(live.steps.slice(0, 2)).toEqual(original.steps);
  expect(live.steps.slice(2)).toMatchObject([{ ...event, id, source: 'recorded' }]);
  const added = live.steps[2];
  expect(added.locator).toEqual(event.locator);
  expect(added.params).toEqual(event.params);
  expect(added.expect).toBeUndefined();
  expect(added.control?.condition).toBeUndefined();
  expect(added.children).toBeUndefined();
  expect(live.shots?.[id]).toBe('data:image/png;base64,' + liveImage.toString('base64'));
  ui.click('toggle-record');
  await vi.waitFor(() => {
    expect(ui.button('toggle-record')?.dataset.recording).toBe('false');
    expect(ui.button('toggle-record')?.disabled).toBe(false);
  });
  expect((await ui.exported()).steps).toEqual(live.steps);
  confirmDraft();
  const saved = await ui.exported();
  expect(saved.steps).toEqual([...revised, added]);
  expect(saved.shots?.s1).toBe(originalImage);
  expect(saved.shots?.[id]).toBe(live.shots?.[id]);
  expect(ui.actions).toEqual([]);
});

const replacement: Script = { ...draft, steps: [{ ...draft.steps[0], id: 'incoming' }], shots: {} };
async function chooseFile(ui: Awaited<ReturnType<typeof fixture>>, read = async () => JSON.stringify(replacement)) {
  const win = ui.doc.defaultView!;
  const input = ui.doc.querySelector<HTMLInputElement>('[data-import-file]')!;
  Object.defineProperty(input, 'files', {
    configurable: true, value: [{ name: 'incoming.json', text: read }],
  });
  input.dispatchEvent(new win.Event('change', { bubbles: true }));
  await new Promise<void>(resolve => setImmediate(resolve));
}

async function checkBlocked(ui: Awaited<ReturnType<typeof fixture>>, action: string, original: Script) {
  const control = ui.button(action);
  expect.soft(ui.visible(control) && control?.matches(':enabled'), '不可操作 ' + action).toBe(false);
  if (ui.visible(control)) control!.click();
  // 文件选择结果可能晚于按钮的状态变化。
  if (action === 'import') await chooseFile(ui);
  expect(await ui.exported()).toEqual(original);
}

it.each(['remove', 'clear', 'import'])('准备时编辑原动作，录制中不能用 %s 丢掉原稿，停录后恢复', async action => {
  const { ui, original, revised, confirmDraft, start } = await editDuringLocalStart();
  ui.doc.defaultView!.confirm = () => true;
  if (action !== 'remove') await checkBlocked(ui, action, original);
  start.release();
  await vi.waitFor(() => expect(ui.button('toggle-record')?.dataset.recording).toBe('true'));
  await checkBlocked(ui, action, original);
  expect(ui.button('toggle-record')?.dataset.recording).toBe('true');
  ui.click('toggle-record');
  await vi.waitFor(() => expect(ui.button('toggle-record')?.dataset.recording).toBe('false'));
  expect(await ui.exported()).toEqual(original);
  confirmDraft();
  expect((await ui.exported()).steps).toEqual(revised);

  // 用同一个入口验证恢复，避免永久禁用或无效文件造成假通过。
  if (action === 'remove') {
    ui.card('memo')!.click();
    ui.click('edit');
  }
  ui.click(action);
  if (action === 'import') {
    await chooseFile(ui);
    await vi.waitFor(() => expect(ui.card('incoming')).toBeTruthy());
    expect((await ui.exported()).steps).toEqual(replacement.steps);
  } else if (action === 'remove') expect((await ui.exported()).steps).toEqual([original.steps[1]]);
  else {
    expect(ui.doc.querySelectorAll('[data-cfg-node]')).toHaveLength(0);
    // 空稿可以没有导出入口。新增一步后从实际导出稿排除仅清空了画布的情况。
    ui.click('insert');
    ui.doc.querySelector<HTMLButtonElement>('[data-insert-type="wait"]')!.click();
    expect((await ui.exported()).steps).toMatchObject([{ type: 'wait', source: 'manual' }]);
  }
  expect(ui.actions).toEqual([]);
});

it('准备时只打开原动作不改值，录制中仍不能删除，停录后可删', async () => {
  const ui = await fixture();
  await ui.boot();
  ui.doc.defaultView!.confirm = () => true;
  await vi.waitFor(() => expect(ui.button('toggle-record')?.disabled).toBe(false));
  const start = ui.holdLocalStart();
  ui.click('toggle-record');
  await vi.waitFor(() => expect(start.held()).toBe(true));
  ui.card('memo')!.click();
  ui.click('edit');
  expect(ui.doc.querySelector<HTMLInputElement>('[data-edit-field="params.value"]')?.value).toBe('原稿');
  start.release();
  await vi.waitFor(() => expect(ui.button('toggle-record')?.dataset.recording).toBe('true'));
  await checkBlocked(ui, 'remove', draft);
  ui.click('toggle-record');
  await vi.waitFor(() => expect(ui.button('toggle-record')?.dataset.recording).toBe('false'));
  expect(await ui.exported()).toEqual(draft);
  if (!ui.visible(ui.button('remove'))) {
    ui.card('memo')!.click();
    ui.click('edit');
  }
  ui.click('remove');
  expect((await ui.exported()).steps).toEqual([draft.steps[0]]);
  expect(ui.actions).toEqual([]);
});

it('开录前已开始读取的文件在停录后才返回，不能替换当前稿', async () => {
  const ui = await fixture();
  await ui.boot();
  ui.doc.defaultView!.confirm = () => true;
  await vi.waitFor(() => expect(ui.button('toggle-record')?.disabled).toBe(false));
  const start = ui.holdLocalStart();
  let resolve!: (json: string) => void;
  const pending = new Promise<string>(done => { resolve = done; });
  const read = vi.fn(() => pending);
  ui.click('import');
  await chooseFile(ui, read);
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
  ui.click('toggle-record');
  await vi.waitFor(() => expect(start.held()).toBe(true));
  for (const action of ['clear', 'import']) {
    const control = ui.button(action);
    expect(ui.visible(control) && control?.matches(':enabled'), action).toBe(false);
  }
  start.release();
  await vi.waitFor(() => expect(ui.button('toggle-record')?.dataset.recording).toBe('true'));
  // 不做其他编辑，避免由另一笔修改碰巧作废旧导入。
  ui.click('toggle-record');
  await vi.waitFor(() => {
    expect(ui.button('toggle-record')?.dataset.recording).toBe('false');
    expect(ui.button('toggle-record')?.disabled).toBe(false);
    expect(ui.button('import')?.disabled).toBe(false);
  });
  resolve(JSON.stringify(replacement));
  await pending;
  await new Promise<void>(done => setImmediate(done));
  expect(await ui.exported()).toEqual(draft);
  expect(ui.card('incoming')).toBeNull();
  expect(ui.card('memo')).toBeTruthy();
  expect(ui.actions).toEqual([]);
});

it('录制中可插入等待并再次修改，保留旧动作与新录入内容', async () => {
  const ui = await fixture();
  await ui.boot();
  ui.doc.defaultView!.confirm = () => true;
  await vi.waitFor(() => expect(ui.button('toggle-record')?.disabled).toBe(false));
  // 没有未保存的表单时，开录本身也须保护整稿。
  const start = ui.holdLocalStart();
  ui.click('toggle-record');
  await vi.waitFor(() => expect(start.held()).toBe(true));
  for (const action of ['clear', 'import']) await checkBlocked(ui, action, draft);
  start.release();
  await vi.waitFor(() => expect(ui.button('toggle-record')?.dataset.recording).toBe('true'));
  for (const action of ['clear', 'import']) await checkBlocked(ui, action, draft);
  ui.click('insert');
  const item = (type: string) => ui.doc.querySelector<HTMLButtonElement>(`[data-insert-type="${type}"]`);
  for (const type of ['wait', 'waitUntil', 'assert']) expect(item(type)?.matches(':enabled'), type).toBe(true);
  item('wait')!.click();
  const inserted = await ui.exported();
  const wait = inserted.steps.find(step => step.type === 'wait')!;
  expect(wait).toMatchObject({ id: expect.stringMatching(/\S/), source: 'manual' });
  expect(inserted.steps.filter(step => step.id !== wait.id)).toEqual(draft.steps);
  const input = ui.edit(wait.id, '731', 'params.durationMs');
  expect(input.matches(':enabled:not([readonly])')).toBe(true);
  ui.click('save-edit');
  const expected = inserted.steps.map(step => step.id === wait.id ? { ...wait, params: { durationMs: 731 } } : step);
  expect((await ui.exported()).steps).toEqual(expected);
  ui.emit(plus);
  await vi.waitFor(() => expect(ui.doc.querySelectorAll('[data-cfg-top][data-cfg-node]')).toHaveLength(4));
  ui.click('toggle-record');
  await vi.waitFor(() => expect(ui.button('toggle-record')?.dataset.recording).toBe('false'));
  const saved = await ui.exported();
  expect(saved.steps.slice(0, 3)).toEqual(expected);
  expect(saved.steps.slice(3)).toMatchObject([{ ...plus, source: 'recorded' }]);
  expect(ui.actions).toEqual([]);
});

it('本机开录请求尚在途中只显示准备，显示就绪后首个动作立即进入正式稿', async () => {
  const ui = await fixture();
  await ui.boot();
  await vi.waitFor(() => expect(ui.button('toggle-record')?.disabled).toBe(false));
  const start = ui.holdLocalStart();
  ui.click('toggle-record');
  await vi.waitFor(() => expect(start.held()).toBe(true));
  expect(ui.button('toggle-record')?.dataset.recording).not.toBe('true');
  const before = ui.visibleText(ui.doc.body);
  expect(before).toMatch(/准备|启动中|正在启动/);
  expect(before).not.toMatch(/正在录制|停止录制|已开始录制|(?<!准备)录制中/);
  start.release();
  await vi.waitFor(() => expect(ui.button('toggle-record')?.dataset.recording).toBe('true'));
  ui.emit(fill('首个操作'));
  await vi.waitFor(() => expect(ui.visibleText(ui.doc.querySelector('[data-cfg]'))).toContain('首个操作'));
  expect(ui.preview()).toBeNull();
  ui.click('toggle-record');
  await vi.waitFor(() => expect(ui.button('toggle-record')?.dataset.recording).toBe('false'));
  expect((await ui.exported()).steps).toMatchObject([...draft.steps, fill('首个操作')]);
});

it('另一端抢先开录，本机等待拒绝时收到的预览与增量不能写入正式稿', async () => {
  const ui = await fixture();
  await ui.boot();
  await vi.waitFor(() => expect(ui.button('toggle-record')?.disabled).toBe(false));
  const start = ui.holdLocalStart();
  const otherStart = ui.owner.call('startRecording');
  ui.click('toggle-record');
  await otherStart;
  await vi.waitFor(() => expect(start.held()).toBe(true));
  ui.emit(fill('旁观内容'), plus);
  await vi.waitFor(() => expect(ui.rows().map(ui.visibleText)).toEqual([
    expect.stringContaining('旁观内容'), expect.stringContaining('增加数量'),
  ]));
  expect((await ui.exported()).steps).toEqual(draft.steps);
  start.release();
  await vi.waitFor(() => expect(start.rejected()).toBe(true));
  ui.emit(confirm);
  await vi.waitFor(() => expect(ui.rows().map(ui.visibleText)).toEqual([
    expect.stringContaining('旁观内容'), expect.stringContaining('增加数量'), expect.stringContaining('确认地址'),
  ]));
  expect(ui.button('toggle-record')?.disabled).toBe(true);
  expect((await ui.exported()).steps).toEqual(draft.steps);
  await ui.owner.call('stopRecording');
  await vi.waitFor(() => expect(ui.button('discard-recording')?.disabled).toBe(false));
  ui.click('discard-recording');
  expect((await ui.exported()).steps).toEqual(draft.steps);
  expect(ui.actions).toEqual([]);
});

it('本机等待开录回执时另一端已在录制，断线清空旁观内容、拒收旧通知并能继续编辑原稿', async () => {
  const ui = await fixture();
  await ui.boot();
  await vi.waitFor(() => expect(ui.button('toggle-record')?.disabled).toBe(false));
  const start = ui.holdLocalStart();
  ui.click('toggle-record');
  await vi.waitFor(() => expect(start.held()).toBe(true));
  await ui.owner.call('startRecording');
  ui.emit(fill('临时地址'), plus);
  await vi.waitFor(() => expect(ui.rows().map(ui.visibleText)).toEqual([
    expect.stringContaining('临时地址'), expect.stringContaining('增加数量'),
  ]));
  expect(ui.button('toggle-record')?.dataset.recording).not.toBe('true');
  expect(await ui.exported()).toMatchObject({ steps: draft.steps, shots: draft.shots });
  const late = await start.disconnect();
  expect(late.frames).toMatchObject([
    { event: 'recording-preview', data: { phase: 'live', events: [] } },
    { event: 'recording', data: fill('临时地址') }, { event: 'recording', data: plus },
  ]);
  const cleared = () => {
    expect(ui.rows()).toHaveLength(0);
    expect(ui.visibleText(ui.doc.querySelector('[data-cfg]'))).not.toMatch(/临时地址|增加数量/);
    expect(ui.button('append-recording')?.disabled).not.toBe(false);
    expect(ui.button('toggle-record')?.dataset.recording).not.toBe('true');
  };
  await vi.waitFor(cleared);
  ui.emit(confirm);
  expect(await ui.owner.call('stopRecording')).toMatchObject([fill('临时地址'), plus, confirm]);
  expect(await ui.exported()).toMatchObject({ steps: draft.steps, shots: draft.shots });
  const field = ui.edit('memo', '断线后修订');
  late.deliverLate();
  cleared();
  expect(field.value).toBe('断线后修订');
  ui.click('save-edit');
  const saved = await ui.exported();
  expect(saved.steps).toEqual([draft.steps[0], { ...draft.steps[1], params: { value: '断线后修订' } }]);
  expect(saved.shots?.s1).toBe(originalImage);
  cleared();
  expect(ui.actions).toEqual([]);
});

it.each(['append-recording', 'discard-recording'])('完整终批后、空闲通知之前断线仍可 %s', async action => {
  const ui = await fixture();
  await ui.boot();
  await ui.owner.call('startRecording');
  ui.emit(plus);
  await vi.waitFor(() => expect(ui.visibleText(ui.preview())).toContain('增加数量'));
  ui.tail(fill('终批'));
  const closed = ui.dropAfterComplete();
  await ui.owner.call('stopRecording');
  await closed;
  await vi.waitFor(() => {
    expect(ui.visibleText(ui.preview())).toContain('终批');
    expect(ui.button(action)?.disabled).toBe(false);
  });
  ui.click(action);
  expect(ui.preview()).toBeNull();
  const expected = action === 'append-recording' ? [...draft.steps, plus, fill('终批')] : draft.steps;
  expect((await ui.exported()).steps).toMatchObject(expected);
  expect(ui.actions).toEqual([]);
});

it('仅有合法循环次数尚未保存时也必须先处理编辑，再追加停录结果', async () => {
  const initial: Script = { ...draft, steps: [
    { id: 'batch', type: 'repeat', source: 'agent', control: { kind: 'while', name: '订单批次', loopCount: 2 },
      children: [draft.steps[0]] },
    draft.steps[1],
  ] };
  const ui = await fixture(initial);
  await ui.boot();
  const field = ui.edit('batch', '4', 'control.loopCount');
  expect(field.value).toBe('4');
  await ui.owner.call('startRecording');
  ui.emit(plus);
  await vi.waitFor(() => expect(ui.visibleText(ui.preview())).toContain('增加数量'));
  await ui.owner.call('stopRecording');
  await vi.waitFor(() => expect(ui.button('append-recording')).toBeTruthy());
  const pending = ui.button('append-recording')!;
  pending.click();
  expect(ui.visibleText(ui.doc.body) + pending.title).toMatch(/先.{0,10}(保存|取消)|保存.{0,6}取消/);
  expect(ui.doc.querySelector<HTMLInputElement>('[data-edit-field="control.loopCount"]')?.value).toBe('4');
  expect((await ui.exported()).steps).toEqual(initial.steps);
  expect(ui.visibleText(ui.preview())).toContain('增加数量');
  ui.click('save-edit');
  ui.click('append-recording');
  const saved = await ui.exported();
  expect(saved.steps).toMatchObject([
    { id: 'batch', control: { kind: 'while', name: '订单批次', loopCount: 4 }, children: [draft.steps[0]] },
    draft.steps[1], plus,
  ]);
  expect(ui.actions).toEqual([]);
});
