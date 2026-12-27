import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Page } from 'playwright';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { PlaywrightPageTarget } from '../src/cdp/webview-session';
import { REC_ACTIVE_OFF, REC_BUF, REC_STATS_DRAIN, RECORD_DRAIN } from '../src/recorder/inject';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { JSDOM } from './helpers/dom';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

const click = (testId: string) => ({ type: 'click', target: 'main', locator: { testId } });
const draft = { schema: 'electron-auto-test/step/v2', app: { name: 'Editor' }, steps: [
  { id: 'saved', source: 'agent', type: 'click', locator: { testId: 'existing' } },
] };

async function workbench() {
  const html = '<input data-testid="note"><select id="plan"><option value="monthly">月付</option></select>' +
    ['first', 'last', 'retry'].map(id => `<button data-testid="${id}">${id}</button>`).join('');
  const freshWindow = () => new JSDOM(html, { runScripts: 'outside-only' }).window;
  let window = freshWindow();
  function replaceDocument() {
    const previous = window;
    window = freshWindow();
    previous.close();
  }
  const server = createServer();
  const adapter = new PlaywrightCdpAdapter();
  const clients: RpcClient[] = [];
  let bridge: ReturnType<typeof attachKernelBridge> | undefined;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const page = {
    inputOnStop: false,
    beforeStop: (): void => {},
    reply: (_source: string, value: unknown, _activated: boolean): unknown => value,
  };
  onTestFinished(async () => {
    release();
    page.reply = (_, value) => value;
    for (const client of clients) client.close();
    try { await bridge?.close(); }
    finally {
      try { await adapter.disconnect(); }
      finally {
        window.close();
        vi.restoreAllMocks();
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  // 用同一公开页面接口辨认传输层包装后的三条命令，探测请求不触发故障。
  const echo = new PlaywrightPageTarget('main', { evaluate: async (source: string) => source } as Page);
  const commands = new Map<string, string>();
  for (const command of [REC_ACTIVE_OFF, RECORD_DRAIN, REC_STATS_DRAIN]) {
    commands.set(await echo.evaluate<string>(command), command);
  }
  // 带录制归属的请求每轮不同，用显式命令标签辨认，仍执行收到的完整脚本。
  const taggedCommands = [
    ['/*atg-record-stop*/', REC_ACTIVE_OFF],
    ['/*atg-record-drain*/', RECORD_DRAIN],
    ['/*atg-record-stats*/', REC_STATS_DRAIN],
  ] as const;
  const active = () => window.eval('window.__recActive === true');
  function enterNote(value: string) {
    const input = window.document.querySelector('input')!;
    input.focus();
    input.value = value;
    input.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
    return input;
  }
  prepareTransportConnection(async source => {
    const command = commands.get(source) ?? taggedCommands.find(([tag]) => source.includes(tag))?.[1] ?? source;
    const wasActive = active();
    if (command === REC_ACTIVE_OFF) page.beforeStop();
    if (command === REC_ACTIVE_OFF && page.inputOnStop) {
      // 停用请求已抵达，但尚未执行。让最后一次输入与停用在同一轮页面任务中发生。
      page.inputOnStop = false;
      enterNote('上轮末次输入');
    }
    const value = window.eval(source);
    return page.reply(command, value, !wasActive && active());
  });
  vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('Unexpected CDP connection'));
  const discover = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) => input === `http://127.0.0.1:${port}/json`
    ? discover('http://127.0.0.1:9222/json', init) : Promise.resolve(Response.json({})));
  bridge = attachKernelBridge(server, port, adapter);
  function join() {
    const rpc = new RpcClient(`ws://127.0.0.1:${port}/kernel-ws`, {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket, requestTimeoutMs: 30_000,
    });
    clients.push(rpc);
    return rpc;
  }
  const owner = join(), watcher = join();
  const modes: string[] = [], live: unknown[] = [], received: unknown[] = [];
  const previews: { id: unknown; phase: string; events: unknown[] }[] = [];
  watcher.on('session-state', state => modes.push((state as { mode: string }).mode));
  watcher.on('recording-preview', preview => previews.push(preview as typeof previews[number]));
  watcher.on('recording', event => live.push(event));
  owner.on('recording', event => received.push(event));
  const idle = async () => expect(await watcher.call('session.state')).toMatchObject({
    connected: true, mode: 'idle', targets: [{ id: 'main' }], script: draft,
  });
  await owner.call('connect', [{ port }]);
  await owner.call('loadScript', [draft]);
  await idle();
  function press(id: string) {
    window.document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click();
  }
  async function retry() {
    page.reply = (_, value) => value;
    const previous = previews.length, watched = live.length, owned = received.length;
    const fresh = () => {
      expect(live.slice(watched)).toMatchObject([click('retry')]);
      expect(received.slice(owned)).toMatchObject([click('retry')]);
    };
    await owner.call('startRecording');
    press('retry'); // 不额外等待注入，第一下必须可录。
    release();
    await vi.waitFor(fresh, { timeout: 3000 });
    const result = await owner.call('stopRecording');
    expect(result).toMatchObject([click('retry')]);
    await idle();
    fresh();
    const id = previews[previous]?.id;
    expect(id).toBeDefined();
    expect(previews.slice(previous)).toMatchObject([
      { id, phase: 'live', events: [] }, { id, phase: 'complete', events: result },
    ]);
    if (previous) expect(id).not.toEqual(previews[0].id);
  }
  return {
    page, held, release, owner, modes, previews, live, received, idle, press, retry, adapter, active, enterNote,
    get window() { return window; }, replaceDocument,
  };
}

it.each(['拒绝', '无回应'])('唯一页面的注入回执%s时拒绝开录，释放占用后首击可录', async fault => {
  const h = await workbench();
  let intercepted = 0;
  h.page.reply = (_, value, activated) => {
    if (!activated) return value;
    intercepted++;
    if (fault === '拒绝') throw new Error('Renderer rejected installation');
    return h.held.then(() => value);
  };
  // 用例上限小于 RPC 自身的超时，避免把客户端等不到回执误算成服务端拒绝。
  await expect(h.owner.call('startRecording')).rejects.toThrow(
    /录制.*(?:准备|启动|就绪|注入|开始|可用|失败|目标|界面)|(?:准备|启动|就绪|注入|开始|可用|无法|不能|没有).*录制|record(?:ing)?[_ ](?:not[_ ]ready|start|init|inject|unavailable)/i,
  );
  expect(intercepted).toBeGreaterThan(0);
  await h.idle();
  expect(h.modes).not.toContain('recording');
  expect(h.previews).toEqual([]);
  expect(h.live).toEqual([]);
  expect(h.received).toEqual([]);
  await h.retry();
}, 20_000);

const finalInput = { type: 'fill', locator: { testId: 'note' }, params: { value: '上轮末次输入' } };

async function beforeFinalInput(inputOnStop = true) {
  const h = await workbench();
  await h.owner.call('startRecording');
  h.press('first');
  await vi.waitFor(() => {
    expect(h.live).toMatchObject([click('first')]);
    expect(h.received).toMatchObject([click('first')]);
  }, { timeout: 3000 });
  h.page.inputOnStop = inputOnStop;
  return h;
}

async function expectInterrupted(h: Awaited<ReturnType<typeof workbench>>, refusal: string) {
  expect(refusal).toMatch(/不完整|未完整|未收齐|未完成|无法确认|incomplete/i);
  await h.idle();
  const id = h.previews[0]?.id;
  expect(id).toBeDefined();
  expect(h.previews).toMatchObject([{ id, phase: 'live', events: [] }, { id, phase: 'interrupted', events: [] }]);
  await h.retry();
}

async function expectComplete(h: Awaited<ReturnType<typeof workbench>>, result: unknown, expected: unknown[]) {
  expect(result).toMatchObject(expected);
  await h.idle();
  const id = h.previews[0]?.id;
  expect(id).toBeDefined();
  expect(h.previews).toMatchObject([{ id, phase: 'live', events: [] }, { id, phase: 'complete', events: result }]);
}

function stopReply(owner: RpcClient) {
  return owner.call('stopRecording').then(
    events => ({ events, error: '' }),
    error => ({ events: undefined, error: String(error) }),
  );
}

it('正常停录时发起方和旁观者的终稿均按顺序保留首次点击和末次输入各一次', async () => {
  const h = await beforeFinalInput();
  await expectComplete(h, await h.owner.call('stopRecording'), [click('first'), { ...finalInput, target: 'main' }]);
});

it.each([
  { fault: '仅余装饰角色', locator: { role: 'none' } },
  { fault: '仅余辅助说明', locator: { name: 'The editor is not accessible. To enable screen reader optimized mode, use Shift+Alt+F1' } },
])('真实点击入队后$fault，停录报告不完整并保留原稿', async ({ locator }) => {
  const h = await beforeFinalInput(false);
  const previous = (await h.owner.call<{ script: unknown }>('session.state')).script;
  let clicks = 0;
  h.window.document.querySelector('[data-testid="last"]')!.addEventListener('click', () => { clicks++; });
  let queued: unknown, damaged: unknown;
  h.page.beforeStop = () => {
    h.page.beforeStop = () => {};
    h.press('last');
    const batch = Reflect.get(h.window, REC_BUF) as Array<Record<string, unknown>>;
    queued = structuredClone(batch);
    if (batch.length === 1) batch[0].locator = locator;
    damaged = structuredClone(batch);
  };
  const reply = await stopReply(h.owner);
  expect(clicks).toBe(1);
  expect(queued).toMatchObject([{ type: 'click', locator: { testId: 'last' } }]);
  expect(damaged).toMatchObject([{ type: 'click', locator }]);
  await h.idle();
  expect((await h.owner.call<{ script: unknown }>('session.state')).script).toEqual(previous);
  expect.soft(h.live).toMatchObject([click('first')]);
  expect.soft(h.received).toMatchObject([click('first')]);
  expect.soft(reply.events).toBeUndefined();
  await expectInterrupted(h, reply.error);
}, 20_000);

it('主文档已捕获的末次点击在交付前被意外清空，不得将先前已交付的首击报为完整稿', async () => {
  const h = await beforeFinalInput(false);
  const previous = await h.owner.call<{ script: unknown }>('session.state');
  let clicks = 0, queued: unknown, cleared: unknown;
  h.window.document.querySelector('[data-testid="last"]')!.addEventListener('click', () => { clicks++; });
  h.page.beforeStop = () => {
    h.page.beforeStop = () => {};
    h.press('last');
    // 在同一轮页面任务中先确认真实入队，再清空，期间没有排空请求能读到这次点击。
    const batch = Reflect.get(h.window, REC_BUF) as unknown[];
    queued = structuredClone(batch);
    batch.length = 0;
    cleared = structuredClone(Reflect.get(h.window, REC_BUF));
  };
  const reply = await stopReply(h.owner);
  expect(clicks).toBe(1);
  expect(queued).toMatchObject([{ type: 'click', locator: { testId: 'last' } }]);
  expect(cleared).toEqual([]);
  await h.idle();
  expect((await h.owner.call<{ script: unknown }>('session.state')).script).toEqual(previous.script);
  expect(h.received).toMatchObject([click('first')]);
  expect(h.live).toMatchObject([click('first')]);
  await expectInterrupted(h, reply.error);
}, 20_000);

it('页面缓冲中普通文本的 fill 值损坏为数字时，不能按无值密码草稿交付或静默丢弃', async () => {
  const h = await beforeFinalInput(false);
  expect(h.window.document.querySelector('input')?.type).toBe('text');
  let original: unknown, damaged: unknown;
  h.page.beforeStop = () => {
    h.page.beforeStop = () => {};
    h.enterNote('上轮末次输入').blur();
    h.press('last');
    // 只破坏录制器已写入页面的真实记录。停用、排空和传输仍使用原脚本及回执。
    const batch = Reflect.get(h.window, REC_BUF) as { type: string; params?: { value?: unknown } }[];
    const note = batch.find(event => event.type === 'fill');
    original = structuredClone(note);
    if (note?.params) note.params.value = 123;
    damaged = structuredClone(note);
  };
  const reply = await stopReply(h.owner);
  expect(original).toMatchObject(finalInput);
  expect(damaged).toMatchObject({ ...finalInput, params: { value: 123 } });
  await h.idle();
  expect([...h.live, ...h.received]).not.toContainEqual(expect.objectContaining({ type: 'fill' }));
  await expectInterrupted(h, reply.error);
}, 20_000);

it('停用已执行但回执到达前更换文档，新文档空批不能替旧文档确认末次点击', async () => {
  const h = await beforeFinalInput(false);
  const original = h.window;
  let queued: unknown, stopped = false;
  h.page.beforeStop = () => {
    if (h.window !== original) return;
    h.press('last');
    // 在停用脚本可能一次取回尾批之前，独立留存原文档中尚未交付的事件。
    queued = structuredClone(Reflect.get(original, REC_BUF));
  };
  h.page.reply = (source, value) => {
    if (source === REC_ACTIVE_OFF && h.window === original) {
      stopped = !h.active();
      h.replaceDocument();
    }
    return value;
  };
  const reply = await stopReply(h.owner);
  expect(queued).toMatchObject([{ type: 'click', locator: { testId: 'last' } }]);
  expect(stopped).toBe(true);
  expect(h.window === original).toBe(false);
  if (reply.error) await expectInterrupted(h, reply.error);
  else await expectComplete(h, reply.events, [click('first'), click('last')]);
}, 20_000);

const validPair = '选择值与标签均为字符串且点击定位器使用布尔 textExact';
const selectionAndClick = (optionText: unknown = '月付', textExact: unknown = true) => [
  { type: 'select', locator: { css: '#plan' }, params: { value: 'monthly', optionText } },
  { type: 'click', locator: { css: '[data-testid="first"]', textExact } },
];

it.each([
  '停止失败', '停止无回应', '排空失败', '排空无回应', '非数组', '损坏记录', '同批有效输入后跟损坏记录',
  validPair, 'select 值合法但 optionText 为数字', 'click 的 css 合法但 textExact 为字符串',
])(
  '已收到首步后停录，核对发起方和旁观者的交付结果（%s）', async fault => {
    const h = await beforeFinalInput();
    const stopFault = fault.startsWith('停止');
    let stopped = false, intercepted = false;
    let tail: unknown;
    h.page.reply = (source, value) => {
      if (source === REC_ACTIVE_OFF) stopped = true;
      if (!stopped || intercepted || source !== (stopFault ? REC_ACTIVE_OFF : RECORD_DRAIN)) return value;
      if (!stopFault) tail = value;
      intercepted = true;
      if (fault.endsWith('无回应')) return h.held.then(() => value);
      if (fault === '非数组') return null;
      if (fault === '损坏记录') return [{ type: 'click', locator: null }];
      if (fault === '同批有效输入后跟损坏记录' && Array.isArray(value)) return [...value, { type: 'click', locator: null }];
      if (fault === validPair) return selectionAndClick();
      if (fault.startsWith('select')) return selectionAndClick(123);
      if (fault.startsWith('click')) return selectionAndClick('月付', 'true');
      throw new Error('Renderer lost response');
    };
    const reply = await stopReply(h.owner);
    expect(intercepted).toBe(true);
    if (!stopFault) expect(tail).toMatchObject([finalInput]);
    if (fault === validPair) await expectComplete(h, reply.events, [
      click('first'), ...selectionAndClick().map(event => ({ ...event, target: 'main' })),
    ]);
    else await expectInterrupted(h, reply.error);
  }, 20_000,
);

it.each(['返回原批次', '拒绝', '返回无效记录'])('已读走输入的增量请求在停录时才%s，核对随后空批下的终稿', async fault => {
  const h = await beforeFinalInput(false);
  const stop = vi.spyOn(h.adapter, 'stopRecording');
  let pending: unknown, stopped = false, tail: unknown;
  h.page.reply = (source, value) => {
    if (source === REC_ACTIVE_OFF) stopped = true;
    if (source !== RECORD_DRAIN) return value;
    if (stopped) tail = value;
    else if (!pending && Array.isArray(value) && value.length) {
      pending = value;
      return h.held.then(() => {
        if (fault === '返回原批次') return value;
        if (fault === '拒绝') throw new Error('Lost in-flight response');
        return [{ type: 'fill', locator: { testId: 'note' }, params: { value: 123 } }];
      });
    }
    return value;
  };
  h.enterNote('上轮末次输入').blur();
  await vi.waitFor(() => expect(pending).toMatchObject([finalInput]), { timeout: 3000 });
  expect(stop).not.toHaveBeenCalled();
  const result = stopReply(h.owner);
  try {
    // 只观察真实方法调用，确保桥已收到停录请求后再放行在途回执。
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce(), { interval: 5 });
  } finally { h.release(); }
  const reply = await result;
  expect(tail).toEqual([]);
  if (fault === '返回原批次') await expectComplete(h, reply.events, [click('first'), { ...finalInput, target: 'main' }]);
  else await expectInterrupted(h, reply.error);
}, 20_000);

it('已启用页面的租约逾期后丢弃缓冲，恢复通信再停录仍要报告不完整', async () => {
  const h = await beforeFinalInput(false);
  const queued = () => Reflect.get(h.window, REC_BUF);
  h.press('last');
  expect(queued()).toMatchObject([{ type: 'click', locator: { testId: 'last' } }]);
  // 同一任务内模拟控制端和页面一起暂停十秒。恢复后的首个输入早于任何补发的续期。
  const now = Date.now.bind(Date);
  const resumed = () => now() + 10_000;
  vi.spyOn(Date, 'now').mockImplementation(resumed);
  if (h.window.Date !== Date) vi.spyOn(h.window.Date, 'now').mockImplementation(resumed);
  h.enterNote('恢复时的输入').blur();
  expect(h.active()).toBe(false);
  expect(queued()).toEqual([]);
  let recovered = false;
  h.page.reply = (source, value) => {
    if (source === RECORD_DRAIN && Array.isArray(value) && !value.length) recovered = true;
    return value;
  };
  await vi.waitFor(() => expect(recovered).toBe(true), { timeout: 3000 });
  expect(h.live).toMatchObject([click('first')]);
  expect(h.received).toMatchObject([click('first')]);
  const refusal = await h.owner.call('stopRecording').then(() => '', error => String(error));
  await expectInterrupted(h, refusal);
}, 20_000);

it.each(['空操作', '统计缺失'])('%s时按已确认的缓冲内容正常结束并向旁观者交付', async mode => {
  const h = await workbench();
  await h.owner.call('startRecording');
  const empty = mode === '空操作';
  let stopped = false, emptyDrain = false, missingStats = false;
  h.page.reply = (source, value) => {
    if (source === REC_ACTIVE_OFF) stopped = true;
    if (stopped && source === RECORD_DRAIN && Array.isArray(value) && !value.length) emptyDrain = true;
    if (!empty && source === REC_STATS_DRAIN) {
      missingStats = true;
      throw new Error('Stats unavailable');
    }
    return value;
  };
  if (!empty) h.press('last');
  const result = await h.owner.call('stopRecording');
  expect(result).toMatchObject(empty ? [] : [click('last')]);
  if (empty) expect(emptyDrain).toBe(true);
  else {
    expect(missingStats).toBe(true);
    expect(h.adapter.lastRecordingCoverage()?.noStats).toContain('main');
  }
  await h.idle();
  const id = h.previews[0]?.id;
  expect(id).toBeDefined();
  expect(h.previews).toMatchObject([{ id, phase: 'live', events: [] }, { id, phase: 'complete', events: result }]);
});
