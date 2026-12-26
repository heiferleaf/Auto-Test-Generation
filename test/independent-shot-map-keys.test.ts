import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { build } from 'esbuild';
import { PNG } from 'pngjs';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { runCli } from '../src/cli';
import { importScript, parseShotsMap } from '../src/script/io';
import type { SessionSnapshot } from '../src/session/shared-state';
import { RpcClient } from '../src/transport/rpc-client';
import type { Script, Step } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { UiShell } from '../src/ui/shell';
import { exposeIndependentDom, independentDom } from './helpers/independent-dom';

const ids = ['open', 'note', 'schema', 'app', 'steps', 'createdAt', '__proto__', 'constructor', 'shots', 'toString'];
const leaf = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { testId: id } });
const draft: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: '订单' }, note: '不应作为配图', createdAt: '2026-11-25',
  steps: [{ id: 'guard', type: 'assert', source: 'agent', expect: { kind: 'expr', value: 'false' } }, ...ids.map(leaf)],
};

// Give each key a distinct image and create __proto__ as an ordinary own JSON property.
function pixel(index: number) {
  const png = new PNG({ width: 1, height: 1 });
  png.data.set([index, 32, 128, 255]);
  return PNG.sync.write(png);
}
const image = (index: number) => 'data:image/png;base64,' + pixel(index).toString('base64');
const shots = Object.fromEntries(ids.map((id, index) => [id, image(index)]));
const withOldImage = { ...shots, retired: image(100) };
const entries = (map?: Script['shots']) => Object.entries(map ?? {}).sort(([a], [b]) => a.localeCompare(b));
const checkImages = (map?: Script['shots']) => expect.soft(entries(map)).toEqual(entries(shots));

afterEach(() => { vi.unstubAllGlobals(); });

it('整稿、侧车和扁平图表均保留原始步骤编号，无图脚本的元数据不生成配图', () => {
  const complete = importScript(JSON.stringify({ ...draft, shots }));
  checkImages(parseShotsMap(complete));
  checkImages(parseShotsMap({ shots }));
  checkImages(parseShotsMap(JSON.parse(JSON.stringify(shots))));
  expect(entries(parseShotsMap(importScript(JSON.stringify(draft))))).toEqual([]);
});

const unexpected = () => { throw new Error('Unexpected application operation'); };
const offline = {
  connect: unexpected, disconnect: unexpected, listTargets: () => [], selectTarget: unexpected,
  click: unexpected, fill: unexpected, hover: unexpected, select: unexpected, wait: unexpected,
  snapshot: unexpected, query: unexpected, eval: unexpected, locateVisual: unexpected,
  startRecording: unexpected, stopRecording: unexpected, screenshot: unexpected, playback: unexpected,
};

it('初始稿在首次渲染前即可读取和导出有效步骤截图，忽略已删步骤的图', () => {
  const dom = independentDom('<div id="app"></div>');
  onTestFinished(() => dom.window.close());
  exposeIndependentDom(dom);
  const script = { ...draft, shots: withOldImage };
  const ui = new UiShell({ kernel: offline, mount: document.getElementById('app')!, script });
  checkImages(ui.getScript().shots);
  checkImages(JSON.parse(ui.exportScript()).shots);
  ui.importScript(JSON.stringify(draft));
  expect(entries(ui.getScript().shots)).toEqual([]);
  for (const sidecar of [withOldImage, { shots: withOldImage }]) {
    ui.importScript(JSON.stringify(draft), JSON.stringify(sidecar));
    checkImages(ui.getScript().shots);
    checkImages(JSON.parse(ui.exportScript()).shots);
  }
});

// The first assertion fails before any click. Each remaining image must survive the real
// workbench request, the service's terminal snapshot and a fresh client's read of that run.
it('带图文件经工作台运行后，未执行步骤在发送稿和新客户端读取的共享稿中保留原图', async () => {
  const received: Script[] = [];
  const clicks: string[] = [];
  const readExpression = vi.fn(async (code: string) => code === 'false' ? false : unexpected());
  const adapter: BridgeAdapter = {
    ...offline, connect: async () => {}, disconnect: async () => {},
    getConnectionState: () => ({ connected: true, connectedPort: 9222 }),
    listTargets: () => [{ id: 'orders', type: 'page', title: '订单' }],
    startPick: unexpected, cancelPick: unexpected,
    readExpression,
    click: async locator => { clicks.push(locator.testId!); },
    screenshot: async () => pixel(101),
    playback: (script, onStep, fromStepId) => {
      received.push(script);
      return runCli({ adapter, script, onStep, fromStepId });
    },
  };
  const http = createServer();
  const bridge = attachKernelBridge(http, 9222, adapter);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const host = '127.0.0.1:' + (http.address() as AddressInfo).port;
  const dom = independentDom(readFileSync('src/ui/index.html', 'utf8'), 'http://' + host);
  onTestFinished(async () => {
    await bridge.close();
    dom.window.close();
    await new Promise<void>(resolve => http.close(() => resolve()));
  });
  exposeIndependentDom(dom);
  dom.window.WebSocket = WebSocket;
  const bundle = await build({ entryPoints: ['src/ui/app.ts'], bundle: true, platform: 'browser', write: false });
  dom.window.eval(bundle.outputFiles[0].text);
  const button = (action: string) => document.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!;
  await vi.waitFor(() => expect(button('toggle-record')?.disabled).toBe(false));
  button('import').click();
  const file = document.querySelector<HTMLInputElement>('[data-import-file]')!;
  const json = JSON.stringify({ ...draft, shots: withOldImage });
  Object.defineProperty(file, 'files', { value: [{ name: 'keys.json', text: async () => json }] });
  file.dispatchEvent(new Event('change', { bubbles: true }));
  const guard = () => document.querySelector<HTMLElement>('[data-cfg-node="guard"]');
  await vi.waitFor(() => expect(guard()).toBeTruthy());
  button('run-all').click();
  await vi.waitFor(() => {
    expect(guard()?.dataset.cfgStatus).toBe('fail');
    expect(button('run-all').disabled).toBe(false);
  });
  expect(received).toHaveLength(1);
  expect(readExpression.mock.calls).toEqual([['false']]);
  checkImages(received[0].shots);
  const reader = new RpcClient('ws://' + host + '/kernel-ws', { createSocket: url => new WebSocket(url) });
  try {
    const state = await reader.call<SessionSnapshot>('session.state');
    expect(state.run?.steps).toEqual({ guard: 'fail' });
    checkImages(state.script?.shots);
  } finally { reader.close(); }
  expect(clicks).toEqual([]);
}, 15_000);
