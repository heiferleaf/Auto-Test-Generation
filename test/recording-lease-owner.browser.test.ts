import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { REC_BUF } from '../src/recorder/inject';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { Step } from '../src/types/step';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';
import { launchContractBrowser } from './helpers/independent-ui-browser';
import { useOrderSession } from './helpers/independent-order-session';
import { recordedButton } from './helpers/recorded-button';

function hasClick(value: unknown, testId?: string): boolean {
  if (!value || typeof value !== 'object') return false;
  if ('type' in value && value.type === 'click') {
    return testId === undefined || (value as Step).locator?.testId === testId;
  }
  return Object.values(value).some(item => hasClick(item, testId));
}

async function workbench(evaluate: (source: string) => Promise<unknown>, sharedPort?: number) {
  const server = createServer();
  const adapter = new PlaywrightCdpAdapter();
  let bridge: ReturnType<typeof attachKernelBridge> | undefined;
  let rpc: RpcClient | undefined;
  onTestFinished(async () => {
    rpc?.close();
    try { await bridge?.close(); }
    finally {
      try { await adapter.disconnect(); }
      finally { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); }
    }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const cdpPort = sharedPort ?? port;
  prepareTransportConnection(evaluate);
  vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('Unexpected extra connection'));
  const discover = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, init) => url === `http://127.0.0.1:${cdpPort}/json`
    ? discover('http://127.0.0.1:9222/json', init) : Promise.resolve(Response.json({})));
  bridge = attachKernelBridge(server, cdpPort, adapter);
  rpc = new RpcClient(`ws://127.0.0.1:${port}/kernel-ws`, {
    createSocket: url => new WebSocket(url) as unknown as RpcSocket, requestTimeoutMs: 10_000,
  });
  const live: Step[] = [];
  rpc.on('recording', event => live.push(event as Step));
  await rpc.call('connect', [{ port: cdpPort }]);
  expect(await rpc.call('session.state')).toMatchObject({ connected: true, mode: 'idle', targets: [{ id: 'main' }] });
  return { rpc, live, cdpPort };
}

describe.runIf(process.env.RECORD_STOP_LIVE === '1')('同源子页的录制归属', () => {
  const session = useOrderSession();
  it.each([
    { state: '完整', token: null },
    { state: '缺失', token: undefined },
    { state: '无法识别', token: 'unknown-order-detail' },
    { state: '为数字', token: 17 },
    { state: '为空串', token: '' },
  ])('子页保存后立即关闭，移交归属$state，停录不改投同名主页面按钮', async ({ token }) => {
    const { call, page } = session;
    const home = 'http://recorded-order.test/home';
    const pattern = 'http://recorded-order.test/**';
    await page.route(pattern, route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: route.request().url() === home
        ? `<title>订单</title><button data-testid="first">打开</button><button data-testid="save">保存</button>
          <button data-testid="retry">刷新</button><output></output><iframe name="detail" src="/detail"></iframe>`
        : '<title>详情</title><button data-testid="save">保存</button>',
    }));
    onTestFinished(() => page.unroute(pattern));
    await page.goto(home);
    const targets = await call<{ title: string; id: string }[]>('app.list_targets');
    const main = targets.find(target => target.title === '订单')?.id;
    const child = targets.find(target => target.title === '详情')?.id;
    expect(main).toBeTruthy();
    expect(child).toBeTruthy();
    expect(child).not.toBe(main);
    await call('record.start');
    await page.getByTestId('first').click();
    const first = { type: 'click', target: main, locator: { testId: 'first' } };
    expect(await call('record.stop')).toMatchObject({ events: [first] });
    const original = await call('record.get_steps');
    expect(original).toMatchObject({ steps: [{ ...first, id: expect.stringMatching(/\S/) }] });

    await call('record.start');
    await page.evaluate(({ key, token }) => {
      const detail = document.querySelector('iframe')!.contentDocument!;
      const output = document.querySelector('output')!;
      document.querySelector('[data-testid="save"]')!.addEventListener('click', () => output.append('main'));
      detail.defaultView!.addEventListener('click', event => {
        if (!event.isTrusted) return;
        output.append('child');
        // 在真实点击事件任务内保留原始凭据，再只破坏子页归属，防止抢先被轮询读走。
        const childBatch = structuredClone(Reflect.get(detail.defaultView!, key));
        document.querySelector('iframe')!.remove();
        const batch = Reflect.get(window, key) as Array<Record<string, unknown>>;
        const before = structuredClone(batch);
        if (batch.length === 1) {
          if (token === undefined) delete batch[0].__atgFrameToken;
          else if (token !== null) batch[0].__atgFrameToken = token;
        }
        Reflect.set(window, 'bufferEvidence', [childBatch, before, structuredClone(batch)]);
      });
    }, { key: REC_BUF, token });
    await page.frameLocator('iframe').getByTestId('save').click();
    const reply = await call('record.stop').then(result => ({ result, error: '' }),
      error => ({ result: undefined, error: String(error) }));
    const saved = { type: 'click', locator: { testId: 'save' } };
    expect(await page.locator('output').textContent()).toBe('child');
    expect(await page.locator('iframe').count()).toBe(0);
    const [source, before, after] = await page.evaluate(() => Reflect.get(window, 'bufferEvidence'));
    expect(source).toMatchObject([saved]);
    expect(before).toMatchObject([{ ...saved, __atgFrameToken: expect.stringMatching(/\S/) }]);
    if (token === null) {
      expect(after).toEqual(before);
      const expected = { ...saved, target: child };
      expect(reply).toMatchObject({ result: { events: [expected] }, error: '' });
      expect(await call('record.get_steps')).toMatchObject({ steps: [expected] });
    } else {
      const { __atgFrameToken: prior, ...rest } = before[0];
      expect(prior).not.toBe(token);
      expect(after).toStrictEqual([token === undefined ? rest : { ...rest, __atgFrameToken: token }]);
      expect.soft(reply.result).toBeUndefined();
      expect.soft(reply.error).toMatch(/录制不完整|\bRECORDING_INCOMPLETE\b/i);
      expect.soft(await call('record.get_steps')).toEqual(original);
    }
    await call('record.start');
    await page.getByTestId('save').click();
    await page.getByTestId('retry').click();
    const fresh = [{ ...saved, target: main }, { type: 'click', target: main, locator: { testId: 'retry' } }];
    expect(await call('record.stop')).toMatchObject({ events: fresh });
    expect(await call('record.get_steps')).toMatchObject({ steps: fresh });
    expect(await page.locator('output').textContent()).toBe('childmain');
  }, 25_000);
});

it.runIf(process.env.RECORD_STOP_LIVE === '1').each(['排空', '停用'])('两个工作台不能抢录，正常交接后旧轮%s不影响新录制', async stale => {
  const browser = await launchContractBrowser();
  onTestFinished(async () => { vi.restoreAllMocks(); await browser.close(); });
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  await page.setContent(['pending', 'tail', 'fresh', 'last'].map(id =>
    `<button data-testid="${id}">${id}</button>`).join(''));
  async function check(events: Step[], ...expected: string[]) {
    expect(events).toHaveLength(expected.length);
    for (const [index, { type, target, locator }] of events.entries()) {
      expect([type, target ?? 'main']).toEqual(['click', 'main']);
      expect((await recordedButton(page, locator))?.testId).toBe(expected[index]);
    }
  }
  const press = (id: string) => page.getByTestId(id).click();
  // 两条独立传输只共享同一真实文档。扣住原方的读取，确保争用发生在点击尚未交付时。
  let hold = false, closing = false;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let drain = '', stop = '', sent = 0;
  const active = () => page.evaluate('window.__recActive === true');
  const first = await workbench(async source => {
    sent++;
    if (hold) await held;
    const wasActive = closing && await active();
    const result = await page.evaluate(source);
    if (!closing && hasClick(result, 'pending')) drain = source;
    if (wasActive && !await active()) stop = source;
    return result;
  });
  let holdFresh = false, otherSent = 0;
  let releaseFresh!: () => void;
  const freshHeld = new Promise<void>(resolve => { releaseFresh = resolve; });
  const second = await workbench(async source => {
    otherSent++;
    if (holdFresh) await freshHeld;
    return page.evaluate(source);
  }, first.cdpPort);
  await first.rpc.call('startRecording');
  hold = true;
  try {
    await press('pending');
    await expect(second.rpc.call('startRecording')).rejects.toThrow(/占用|录制|record|busy/i);
    expect(await second.rpc.call('session.state')).toMatchObject({ mode: 'idle' });
    // 空闲工作台可以拒绝停录或只返回自身的空归档。
    const beforeStop = otherSent;
    await second.rpc.call('stopRecording').then(
      events => expect(events).toEqual([]),
      error => expect(String(error)).toMatch(/录制|发起|owner|session|record/i),
    );
    expect(otherSent).toBe(beforeStop);
    expect(first.live).toEqual([]);
    expect(second.live).toEqual([]);
    expect(await first.rpc.call('session.state')).toMatchObject({ mode: 'recording' });
  } finally { hold = false; release(); }
  await vi.waitFor(() => expect(first.live).toHaveLength(1), { timeout: 3000 });
  await check(first.live, 'pending');
  closing = true;
  await press('tail');
  const saved = await first.rpc.call<Step[]>('stopRecording');
  closing = false;
  await check(saved, 'pending', 'tail');
  expect(stop, '未观察到停用文档的命令').toBeTruthy();
  expect(drain, '未观察到取回点击的命令').toBeTruthy();
  expect(drain).not.toBe(stop);
  expect(second.live).toEqual([]);

  await second.rpc.call('startRecording');
  holdFresh = true;
  try {
    await press('fresh');
    const beforeIdleStop = sent;
    await first.rpc.call('stopRecording').then(
      events => expect(events).toEqual(saved),
      error => expect(String(error)).toMatch(/录制|发起|owner|session|record/i),
    );
    expect(sent).toBe(beforeIdleStop);
    // 两种旧请求分别在全新的交接现场执行，不让其中一条先改变另一条的前置。
    const reply = await page.evaluate(stale === '停用' ? stop : drain).catch(error => {
      expect(String(error)).toMatch(/录制|过期|授权|归属|record|owner|lease|stale/i);
    });
    expect(hasClick(reply)).toBe(false);
    expect(await active()).toBe(true);
    expect(second.live).toEqual([]);
  } finally { holdFresh = false; releaseFresh(); }
  await press('last');
  await check(await second.rpc.call<Step[]>('stopRecording'), 'fresh', 'last');
}, 25_000);

it.runIf(process.env.RECORD_STOP_LIVE === '1')('首个工作台已停用页面但末批尚未取回，后发起方不能取走旧操作或阻止交接', async () => {
  const browser = await launchContractBrowser();
  onTestFinished(async () => { vi.restoreAllMocks(); await browser.close(); });
  const page = await browser.newPage();
  page.setDefaultTimeout(3000);
  await page.setContent('<button data-testid="tail">末次确认</button><button data-testid="fresh">下轮确认</button><output></output>');
  await page.evaluate(() => document.addEventListener('click', event => {
    if (event.isTrusted) document.querySelector('output')!.append((event.target as HTMLElement).dataset.testid + '|');
  }));
  const buffered = () => page.evaluate(key => Reflect.get(window, key), REC_BUF);
  const tail = { type: 'click', locator: { testId: 'tail' } };
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let stopped = false, waiting = false, received = false;
  let pending: unknown;
  const first = await workbench(async source => {
    const stopping = source.includes('/*atg-record-stop*/') && !stopped;
    if (stopping) {
      // 最后一次实际点击与页面停用相邻，避免恰巧被上一轮增量读取提前带走。
      await page.getByTestId('tail').click();
      pending = await buffered();
    }
    if (stopped && !received && source.includes('/*atg-record-drain*/')) {
      waiting = true;
      await held;
    }
    const result = await page.evaluate(source);
    if (stopping) stopped = !await page.evaluate('window.__recActive === true');
    if (hasClick(result, 'tail')) received = true;
    // 若停用命令原子取回了尾批，就在本地持有它并暂扣回执，仍在首轮收尾时发起竞争。
    if (stopping && received) {
      waiting = true;
      await held;
    }
    return result;
  });
  let stoleTail = false;
  const second = await workbench(async source => {
    const result = await page.evaluate(source);
    if (hasClick(result, 'tail')) stoleTail = true;
    return result;
  }, first.cdpPort);
  await first.rpc.call('startRecording');
  const ending = first.rpc.call<Step[]>('stopRecording').then(events => ({ events, error: '' }),
    error => ({ events: [], error: String(error) }));
  let started = false;
  try {
    await vi.waitFor(() => expect(stopped && waiting).toBe(true), { interval: 5, timeout: 3000 });
    expect(pending).toMatchObject([tail]);
    expect(await page.locator('output').textContent()).toBe('tail|');
    const secured = received;
    if (!secured) expect(await buffered()).toMatchObject([tail]);
    // 必须等到竞争方的实际开录回执，收到页面探测并不意味着已拒绝开录。
    const attempt = await second.rpc.call('startRecording').then(
      () => ({ ok: true, error: '' }), error => ({ ok: false, error: String(error) }));
    started = attempt.ok;
    if (!started) expect(attempt.error).toMatch(/占用|录制|record|busy/i);
    if (!secured) expect.soft(started).toBe(false);
    expect.soft(stoleTail).toBe(false);
    expect.soft(second.live).toEqual([]);
  } finally { release(); }
  const result = await ending;
  expect(result.error).toBe('');
  expect(result.events).toMatchObject([{ ...tail, target: 'main' }]);
  if (!started) await second.rpc.call('startRecording');
  await page.getByTestId('fresh').click();
  expect(await second.rpc.call('stopRecording')).toMatchObject([
    { type: 'click', target: 'main', locator: { testId: 'fresh' } },
  ]);
  expect(await page.locator('output').textContent()).toBe('tail|fresh|');
  expect(stoleTail).toBe(false);
  expect(first.live).not.toContainEqual(expect.objectContaining({ locator: expect.objectContaining({ testId: 'fresh' }) }));
  expect(second.live).not.toContainEqual(expect.objectContaining({ locator: expect.objectContaining({ testId: 'tail' }) }));
}, 25_000);
