import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { RECORD_DRAIN } from '../src/recorder/inject';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { JSDOM } from './helpers/dom';

it.each(['枚举完成后停录', '枚举期间收到停录请求'])('已启用的独立页面输入后关闭，%s，即使另一页正常排空也不得把部分历史交付为完整稿', async phase => {
  const server = createServer();
  const adapter = new PlaywrightCdpAdapter();
  const stop = vi.spyOn(adapter, 'stopRecording');
  const clients: RpcClient[] = [];
  let bridge: ReturnType<typeof attachKernelBridge> | undefined;
  let releaseListing!: () => void, releaseDispose!: () => void, refreshing: Promise<unknown> | undefined;
  const heldListing = new Promise<void>(resolve => { releaseListing = resolve; });
  const heldDispose = new Promise<void>(resolve => { releaseDispose = resolve; });
  let blockListing = false, blockDispose = false;
  function host(id: string, getContext: () => unknown) {
    const { window } = new JSDOM(
      `<button data-testid="${id}-first">打开</button><input data-testid="note"><button data-testid="retry">重试</button>`,
      { runScripts: 'outside-only' },
    );
    let closed = false, stopped = false;
    const active = () => window.eval('window.__recActive === true');
    const page = new EventEmitter();
    const frame = {};
    function enterNote(value: string) {
      const input = window.document.querySelector('input')!;
      input.focus();
      input.value = value;
      input.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
      input.blur();
    }
    return Object.assign(page, {
      id, window, enterNote, context: getContext, title: async () => id, url: () => `https://fixture.invalid/${id}`,
      isClosed: () => closed,
      mainFrame: () => frame, frames: () => [frame],
      addInitScript: async () => ({
        dispose: async () => {
          if (id !== 'main' || !blockDispose) return;
          blockDispose = false;
          await heldDispose;
        },
      }),
      depart() { closed = true; page.emit('close'); },
      evaluate: async (source: string) => {
        if (closed) throw new Error('Page closed');
        // 每轮命令携带不同的归属信息。标记只定位请求，执行原脚本并核对文档真的停止采集。
        const stopping = id === 'main' && source.includes('/*atg-record-stop*/') && active();
        if (stopping && !stopped && refreshing) {
          enterNote('主页面确认的尾批');
        }
        const value = await window.eval(source);
        if (stopping && !active()) stopped = true;
        return value;
      },
    });
  }
  const main = host('main', (): unknown => context), detail = host('detail', (): unknown => context);
  const context = {
    pages: () => [main, detail].filter(page => !page.isClosed()),
    newCDPSession: async (page: typeof main) => ({
      send: async () => ({ targetInfo: { targetId: page.id, type: 'page' } }), detach: async () => {},
    }),
  };
  const targets = () => context.pages().map(page => ({ id: page.id, title: page.id, url: page.url(), type: 'page' }));
  let connected = true;
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context], isConnected: () => connected,
    close: async () => { connected = false; browser.emit('disconnected'); },
  });
  onTestFinished(async () => {
    releaseListing();
    releaseDispose();
    await refreshing?.catch(() => {});
    for (const client of clients) client.close();
    try { await bridge?.close(); }
    finally {
      try { await adapter.disconnect(); }
      finally {
        main.window.close(); detail.window.close(); vi.restoreAllMocks();
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  vi.spyOn(chromium, 'connectOverCDP').mockRejectedValue(new Error('Unexpected connection'))
    .mockResolvedValueOnce(browser as unknown as Browser);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (String(input) !== `http://127.0.0.1:${port}/json`) return Response.json({});
    if (blockListing) {
      blockListing = false;
      await heldListing;
    }
    return Response.json(targets());
  });
  bridge = attachKernelBridge(server, port, adapter);
  function join() {
    const rpc = new RpcClient(`ws://127.0.0.1:${port}/kernel-ws`, {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket, requestTimeoutMs: 30_000,
    });
    clients.push(rpc);
    return rpc;
  }
  const owner = join(), observer = join();
  const live: unknown[] = [], previews: { id: unknown; phase: string; events: unknown[] }[] = [];
  observer.on('recording', event => live.push(event));
  observer.on('recording-preview', value => previews.push(value as typeof previews[number]));
  await owner.call('connect', [{ port }]);
  expect(await observer.call('session.state')).toMatchObject({ connected: true, mode: 'idle' });
  expect(adapter.listTargets().map(target => target.id).sort()).toEqual(['detail', 'main']);
  await owner.call('startRecording');
  const prefix: unknown[] = [];
  for (const page of [main, detail]) {
    await vi.waitFor(() => expect(page.window.eval('window.__recActive === true')).toBe(true));
    page.window.document.querySelector('button')!.click();
    prefix.push({ type: 'click', target: page.id, locator: { testId: page.id + '-first' } });
    await vi.waitFor(() => expect(live).toMatchObject(prefix), { timeout: 3000 });
  }

  // 输入和关闭在同一页面任务中。先切断页面的传输，再独立核实遗失的缓冲，适配器已无法读到它。
  detail.enterNote('尚未交付的尾批');
  detail.depart();
  expect(detail.window.eval(RECORD_DRAIN)).toMatchObject([
    { type: 'fill', locator: { testId: 'note' }, params: { value: '尚未交付的尾批' } },
  ]);
  // 模拟目标重新枚举，确保停录时只看当前页面列表会漏掉刚关闭的宿主。
  if (phase === '枚举期间收到停录请求') {
    blockListing = true;
    refreshing = adapter.refreshTargets();
    void refreshing.catch(() => {});
    await vi.waitFor(() => expect(blockListing).toBe(false));
    expect(stop).not.toHaveBeenCalled();
    blockDispose = true;
  } else await adapter.refreshTargets();
  const stopping = owner.call('stopRecording').then(() => '', reason => String(reason));
  if (refreshing) {
    // 枚举与停录必须交错。若停录先清理预加载，则让枚举在此期间完成，不限定清理和排空的先后。
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    releaseListing();
    await refreshing;
  }
  expect(adapter.listTargets().map(target => target.id)).toEqual(['main']);
  releaseDispose();
  const error = await stopping;
  expect(stop).toHaveBeenCalledOnce();
  const confirmed = refreshing ? [
    { type: 'fill', target: 'main', locator: { testId: 'note' }, params: { value: '主页面确认的尾批' } },
  ] : [];
  // 本地草稿保留已交付的各页操作和存活页尾批，桥仍须拒绝交付残稿。
  expect(await stop.mock.results[0].value).toMatchObject([...prefix, ...confirmed]);
  expect(main.window.eval('window.__recActive === true')).toBe(false);
  expect(error).toMatch(/不完整|未完整|未收齐|未完成|无法确认|中断|interrupt|incomplete/i);
  expect(await observer.call('session.state')).toMatchObject({ connected: true, mode: 'idle' });
  expect(live.slice(0, prefix.length)).toMatchObject(prefix);
  // 中断前可以先推送已确认的主页面输入。仅交错用例产生了这笔输入，且至多一次。
  const tail = live.slice(prefix.length);
  if (tail.length) expect(tail).toMatchObject(confirmed);
  const id = previews[0]?.id;
  expect(id).toBeDefined();
  expect(previews).toEqual([{ id, phase: 'live', events: [] }, { id, phase: 'interrupted', events: [] }]);

  await owner.call('startRecording');
  main.window.document.querySelector<HTMLButtonElement>('[data-testid="retry"]')!.click();
  const result = await owner.call('stopRecording');
  expect(result).toMatchObject([{ type: 'click', target: 'main', locator: { testId: 'retry' } }]);
  expect(await observer.call('session.state')).toMatchObject({ connected: true, mode: 'idle' });
  const next = previews[2]?.id;
  expect(next).toBeDefined();
  expect(next).not.toEqual(id);
  expect(previews.slice(2)).toEqual([{ id: next, phase: 'live', events: [] }, { id: next, phase: 'complete', events: result }]);
}, 20_000);
