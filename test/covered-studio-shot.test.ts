import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import type { InteractionEvent } from '../src/recorder/recorder';
import type { Locator, Script } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { contractDom } from './helpers/independent-ui-contract';

const raw = readFileSync('test/fixtures/independent-png/red-2x1-stored.png');
const marked = readFileSync('test/fixtures/independent-png/blue-2x1-stored.png');
const target = 'orders';
const locator = { role: 'button', name: '确认订单' };
const event: InteractionEvent = { type: 'click', target, locator };
const buttonInfo = { ...locator, tag: 'button', text: locator.name, visible: true };
const matches = (candidate?: Locator) => candidate?.role === locator.role && candidate.name === locator.name;

it.each(['编辑', '录制'])('%s补拍遇到阻挡时保留步骤，只有恢复后新拍的标框图进入导出稿', async mode => {
  // 用户点击后引导层可先于录制补拍出现。两张有效 PNG 标识设备返回的两种画面。
  let covered = true;
  const photos: Array<{ covered: boolean; target?: string; highlight?: Locator }> = [];
  async function capture(options?: { target?: string; highlight?: Locator }, strict = false) {
    photos.push({ covered, target: options?.target, highlight: options?.highlight });
    if (!covered && options?.target === target && matches(options.highlight)) return marked;
    if (strict) throw new Error('无法确认目标高亮');
    return raw;
  }
  const events: InteractionEvent[] = [];
  let record: ((value: InteractionEvent) => void) | undefined;
  const unexpected = vi.fn((): never => { throw new Error('补拍不应操作软件'); });
  const adapter: BridgeAdapter = {
    async connect() {}, async disconnect() {}, selectTarget() {},
    getConnectionState: () => ({ connected: true, connectedPort: 9123 }),
    listTargets: () => [{ id: target, type: 'page', title: '订单' }],
    screenshot: options => capture(options as Parameters<typeof capture>[0]),
    captureRunScene: (options, framing) => capture(options, framing === 'required' || framing === 'editor'),
    captureClickScene: (highlight, target) => capture({ highlight, target }, true),
    // 被盖住的后台按钮仍可能在候选清单中。读到它不代表现场能标框。
    snapshot: async () => [buttonInfo],
    query: async candidate => matches(candidate) ? buttonInfo : null,
    locateVisual: async candidate => ({
      x: 0, y: 0, width: 1, height: 1, visible: !covered && matches(candidate), inViewport: true,
    }),
    startRecording(listener) { record = listener; },
    stopRecording: async () => events,
    click: unexpected, fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected,
    playback: unexpected, eval: unexpected,
    startPick: unexpected, cancelPick: unexpected,
  };
  const http = createServer();
  const bridge = attachKernelBridge(http, 9123, adapter);
  const sockets: WebSocket[] = [];
  onTestFinished(async () => {
    for (const socket of sockets) socket.terminate();
    try { await bridge.close(); }
    finally {
      vi.unstubAllGlobals();
      if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
    }
  });
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const host = '127.0.0.1:' + (http.address() as AddressInfo).port;
  const session = createLiveSession(undefined, { workbenchUrl: 'http://' + host });
  onTestFinished(() => session.dispose());
  const publicPhoto = () => dispatchTool('page.screenshot', { targetId: target, highlight: locator }, session);
  expect(await publicPhoto()).toMatchObject({ ok: true, data: { pngBase64: raw.toString('base64') } });
  expect(photos.splice(0)).toEqual([{ covered: true, target, highlight: locator }]);

  // 网页自己的 WsKernel 连接真实桥。等这一轮回执抵达再撤去阻挡，避免提前查稿误判缺图。
  const pending = new Set<number>();
  class StudioSocket extends WebSocket {
    constructor() {
      super('ws://' + host + '/kernel-ws');
      sockets.push(this);
      const send = this.send.bind(this);
      this.send = (raw: unknown) => {
        pending.add(JSON.parse(String(raw)).id);
        send(String(raw));
      };
      this.on('message', raw => pending.delete(JSON.parse(String(raw)).id));
    }
  }
  const app = await contractDom(1, undefined, { socket: StudioSocket });
  onTestFinished(app.close);
  const button = () => app.document.querySelector<HTMLButtonElement>('[data-action="toggle-record"]');
  const card = (id: string) => app.document.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`);
  await vi.waitFor(() => expect(button()?.disabled).toBe(false));
  const ids = ['first', 'second'];
  if (mode === '编辑') {
    app.import({ schema: 'electron-auto-test/step/v2', app: { name: '订单' },
      steps: ids.map(id => ({ id, type: 'click', source: 'agent', target, locator: { ...locator, name: '查看订单' } })),
    });
    await vi.waitFor(() => expect(card('second')).toBeTruthy());
  } else {
    app.click('toggle-record');
    await vi.waitFor(() => expect(button()?.dataset.recording).toBe('true'));
  }
  for (const id of ids) {
    covered = id === 'first';
    const before = photos.length;
    if (mode === '编辑') {
      card(id)!.click();
      app.click('edit');
      app.set('locator.name', locator.name);
      app.click('save-edit');
    } else {
      events.push(event);
      record!(event);
    }
    await vi.waitFor(() => {
      expect(photos.length).toBeGreaterThan(before);
      expect(pending.size).toBe(0);
    });
    for (const photo of photos.slice(before)) expect(photo.covered).toBe(covered);
    if (covered && mode === '编辑') {
      const edited: Script = await app.exported();
      expect(edited.steps[0]).toMatchObject({ id, ...event });
      expect.soft(edited.shots?.[id]).toBeUndefined();
    } else if (covered) {
      const selected = app.document.querySelector<HTMLElement>('[data-cfg-node][data-cfg-selected="true"]');
      expect(selected?.textContent).toContain(locator.name);
      expect.soft(selected?.dataset.cfgShot).not.toBe('has');
      const picture = app.document.querySelector('[data-stage] img')?.getAttribute('src') ?? '';
      expect.soft(picture).not.toContain(raw.toString('base64'));
      expect(button()?.dataset.recording).toBe('true');
    }
  }
  if (mode === '录制') {
    app.click('toggle-record');
    await vi.waitFor(() => expect(button()?.dataset.recording).toBe('false'));
  }
  const saved = 'data:image/png;base64,' + marked.toString('base64');
  const draft: Script = await app.exported();
  expect(draft.steps).toMatchObject([event, event]);
  const [first, second] = draft.steps.map(step => step.id);
  expect(first).not.toBe(second);
  if (mode === '编辑') expect([first, second]).toEqual(ids);
  for (const photo of photos) expect([photo.target, photo.highlight]).toEqual([target, locator]);
  expect(draft.shots).toEqual({ [second]: saved });
  expect(JSON.stringify(draft)).not.toContain(raw.toString('base64'));
  expect(unexpected).not.toHaveBeenCalled();
}, 15_000);
