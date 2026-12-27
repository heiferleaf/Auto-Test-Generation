import { existsSync } from 'node:fs';
import { chromium, type ConsoleMessage, type Locator } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { SCRIPT_SCHEMA, type Script, type Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const home = 'http://orders.test/edit';
const editor = `<title>订单编辑</title>
  <a href="#details" data-testid="details-link" aria-label="订单详情">订单详情</a>
  <button data-testid="review" aria-label="复核" onclick="history.pushState({}, '', '/review')">复核</button>
  <button data-testid="check" aria-label="核对" onclick="document.querySelector('output').value='已核对'">核对</button>
  <form action="/receipt"><button data-testid="submit" aria-label="提交订单" name="order" value="A17">提交订单</button></form>
  <output id="details"></output>`;
type Action = Pick<Step, 'type' | 'target' | 'locator'>;

describe.runIf(process.env.RECORD_STOP_LIVE === '1')('公开 MCP 录制主文档导航', () => {
  // 夹具在注册时选择是否用 Electron，在启动时读取 Chrome 路径。
  beforeAll(() => {
    const chrome = [process.env.ATG_CHROME_PATH, process.env.INDEPENDENT_CHROME_EXE,
      'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(path => path && existsSync(path));
    if (chrome) vi.stubEnv('INDEPENDENT_CHROME_EXE', chrome);
  });
  afterAll(() => { vi.unstubAllEnvs(); });
  vi.stubEnv('INDEPENDENT_ORDER_ELECTRON', '');
  const session = useOrderSession();
  vi.unstubAllEnvs();
  const { call } = session;
  let main: string;
  beforeEach(async () => {
    const { page } = session;
    page.setDefaultTimeout(5000);
    const pattern = 'http://orders.test/**';
    await page.route(pattern, route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: route.request().url() === home ? editor : '<title>回执</title><p>已提交 A17</p>',
    }));
    onTestFinished(() => page.unroute(pattern));
    await page.goto(home);
    const targets = await call<{ id: string }[]>('app.list_targets');
    expect(targets).toHaveLength(1);
    main = targets[0].id;
  });

  async function checkClicks(events: Action[], expected: string[]) {
    const { steps } = await call<{ steps: Action[] }>('record.get_steps');
    await checkRecordedClicks({ events, steps }, expected);
  }

  async function checkRecordedClicks(sources: Record<string, Action[]>, expected: string[], targets = expected.map(() => main)) {
    const { page } = session;
    for (const [source, actions] of Object.entries(sources)) {
      const actual: (string | null)[] = [];
      for (const { type, target, locator } of actions) {
        expect(type).toBe('click');
        expect(target ?? main).toBe(targets[actual.length]);
        const controls = page.locator('a, button');
        const filters: Record<string, Locator> = {};
        if (locator?.role) {
          expect(['link', 'button']).toContain(locator.role);
          filters.role = page.getByRole(locator.role as 'link' | 'button');
        }
        if (locator?.testId) filters.testId = page.getByTestId(locator.testId);
        if (locator?.css) filters.css = page.locator(locator.css);
        if (locator?.name) filters.name = page.getByText(locator.name, { exact: true });
        if (locator?.text) filters.text = page.getByText(locator.text, { exact: true });
        const match = Object.values(filters).reduce((scope, filter) => scope.and(filter), controls);
        const count = await match.count();
        let diagnostic: string | undefined;
        if (count !== 1) {
          const labels = (items: Locator) => items.evaluateAll(nodes => nodes.map(node => ({
            id: node.getAttribute('data-testid'), text: node.textContent,
          })));
          const hits = Object.fromEntries(await Promise.all(Object.entries(filters).map(async ([key, filter]) =>
            [key, await labels(controls.and(filter))])));
          const candidates = await labels(controls);
          const wanted = candidates.find(item => item.id === expected[actual.length]);
          diagnostic = JSON.stringify({ source, index: actual.length, wanted, locator, hits, candidates });
        }
        expect(count, diagnostic).toBe(1);
        actual.push(await match.getAttribute('data-testid'));
      }
      expect(actual).toEqual(expected);
    }
  }

  it('同一文档的锚点和 pushState 导航前后，点击各记一次且顺序不变', async () => {
    const { page } = session;
    let stopped: { events: Action[] };
    await call('record.start');
    try {
      await page.getByTestId('details-link').click();
      expect(page.url()).toBe(home + '#details');
      await page.getByTestId('review').click();
      expect(page.url()).toBe('http://orders.test/review');
      await page.getByTestId('check').click();
    } finally { stopped = await call('record.stop'); }
    expect(await page.locator('output').textContent()).toBe('已核对');
    await checkClicks(stopped.events, ['details-link', 'review', 'check']);
  }, 20_000);

  async function observeRecording() {
    const watcher = new RpcClient(new URL('/kernel-ws', session.workbenchUrl).href.replace(/^http/, 'ws'), {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket, requestTimeoutMs: 5000,
    });
    onTestFinished(() => watcher.close());
    const increments: Action[] = [];
    const previews: { id: string | number; phase: string; events: Action[] }[] = [];
    watcher.on('recording', event => increments.push(event as Action));
    watcher.on('recording-preview', value => previews.push(value as typeof previews[number]));
    await watcher.call('session.state');
    async function terminal(phase: 'complete' | 'interrupted') {
      // 用同一旁观连接上的回执确认先前推送均已到达。
      expect(await watcher.call('session.state')).toMatchObject({ mode: 'idle' });
      const id = previews[0]?.id;
      expect(typeof id === 'string' ? id.trim().length > 0 : typeof id === 'number').toBe(true);
      expect(previews).toMatchObject([{ id, phase: 'live', events: [] }, { id, phase }]);
      if (phase === 'interrupted') expect(previews[1].events).toEqual([]);
      return previews[1];
    }
    return { increments, previews, terminal };
  }

  it.each([undefined, 'A17', 'B31'])('同址同名输入框只在同一主文档内合并连续输入，新文档首值=%s', async replacement => {
    const { page } = session;
    const url = 'http://orders.test/order-number';
    const last = (replacement ?? 'A17') + '0';
    const firstSegment = [['A17'], ['A', 'A17']];
    let generation = 0;
    const served = await page.route(url, route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><title>订单编辑</title>
        <input aria-label="订单编号"><input aria-label="备用编号">
        <script>
          for (const type of ['pointerdown', 'click', 'input']) {
            document.addEventListener(type, event => console.info('number:' + [
              ${++generation}, type, event.target.getAttribute('aria-label'), event.target.value, event.isTrusted
            ].join('/')), true)
          }
        </script>`,
    }));
    onTestFinished(() => served.dispose());
    const actual: string[] = [];
    const log = (message: ConsoleMessage) => {
      if (message.text().startsWith('number:')) actual.push(message.text().slice(7));
    };
    page.on('console', log);
    onTestFinished(() => { page.off('console', log); });
    await page.goto(url);
    const field = page.getByRole('textbox', { name: '订单编号', exact: true });
    const firstBox = await field.boundingBox();
    expect(firstBox).not.toBeNull();

    // 另一个浏览器旁观真实工作台，避免它成为受测窗口的一部分。
    const browser = await chromium.launch({ executablePath: process.env.INDEPENDENT_CHROME_EXE, headless: true });
    onTestFinished(() => browser.close());
    const ui = await browser.newPage();
    ui.setDefaultTimeout(5000);
    await ui.goto(session.workbenchUrl);
    await ui.locator('[data-action="toggle-record"]:enabled').waitFor();
    const rows = ui.locator('[data-cfg] [data-recording-preview] [data-recording-step]:visible');
    const displayed = async () => (await rows.allInnerTexts()).map(text => text.match(/\b[AB]\d*\b/g));
    const { terminal } = await observeRecording();
    let stopped: { events: Action[] };
    await call('record.start');
    try {
      // 用键盘分次输入。中间没有点击、提交或显式失焦来替录制器分割操作。
      await field.focus();
      await page.keyboard.insertText('A');
      await page.keyboard.insertText('17');
      expect(await field.inputValue()).toBe('A17');
      const liveRows = firstSegment.map(segment => segment.map(value => [value]));
      await vi.waitFor(async () => expect(liveRows).toContainEqual(await displayed()), { timeout: 5000 });
      if (replacement) {
        await page.reload();
        expect(page.url()).toBe(url);
        expect(await field.boundingBox()).toEqual(firstBox);
        expect(await field.inputValue()).toBe('');
        await field.focus();
        await page.keyboard.insertText(replacement);
      }
      await page.keyboard.insertText('0');
      expect(await field.inputValue()).toBe(last);
    } finally { stopped = await call('record.stop'); }
    expect(actual).toEqual([
      '1/input/订单编号/A/true', '1/input/订单编号/A17/true',
      ...(replacement ? ['2/input/订单编号/' + replacement + '/true'] : []),
      (replacement ? '2' : '1') + '/input/订单编号/' + last + '/true',
    ]);
    const complete = await terminal('complete');
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    // 每个文档至少保留末值，前面的真实输入可按原顺序保留。只有两个文档都输入过 A17 时才允许它出现两次。
    const allowed = replacement
      ? firstSegment.flatMap(segment => [[...segment, last], [...segment, replacement, last]])
      : [[last], ['A', last], ['A17', last], ['A', 'A17', last]];
    const values = steps.map(step => step.params?.value);
    expect.soft(allowed, '文档边界与真实输入顺序').toContainEqual(values);
    for (const [source, actions] of Object.entries({ stopped: stopped.events, preview: complete.events, steps })) {
      expect.soft(actions, source).toMatchObject(values.map(value => ({
        type: 'fill', locator: { name: '订单编号' }, params: { value },
      })));
      expect.soft(actions.map(a => a.target ?? main), source).toEqual(values.map(() => main));
    }
    expect.soft(steps.map(step => step.source)).toEqual(values.map(() => 'recorded'));
    expect.soft(new Set(steps.map(step => step.id)).size).toBe(values.length);
    await ui.locator('[data-action="append-recording"]:enabled').waitFor();
    expect(await displayed()).toEqual(values.map(value => [value]));

    // 刷新是夹具设置的文档边界，录制稿只包含连续编辑。检查原稿每步都作用于订单编号，备用编号保持空白。
    await field.evaluate(input => { (input as HTMLInputElement).value = ''; });
    expect(await field.inputValue()).toBe('');
    actual.length = 0;
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '订单编辑' }, steps };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    const result = await call('actions.execute_steps', { script, includeProgress: true });
    expect.soft(result).toMatchObject({ ok: true, progress: Object.fromEntries(steps.map(step => [step.id, 'pass'])) });
    expect.soft(actual.filter(entry => entry.includes('/input/'))).toEqual(
      values.map(value => generation + '/input/订单编号/' + value + '/true'));
    expect.soft(await field.inputValue()).toBe(last);
    expect(await page.getByLabel('备用编号').inputValue()).toBe('');
  }, 30_000);

  it('工作台已收到点击后刷新主文档，保留刷新前和新文档首次点击，下一轮只交付新操作', async () => {
    const { page } = session;
    const { increments, previews, terminal } = await observeRecording();
    async function checkLive(expected: string[]) {
      await vi.waitFor(() => expect(increments).toHaveLength(expected.length), { timeout: 5000 });
      await checkRecordedClicks({ increments }, expected);
    }
    async function checkRound(events: Action[], expected: string[]) {
      const complete = await terminal('complete');
      await checkRecordedClicks({ increments, complete: complete.events }, expected);
      await checkClicks(events, expected);
      increments.length = previews.length = 0;
      return complete.id;
    }

    let stopped: { events: Action[] };
    await call('record.start');
    try {
      await page.getByTestId('check').click();
      expect(await page.locator('output').textContent()).toBe('已核对');
      await checkLive(['check']);
      await page.reload();
      await page.getByTestId('details-link').click();
      expect(page.url()).toBe(home + '#details');
      expect(await page.locator('output').textContent()).toBe('');
      await checkLive(['check', 'details-link']);
    } finally { stopped = await call('record.stop'); }
    const first = await checkRound(stopped.events, ['check', 'details-link']);

    await call('record.start');
    try {
      await page.getByTestId('review').click();
      expect(page.url()).toBe('http://orders.test/review');
      await checkLive(['review']);
    } finally { stopped = await call('record.stop'); }
    expect(await checkRound(stopped.events, ['review'])).not.toBe(first);
  }, 30_000);

  it('beforeunload 时仍有待交付的真实点击，刷新后须收齐该点击或明确报告不完整', async () => {
    const { page } = session;
    const previous = await call('record.get_steps');
    const { terminal } = await observeRecording();
    let reply: Awaited<ReturnType<typeof session.client.callTool>>;
    await call('record.start');
    try {
      await page.getByTestId('check').evaluate(button => {
        sessionStorage.removeItem('orders.pending');
        let checks = 0;
        button.addEventListener('click', () => {
          if (document.querySelector('output')!.textContent === '已核对') checks++;
        });
        const recorder = window as Window & { __recBuf?: Action[] };
        window.addEventListener('click', event => {
          if (!event.isTrusted || event.target !== button || document.querySelector('output')!.textContent !== '已核对') return;
          const buffer = recorder.__recBuf;
          if (!Array.isArray(buffer) || buffer.length !== 1 || buffer[0]?.type !== 'click') return;
          // 暂扣录制器实际捕获的点击，到稍后注册的 beforeunload 才放回，避免轮询提前读走。
          const [pending] = buffer.splice(0, 1);
          window.addEventListener('beforeunload', () => {
            const tail = recorder.__recBuf;
            if (!Array.isArray(tail)) return;
            tail.push(pending);
            sessionStorage.setItem('orders.pending', JSON.stringify({ checks, tail }));
          }, { once: true });
        }, { once: true });
      });
      await page.getByTestId('check').click();
      expect(await page.locator('output').textContent()).toBe('已核对');
      await page.reload();
      await page.getByTestId('details-link').click();
      expect(page.url()).toBe(home + '#details');
      expect(await page.locator('output').textContent()).toBe('');
      const pending: { checks: number; tail: Action[] } = await page.evaluate(() => {
        const batch = sessionStorage.getItem('orders.pending');
        sessionStorage.removeItem('orders.pending');
        return JSON.parse(batch ?? '{}');
      });
      expect(pending.checks).toBe(1);
      await checkRecordedClicks({ pending: pending.tail }, ['check']);
    } finally { reply = await session.client.callTool({ name: 'record.stop', arguments: {} }); }
    const text = (reply.content as { type: string; text?: string }[]).find(block => block.type === 'text')?.text;
    if (!text) throw new Error('没有停录回执');
    if (reply.isError) {
      expect(text).toMatch(/录制不完整|RECORDING_INCOMPLETE/i);
      await terminal('interrupted');
      expect(await call('record.get_steps')).toEqual(previous);
    } else {
      const complete = await terminal('complete');
      await checkRecordedClicks({ complete: complete.events }, ['check', 'details-link']);
      await checkClicks(JSON.parse(text).events, ['check', 'details-link']);
    }
  }, 20_000);

  it.each(['完整', '损坏'])('同源子页采集点击后立即移除，末批%s时核对归属和旁观终态', async state => {
    const { page } = session;
    const damaged = state === '损坏';
    let baseline: { events: Action[] };
    await call('record.start');
    try { await page.getByTestId('details-link').click(); }
    finally { baseline = await call('record.stop'); }
    await checkClicks(baseline.events, ['details-link']);
    const previous = await call('record.get_steps');
    await page.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.src = '/edit';
      document.body.append(frame);
    });
    const check = page.frameLocator('iframe').getByTestId('check');
    await check.waitFor();
    const children = (await call<{ id: string; type: string }[]>('app.list_targets')).filter(target => target.type === 'webview');
    expect(children).toHaveLength(1);
    const child = children[0].id;
    expect(child).toBeTruthy();
    expect(child).not.toBe(main);
    const { increments, terminal } = await observeRecording();
    let reply: Awaited<ReturnType<typeof session.client.callTool>>;
    await call('record.start');
    try {
      await page.getByTestId('review').click();
      expect(page.url()).toBe('http://orders.test/review');
      await vi.waitFor(() => expect(increments).toHaveLength(1), { timeout: 5000 });
      await checkRecordedClicks({ increments }, ['review']);
      await check.evaluate((button, damage) => {
        // 在同一次点击的冒泡阶段核对业务结果和实际采集，两组仅改变是否破坏末批。
        window.addEventListener('click', event => {
          const buffer = (window as Window & { __recBuf?: (Action | null)[] }).__recBuf;
          if (!event.isTrusted || event.target !== button || document.querySelector('output')!.textContent !== '已核对') return;
          if (!Array.isArray(buffer) || buffer.length !== 1 || buffer[0]?.type !== 'click') return;
          if (damage) buffer.push(null);
          parent.document.body.dataset.childBatch = JSON.stringify(buffer.map(item => item?.type ?? null));
          frameElement!.remove();
        }, { once: true });
      }, damaged);
      await check.click();
      expect(await page.locator('body').getAttribute('data-child-batch')).toBe(damaged ? '["click",null]' : '["click"]');
      expect(page.frames()).toHaveLength(1);
      expect(await page.locator('output').textContent()).toBe('');
    } finally { reply = await session.client.callTool({ name: 'record.stop', arguments: {} }); }
    const text = (reply.content as { type: string; text?: string }[]).find(block => block.type === 'text')?.text;
    if (!text) throw new Error('没有停录回执');
    if (!damaged) {
      expect(reply.isError, text).not.toBe(true);
      const complete = await terminal('complete');
      const { steps } = await call<{ steps: Action[] }>('record.get_steps');
      // 两页加载同一份 /edit，用仍存在的同构控件验证定位，并单独核对已移除子页的原目标 ID。
      await checkRecordedClicks({ events: JSON.parse(text).events, steps, preview: complete.events },
        ['review', 'check'], [main, child]);
      return;
    }
    expect(reply.isError, text).toBe(true);
    expect(text).toMatch(/录制不完整|RECORDING_INCOMPLETE/i);
    await terminal('interrupted');
    expect(await call('record.get_steps')).toEqual(previous);
    expect((await call<{ events: Action[] }>('record.stop')).events).toEqual(baseline.events);
  }, 30_000);

  it('提交立即替换主文档，须收齐提交动作或明确告知录制不完整', async () => {
    const { page } = session;
    const previous = await call('record.get_steps');
    let reply: Awaited<ReturnType<typeof session.client.callTool>>;
    await call('record.start');
    try {
      await page.getByTestId('submit').click();
      await page.waitForURL('http://orders.test/receipt?order=A17');
    } finally { reply = await session.client.callTool({ name: 'record.stop', arguments: {} }); }
    expect(await page.locator('p').textContent()).toBe('已提交 A17');
    const text = (reply.content as { type: string; text?: string }[]).find(block => block.type === 'text')?.text;
    if (!text) throw new Error('没有停录回执');
    if (reply.isError) {
      expect(text).toMatch(/录制不完整|RECORDING_INCOMPLETE/i);
      expect(await call('record.get_steps')).toEqual(previous);
      return;
    }
    // 回执页已经没有提交按钮，重新打开原表单只为独立核对录下的定位。
    await page.goto(home);
    await checkClicks(JSON.parse(text).events, ['submit']);
  }, 20_000);
});
