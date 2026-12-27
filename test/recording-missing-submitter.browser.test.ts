import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { reportsMissingSubmitter } from './helpers/missing-submitter';

const home = 'http://orders.test/main';
const search = `<form id="search"><input name="order" aria-label="订单号">
  <button type="button" data-testid="cancel">取消</button></form>
  <script>
    // 子页提交后立即卸载。主页面重载时只从同一标签页恢复实际提交回执。
    const log = top.document.querySelector('output')
    if (window === top && sessionStorage.getItem('submitted')) {
      log.textContent = sessionStorage.getItem('submitted')
      sessionStorage.removeItem('submitted')
      log.dataset.restored = 'yes'
    }
    document.addEventListener('click', event => log.append('click:' + event.target.dataset.testid + '|'))
    document.addEventListener('submit', event => {
      event.preventDefault()
      const order = new FormData(event.target).get('order')
      log.append(location.pathname + ':' + order + ':' + (event.submitter?.dataset.testid ?? 'none') + '|')
      if (window !== top) frameElement.remove()
      else if (log.dataset.reload === 'yes' && order === 'A17') {
        sessionStorage.setItem('submitted', log.textContent)
        location.reload()
      }
    })
  </script>`;
type Action = Pick<Step, 'type' | 'locator' | 'params' | 'target'>;

describe.runIf(process.env.RECORD_STOP_LIVE === '1')('公开 MCP 录制没有提交控件的表单', () => {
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

  it.each([
    { scope: 'main', submit: 'Enter' },
    { scope: 'main', submit: 'Enter 后立即重载' },
    { scope: 'main', submit: 'beforeunload 时 requestSubmit' },
    { scope: 'child', submit: 'Enter' },
    { scope: 'child', submit: 'requestSubmit' },
  ])('$scope $submit 须指出缺口，旁观连接收到中断通知，重录按钮只记一次', async ({ scope, submit }) => {
    const { page } = session;
    const reload = submit === 'Enter 后立即重载';
    page.setDefaultTimeout(5000);
    const pattern = 'http://orders.test/**';
    await page.route(pattern, route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: route.request().url() === home ? `<title>订单主页</title><output data-reload="${reload ? 'yes' : 'no'}"></output>
        <button data-testid="review">查看记录</button>
        <form><button type="submit" data-testid="save">保存订单</button></form>
        ${search}${scope === 'child' ? '<iframe src="/child"></iframe>' : ''}`
        : '<title>子页查询</title>' + search,
    }));
    onTestFinished(() => page.unroute(pattern));
    await page.goto(home);
    const targets = await call<{ id: string; type: string; title: string; isMain?: boolean }[]>('app.list_targets');
    const main = targets.find(target => target.isMain)?.id;
    expect(main).toBeTruthy();
    const children = targets.filter(target => target.type === 'webview');
    if (scope === 'child') {
      expect(children).toMatchObject([{ title: '子页查询' }]);
      expect(children[0].id).toBeTruthy();
      expect(children[0].id).not.toBe(main);
    }
    const queryTarget = scope === 'child' ? children[0].id : main;

    async function recordButton(id: string) {
      await call('record.start');
      let stopped: { events: Action[] };
      try { await page.getByTestId(id).click(); }
      finally { stopped = await call('record.stop'); }
      const saved = await call<{ steps: Step[] }>('record.get_steps');
      for (const actions of [stopped.events, saved.steps]) {
        expect(actions).toHaveLength(1);
        const [{ type, locator, target }] = actions;
        expect([type, target ?? main]).toEqual(['click', main]);
        if (locator?.role) expect(locator.role).toBe('button');
        let button = page.getByRole('button', { name: locator?.name, exact: true });
        if (locator?.testId) button = button.and(page.getByTestId(locator.testId));
        if (locator?.css) button = button.and(page.locator(locator.css));
        if (locator?.text) button = button.and(page.getByText(locator.text, { exact: true }));
        expect(await button.count()).toBe(1);
        expect(await button.getAttribute('data-testid')).toBe(id);
      }
      return { saved, events: stopped.events };
    }

    const previous = await recordButton('review');
    const watcher = new RpcClient(new URL('/kernel-ws', session.workbenchUrl).href.replace(/^http/, 'ws'), {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket, requestTimeoutMs: 5000,
    });
    onTestFinished(() => watcher.close());
    const previews: { id: string | number; phase: string; events: Action[] }[] = [];
    const partial: Action[] = [];
    watcher.on('recording-preview', value => previews.push(value as typeof previews[number]));
    watcher.on('recording', value => partial.push(value as Action));
    await watcher.call('session.state');
    await call('record.start');
    let reply: Awaited<ReturnType<typeof session.client.callTool>>;
    try {
      const root = scope === 'child' ? page.frameLocator('iframe') : page;
      const query = root.getByLabel('订单号');
      await query.fill('A17');
      await query.blur();
      // 证明本轮已有可误追加的真实预览，且提交前没有关联点击。
      await vi.waitFor(() => expect(partial).toContainEqual(expect.objectContaining({
        type: 'fill', params: expect.objectContaining({ value: 'A17' }),
      })), { timeout: 5000 });
      if (submit === 'beforeunload 时 requestSubmit') {
        await page.evaluate(() => {
          // 晚于开录再注册。只有应用的提交监听器已取消默认行为，才保存这次真实回执。
          const form = document.querySelector<HTMLFormElement>('#search')!;
          window.addEventListener('beforeunload', () => {
            window.addEventListener('submit', event => {
              if (event.target === form && event.defaultPrevented) {
                sessionStorage.setItem('submitted', document.querySelector('output')!.textContent!);
              }
            }, { once: true });
            form.requestSubmit();
          }, { once: true });
        });
        await page.reload();
        expect(await page.locator('output').getAttribute('data-restored')).toBe('yes');
      } else if (submit !== 'requestSubmit') {
        // 按键按下后子页同步卸载，松键时不再依赖原输入框。
        await query.focus();
        await page.keyboard.press('Enter');
        if (reload) await page.locator('output[data-restored="yes"]').waitFor({ state: 'attached' });
      } else {
        await page.evaluate(() => document.querySelector('iframe')!.contentDocument!.querySelector('form')!.requestSubmit());
      }
    } finally { reply = await session.client.callTool({ name: 'record.stop', arguments: {} }); }
    const receipt = 'click:review|/' + scope + ':A17:none|';
    expect(await page.locator('output').textContent()).toBe(receipt);
    expect(await page.locator('iframe').count()).toBe(0);
    const error = (reply.content as { text?: string }[]).map(item => item.text).join(' ');
    expect.soft(reply.isError).toBe(true);
    expect.soft(reportsMissingSubmitter(error), error).toBe(true);
    expect(await watcher.call('session.state')).toMatchObject({ mode: 'idle' });
    const id = previews[0]?.id;
    expect.soft(typeof id === 'string' ? id.trim().length > 0 : typeof id === 'number').toBe(true);
    expect.soft(previews).toMatchObject([{ id, phase: 'live', events: [] }, { id, phase: 'interrupted', events: [] }]);
    // 同一连接的状态回执之后再清点，拒绝重复、误归主页面或凭空补出的取消点击。
    expect.soft(partial.map(({ type, target, params }) => [type, target ?? main, params?.value]))
      .toEqual([['fill', queryTarget, 'A17']]);
    expect.soft(await call('record.get_steps')).toEqual(previous.saved);
    const idle = await call<{ events: Action[] }>('record.stop');
    expect.soft(idle.events).toEqual(previous.events);

    // 停录时发生的另一次真实提交也不能污染下一轮。
    await page.locator('#search').evaluate((form: HTMLFormElement) => {
      form.querySelector('input')!.value = 'idle';
      form.requestSubmit();
    });
    await recordButton('save');
    expect(await page.locator('output').textContent()).toBe(receipt + '/main:idle:none|click:save|/main:null:save|');
  }, 30_000);
});
