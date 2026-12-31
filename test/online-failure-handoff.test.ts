import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import type { CdpConnectionState } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import type { SessionSnapshot } from '../src/session/shared-state';
import { RpcClient } from '../src/transport/rpc-client';
import type { Script } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { contractDom, testRoot } from './helpers/independent-ui-contract';

const png = (name: string) => readFileSync(join(testRoot, 'test/fixtures/independent-png', name + '-stored.png'));
const urlOf = (bytes: Buffer) => 'data:image/png;base64,' + bytes.toString('base64');
const original = png('red-1x2'), before = png('red-2x1'), scene = png('blue-2x1');
const reason = '订单 731 已过期';
const region = { x: 1, y: 0, width: 1, height: 1, visible: true, inViewport: true, viewportWidth: 2, viewportHeight: 1 };
const draft: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: '订单' },
  steps: [
    { id: 'open', type: 'click', source: 'agent', locator: { testId: 'open-order' } },
    { id: 'submit', type: 'click', source: 'agent', locator: { testId: 'submit-order' } },
    { id: 'print', type: 'click', source: 'agent', locator: { testId: 'print-receipt' } },
  ],
  shots: { open: urlOf(original), submit: urlOf(original), print: urlOf(original) },
};

// 两个独立网页只替换 WebSocket 地址，记录各自实际收到的消息，包括随后被更新覆盖的终态。
async function workbench(address: string, label: string) {
  const states: SessionSnapshot[] = [];
  const requests: number[] = [];
  const replies: unknown[] = [];
  const sockets: WebSocket[] = [];
  class ObservedSocket extends WebSocket {
    constructor() {
      super(address);
      sockets.push(this);
      const send = this.send.bind(this);
      this.send = (raw: unknown) => {
        const request = JSON.parse(String(raw));
        if (request.method === 'playback') requests.push(request.id);
        send(String(raw));
      };
      this.on('message', raw => {
        const message = JSON.parse(String(raw));
        if (message.event === 'session-state') states.push(message.data);
        if (requests.includes(message.id)) replies.push(message);
      });
    }
  }
  const app = await contractDom(1, undefined, { socket: ObservedSocket });
  onTestFinished(async () => {
    for (const socket of sockets) socket.terminate();
    await app.close();
  });
  const doc = app.document;
  const status = (id: string) => doc.querySelector('[data-cfg-node="' + id + '"]')?.getAttribute('data-cfg-status');
  const visible = (selector: string) => {
    const element = doc.querySelector<HTMLElement>(selector);
    if (!element || element.closest('[hidden], [aria-hidden="true"]')) return null;
    for (let node: HTMLElement | null = element; node; node = node.parentElement) {
      const style = app.dom.window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return null;
    }
    return element;
  };
  const text = (selector: string) => visible(selector)?.textContent ?? '';
  await vi.waitFor(() => {
    expect(text('[data-conn-status]')).toBe('已连接');
    expect(status('submit')).toBe('pending');
  });
  expect(await app.exported()).toEqual(draft);
  return { label, app, visible, status, text, states, requests, replies };
}

it.each(['取像前掉线', '取像后复核时掉线', '软件仍在线'])('%s，发起端和旁观端首次获知终态时只展示本轮取得的失败证据', async scenario => {
  const lost = scenario !== '软件仍在线';
  const missing = scenario === '取像前掉线';
  const evidence: unknown[] = [];
  let captured = false;
  const clicks: string[] = [];
  let rejectOrder!: () => void;
  const pending = new Promise<void>(resolve => { rejectOrder = resolve; });
  let rejected = false;
  let connection: CdpConnectionState = { connected: true, connectedPort: 9123 };
  const listeners = new Set<(state: CdpConnectionState) => void>();
  const unexpected = () => { throw new Error('意外的业务操作'); };
  const capture = async () => {
    if (!connection.connected) throw new Error('软件已断开，无法再截图');
    if (!rejected) return before;
    captured = true;
    evidence.push('captured');
    return scene;
  };
  const adapter: BridgeAdapter = {
    getConnectionState: () => connection,
    onConnectionChanged(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    connect: async () => {}, disconnect: async () => {},
    listTargets: () => connection.connected ? [{ id: 'main', type: 'page', title: '订单' }] : [],
    selectTarget() {},
    click: async locator => {
      clicks.push(locator.testId!);
      if (locator.testId === 'submit-order') {
        await pending;
        rejected = true;
        throw new Error(reason);
      }
    },
    captureClickScene: capture, captureRunScene: capture, screenshot: capture,
    locateVisual: async (locator, purpose) => {
      if (!rejected) return { ...region, x: 0 };
      evidence.push([locator, purpose]);
      if (locator.testId !== 'submit-order') return { ...region, x: 0 };
      if (!lost || (!missing && !captured)) return region;
      connection = { connected: false };
      for (const notify of listeners) notify(connection);
      throw new Error('软件已断开，无法取得高亮坐标');
    },
    playback: (script, onStep, fromStepId) => runCli({ adapter, script, onStep, fromStepId }),
    query: unexpected, fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected,
    snapshot: unexpected, eval: unexpected, startRecording: unexpected, stopRecording: unexpected,
    startPick: unexpected, cancelPick: unexpected,
  };
  const server = createServer();
  const bridge = attachKernelBridge(server, 9123, adapter);
  onTestFinished(async () => {
    rejectOrder();
    try { await bridge.close(); }
    finally {
      vi.unstubAllGlobals();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const address = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/kernel-ws';
  const loader = new RpcClient(address, { createSocket: url => new WebSocket(url) });
  try { await loader.call('loadScript', [draft]); } finally { loader.close(); }
  const owner = await workbench(address, '发起端');
  const watcher = await workbench(address, '旁观端');
  const clients = [owner, watcher];
  owner.app.click('run-all');
  try {
    await vi.waitFor(() => {
      expect(clicks).toEqual(['open-order', 'submit-order']);
      for (const ui of clients) {
        expect(ui.status('open'), ui.label).toBe('pass');
        expect(ui.status('submit'), ui.label).toBe('running');
      }
    });
  } finally { rejectOrder(); }
  await vi.waitFor(() => {
    expect(owner.replies).toHaveLength(1);
    for (const ui of clients) expect(ui.states.at(-1)?.mode, ui.label).toBe('idle');
  });
  await setImmediate();
  const result = { ok: false, failedStepId: 'submit', error: expect.stringContaining(reason) };
  expect(owner.replies[0]).toMatchObject({ ok: true, result });
  const locate = [{ testId: 'submit-order' }, 'highlight'];
  expect(evidence).toEqual(missing ? [locate] : [locate, 'captured', locate]);
  const final = bridge.getState();
  expect(final).toMatchObject({ mode: 'idle', connected: !lost, run: { status: 'failed', result } });
  for (const ui of clients) {
    const endings = ui.states.filter(state => state.run && (state.run.status !== 'running' || state.run.result));
    expect(endings.length, ui.label).toBeGreaterThan(0);
    for (const { run } of endings) {
      expect.soft(run, ui.label).toMatchObject({
        id: final.run!.id, status: 'failed', result, steps: { open: 'pass', submit: 'fail' },
        failure: { stepId: 'submit' },
      });
      if (missing) {
        expect.soft(run?.failure?.pngBase64, ui.label).toBeUndefined();
        expect.soft(run?.failure?.error ?? '', ui.label).toMatch(/截图|取图|取像|画面|配图|失败现场/);
      } else expect.soft(run?.failure?.pngBase64, ui.label).toBe(scene.toString('base64'));
      if (lost) {
        expect.soft(run?.failure?.rect, ui.label).toBeUndefined();
        expect.soft(run?.failure?.error ?? '', ui.label).toMatch(/断开|未连接|高亮|坐标|定位/);
      } else expect.soft(run?.failure?.rect, ui.label).toMatchObject(region);
    }
    expect.soft(ui.states.at(-1)?.run, ui.label).toEqual(final.run);
    expect.soft(ui.text('[data-conn-status]'), ui.label).toMatch(lost ? /未连接|断开|掉线|失联/ : /已连接/);
    expect.soft(['open', 'submit', 'print'].map(ui.status), ui.label).toEqual(['pass', 'fail', 'pending']);
    expect.soft(ui.text('[data-run-notice]'), ui.label).toContain(reason);
    expect.soft(ui.text('[data-run-notice]'), ui.label).not.toMatch(/未确认|待核实|不确定/);
    const stage = '[data-stage][data-preview-step="submit"]';
    if (missing) {
      expect.soft(ui.visible(stage), ui.label).toBeTruthy();
      expect.soft(ui.visible(stage)?.getAttribute('data-failure-capture'), ui.label).not.toBe('ready');
      expect.soft(ui.visible('[data-stage] img'), ui.label).toBeNull();
      expect.soft(ui.text(stage), ui.label).toMatch(/截图|取图|取像|画面|配图|失败现场/);
      expect.soft(ui.text(stage), ui.label).toMatch(/无法|未能|没有|无图|缺失|未取得|未获取|不可用|断开|未连接|截图失败/);
    } else {
      expect.soft(ui.visible(stage + '[data-failure-capture="ready"] img')?.getAttribute('src'), ui.label).toBe(urlOf(scene));
    }
    const highlight = ui.visible('[data-stage] [data-highlight-step]');
    if (lost) {
      expect.soft(highlight, ui.label).toBeNull();
      if (!missing) expect.soft(ui.text('[data-scene-notice]'), ui.label).toMatch(/高亮|坐标|定位|目标区域/);
    } else {
      expect.soft(highlight?.matches('[data-highlight-step="submit"].is-fail'), ui.label).toBe(true);
      expect.soft(highlight?.style, ui.label).toMatchObject({ left: '1px', top: '0px', width: '1px', height: '1px' });
    }
    const saved: Script = await ui.app.exported();
    expect.soft(saved.steps, ui.label).toEqual(draft.steps);
    // 首步已成功更新，第二步确认失败后旧图失效，未走的第三步仍保留原图。
    expect.soft(saved.shots, ui.label).toEqual({ open: urlOf(before), print: urlOf(original) });
    expect.soft(JSON.stringify(saved), ui.label).not.toContain(scene.toString('base64'));
  }
  expect(owner.requests).toHaveLength(1);
  expect(watcher.requests).toHaveLength(0);
  expect(clicks).toEqual(['open-order', 'submit-order']);
}, 15_000);
