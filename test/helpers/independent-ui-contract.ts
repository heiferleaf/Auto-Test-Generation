import { temporaryReports } from './temporary-reports';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import WebSocket, { WebSocketServer } from 'ws';
import type { Page } from 'playwright';
import { vi } from 'vitest';
import { independentDom, exposeIndependentDom } from './independent-dom';
import type { Script, Step } from '../../src/types/step';
import type { RunResult } from '../../src/types/run';
import type { TargetInfo } from '../../src/cdp/targets';

export const testRoot = fileURLToPath(new URL('../../', import.meta.url));
export const candidateRoot = resolve(process.env.INDEPENDENT_UI_ROOT ?? testRoot);
export const contractReports = temporaryReports();
export const identity = '独立内嵌支付窗口 · 录制范围';
const targets = [
  { id: 'main', type: 'page', title: '独立主业务窗口 · 受控测试', url: 'app://owned/main' },
  { id: 'nested', type: 'webview', title: identity, url: 'app://owned/nested' },
];
const png = readFileSync(join(testRoot, 'test/fixtures/independent-png/red-2x1-stored.png'));
let bundle: Promise<string> | undefined;

function candidateBundle() {
  return bundle ??= (async () => {
    const compiled = await build({ entryPoints: [join(candidateRoot, 'src/ui/app.ts')], bundle: true, format: 'iife', platform: 'browser', target: 'es2020', write: false });
    return compiled.outputFiles[0].text;
  })();
}

/** Only transport responses are fixtures; app.boot and all UI callbacks are production code. */
export async function contractServer(targetCount = 2, capture?: (options: any) => Promise<Buffer>, locate?: (locator: any) => Promise<any>, listedTargets?: Promise<TargetInfo[]>) {
  const js = await candidateBundle();
  const selectedTargets = targetCount === 1 ? [targets[1]] : targets;
  const http = createServer((request, response) => {
    const app = request.url?.startsWith('/app.js');
    response.writeHead(200, { 'Content-Type': app ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8' });
    response.end(app ? js : readFileSync(join(candidateRoot, 'src/ui/index.html')));
  });
  const ws = new WebSocketServer({ server: http, path: '/kernel-ws' });
  const requests: Array<{ id: number; method: string; args: any[] }> = [];
  let hold = false;
  let playbackResult: any = { ok: true };
  let playbackHandler: ((script: Script, fromStepId?: string) => Promise<RunResult>) | undefined;
  const held: Array<{ socket: WebSocket; id: number }> = [];
  let state: any = { sessionId: 'owned-ui-contract', revision: 1, connected: true, connectedPort: 9123, mode: 'idle', targets: selectedTargets };
  const emit = (event: string, data: unknown) => {
    for (const socket of ws.clients) if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'event', event, data }));
  };
  const publish = (patch: any) => { state = { ...state, ...patch, revision: state.revision + 1 }; emit('session-state', state); };
  ws.on('connection', socket => {
    socket.send(JSON.stringify({ type: 'event', event: 'session-state', data: state }));
    socket.on('message', async raw => {
      try {
      const request = JSON.parse(raw.toString()); requests.push(request);
      if (request.method === 'playback' && hold) { held.push({ socket, id: request.id }); return; }
      let result: unknown;
      if (request.method === 'listTargets') result = listedTargets ? await listedTargets : selectedTargets;
      if (request.method === 'session.state') result = state;
      if (request.method === 'captureStepShot' || request.method === 'locateHighlight') {
        const locator = request.method === 'captureStepShot' ? request.args?.[0]?.highlight : request.args?.[0];
        if (!locator || typeof locator !== 'object' || !Object.keys(locator).length) {
          throw new Error('Missing highlight locator for ' + request.method);
        }
      }
      if (request.method === 'screenshot' || request.method === 'captureStepShot') {
        const bytes = capture ? await capture(request.args?.[0] ?? {}) : png;
        result = { __base64: bytes.toString('base64') };
      }
      if (request.method === 'locateVisual' || request.method === 'locateHighlight') {
        result = locate ? await locate(request.args?.[0]) : { x: 0, y: 0, width: 2, height: 1, visible: true, inViewport: true };
      }
      if (request.method === 'startRecording') publish({ mode: 'recording' });
      if (request.method === 'stopRecording') { publish({ mode: 'idle' }); result = []; }
      if (request.method === 'playback') result = playbackHandler
        ? await playbackHandler(request.args[0], request.args[1] ?? undefined)
        : playbackResult;
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: request.id, ok: true, result }));
      } catch (error) {
        if (socket.readyState === WebSocket.OPEN) {
          const id = JSON.parse(raw.toString()).id;
          socket.send(JSON.stringify({ id, ok: false, error: error instanceof Error ? error.message : String(error) }));
        }
      }
    });
  });
  http.listen(0, '127.0.0.1'); await once(http, 'listening');
  const address = http.address(); if (!address || typeof address === 'string') throw new Error('Owned fixture unavailable');
  return {
    url: `http://127.0.0.1:${address.port}/?live=1&cdp=9123`, requests, emit,
    holdPlayback() { hold = true; },
    setPlaybackResult(result: any) { playbackResult = result; },
    setPlaybackHandler(handler: NonNullable<typeof playbackHandler>) { playbackHandler = handler; },
    releasePlayback() { hold = false; for (const item of held.splice(0)) if (item.socket.readyState === WebSocket.OPEN) item.socket.send(JSON.stringify({ id: item.id, ok: true, result: playbackResult })); },
    html: () => readFileSync(join(candidateRoot, 'src/ui/index.html'), 'utf8'), js,
    async close() {
      for (const socket of ws.clients) socket.terminate();
      await new Promise<void>(resolve => ws.close(() => resolve()));
      await new Promise<void>(resolve => http.close(() => resolve()));
    },
  };
}

export const fullLocator = {
  role: 'status', name: '付款状态', testId: 'payment-state', text: '订单', textExact: false,
  css: '#checkout > section.payment[data-screen="payment"] > output[data-testid="payment-state"]',
  xpath: '//*[@id="checkout"]/section[@data-screen="payment"]/output[@data-testid="payment-state"]',
};
export const scriptOf = (step: Step): Script => ({ schema: 'electron-auto-test/step/v1', app: { name: 'Independent condition contract' }, steps: [step] });

/** DOM import/export simulates file bytes at the native file-input/download boundary only. */
export async function contractDom(targetCount = 2, capture?: (options: any) => Promise<Buffer>, options: { listedTargets?: Promise<TargetInfo[]>; socket?: new (url: string) => WebSocket } = {}) {
  const server = await contractServer(targetCount, capture, undefined, options.listedTargets);
  const dom = independentDom(server.html(), server.url); exposeIndependentDom(dom);
  dom.window.WebSocket = options.socket ?? WebSocket;
  dom.window.Blob = Blob;
  const downloads: Blob[] = [];
  dom.window.URL.createObjectURL = (blob: Blob) => { downloads.push(blob); return 'blob:owned-ui-contract'; };
  dom.window.URL.revokeObjectURL = () => {};
  dom.window.HTMLAnchorElement.prototype.click = () => {};
  dom.window.eval(server.js);
  const click = (action: string) => {
    const control = dom.window.document.querySelector(`[data-action="${action}"]`) as HTMLButtonElement;
    if (!control || control.disabled) throw new Error(`Unavailable public control: ${action}`);
    control.click();
  };
  return {
    dom, document: dom.window.document as Document, requests: server.requests, emit: server.emit, click,
    setPlaybackHandler: server.setPlaybackHandler,
    import(script: Script) {
      click('import');
      const input = dom.window.document.querySelector('[data-import-file]');
      Object.defineProperty(input, 'files', { configurable: true, value: [{ name: 'conditions.json', text: async () => JSON.stringify(script) }] });
      input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    },
    async exported() {
      const before = downloads.length; click('export');
      await vi.waitFor(() => { if (downloads.length !== before + 1) throw new Error('Export did not download exactly once'); });
      return JSON.parse(await downloads[before].text());
    },
    set(path: string, value: string) {
      const field = dom.window.document.querySelector(`[data-edit-field="${path}"]`) as HTMLInputElement;
      if (!field) throw new Error(`Missing public field: ${path}`);
      field.value = value; field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    },
    async close() { dom.window.close(); await server.close(); },
  };
}

export async function browserImport(page: Page, script: Script) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('[data-action="import"]').click()]);
  await chooser.setFiles({ name: 'conditions.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(script)) });
  await page.locator(`[data-cfg-node="${script.steps[0].id}"]`).waitFor();
}

export async function browserExport(page: Page) {
  const [downloaded] = await Promise.all([page.waitForEvent('download'), page.locator('[data-action="export"]').click()]);
  return JSON.parse(readFileSync((await downloaded.path())!, 'utf8'));
}
