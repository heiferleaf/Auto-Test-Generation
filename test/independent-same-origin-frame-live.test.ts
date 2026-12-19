import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TargetInfo } from '../src/cdp/targets';
import type { SerializedNode } from '../src/cdp/adapter';
import { SCRIPT_SCHEMA, type Script, type Step } from '../src/types/step';
import { locator, orderStyle, outlinedOrders, useOrderSession } from './helpers/independent-order-session';

const input = { role: 'textbox', name: '订单号' };
const local = 'http://orders.test/form';
const foreign = 'http://orders.test:8080/form';
const untouched = ['', ''];
const submitted = ['R-204', 'pointerdown:R-204:true:可提交 R-204\nclick:R-204:true:可提交 R-204\n'];

// The same controls exist in every document. A misplaced action leaves its own visible receipt.
function form(label: string, marker: string) {
  return String.raw`<!doctype html><meta charset="utf-8"><title>${label}</title>${orderStyle}
    <i aria-hidden="true" style="position:absolute;left:216px;top:8px;width:16px;height:16px;background:${marker}"></i>
    <input aria-label="订单号" data-testid="${label}">
    <button id="live" style="left:${label === '内嵌订单' ? 300 : 40}px" aria-label="确认订单">${label}</button>
    <p></p><output></output>
    <script>
      const field = document.querySelector('input')
      field.oninput = () => setTimeout(() => {
        document.querySelector('p').textContent = '可提交 ' + field.value
      }, 200)
      for (const type of ['pointerdown', 'click']) {
        document.querySelector('button').addEventListener(type, event => {
          const status = document.querySelector('p').textContent
          document.querySelector('output').append([type, field.value, event.isTrusted, status].join(':') + '\n')
        })
      }
    </script>`;
}

function order(target: string): Step[] {
  return [
    { id: 'enter', type: 'fill', source: 'agent', target, locator: input, params: { value: 'R-204' } },
    { id: 'ready', type: 'waitUntil', source: 'agent', target, params: {
      timeoutMs: 3000, assertion: { kind: 'textContains', value: '可提交 R-204' },
    } },
    { id: 'submit', type: 'click', source: 'agent', target, locator },
    { id: 'home', type: 'assert', source: 'agent', expect: { kind: 'titleIs', value: '订单主页' } },
  ];
}

describe.runIf(process.env.SAME_ORIGIN_FRAME_LIVE === '1')('公开 MCP 访问同源嵌入订单', () => {
  const session = useOrderSession();
  const { call } = session;
  const pageErrors: string[] = [];

  async function serveOrders() {
    const { page } = session;
    page.on('pageerror', error => pageErrors.push(error.message));
    // Serve both origins inside this browser, without relying on DNS or an external service.
    await page.route('http://orders.test*/**', route => {
      const url = route.request().url();
      const body = url === local ? form('内嵌订单', '#00ff00') : url === foreign ? form('外部订单', '#0000ff') :
        form('订单主页', '#ff0000') + `
          <iframe name="orders" src="${local}" style="position:absolute;left:24px;top:115px;width:480px;height:180px;border:0"></iframe>
          <iframe name="external" src="${foreign}" style="position:absolute;left:512px;top:115px;width:100px;height:180px"></iframe>`;
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    });
  }

  async function expectNoFrameEndpoint() {
    const cdp = await session.page.context().newCDPSession(session.page);
    try {
      const { targetInfos } = await cdp.send('Target.getTargets');
      expect(targetInfos.filter(item => item.url === local || item.url === foreign)).toEqual([]);
    } finally { await cdp.detach(); }
  }

  let serving: Promise<void> | undefined;
  beforeEach(async () => {
    serving ??= serveOrders();
    await serving;
    const { page } = session;
    await page.goto('http://orders.test/home');
    expect(await page.evaluate(() => Array.from(document.querySelectorAll('iframe'), f => f.contentDocument?.title ?? null)))
      .toEqual(['内嵌订单', null]);
    await expectNoFrameEndpoint();
  });
  afterEach(() => { expect(pageErrors.splice(0)).toEqual([]); });

  async function discover() {
    const targets = await call<TargetInfo[]>('app.list_targets');
    expect(targets.filter(t => t.isMain).map(t => t.type)).toEqual(['page']);
    expect(targets.map(t => t.type).sort()).toEqual(['page', 'webview']);
    const id = targets.find(t => t.type === 'webview')!.id;
    expect(id.trim()).not.toBe('');
    expect(id).not.toBe(targets.find(t => t.type === 'page')!.id);
    return id;
  }

  async function execute(steps: Step[]) {
    const draft: Script = { schema: SCRIPT_SCHEMA, app: { name: 'orders' }, steps };
    const script = await call<Script>('script.import', { json: JSON.stringify(draft) });
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    return call('actions.execute_steps', { script, includeProgress: true });
  }

  function evidence() {
    const { page } = session;
    return Promise.all([page.mainFrame(), page.frame({ name: 'orders' })!, page.frame({ name: 'external' })!]
      .map(frame => frame.evaluate(() => [document.querySelector('input')!.value, document.querySelector('output')!.textContent])));
  }

  it('无独立端点的同源订单可稳定定位、截图和回放，省略目标回到主页面', async () => {
    const id = await discover();
    expect(await discover()).toBe(id);
    const nodes = await call<SerializedNode[]>('page.snapshot', { targetId: id });
    expect(nodes.filter(node => node.role === 'textbox').map(node => node.testId)).toEqual(['内嵌订单']);
    const { pngBase64 } = await call<{ pngBase64: string }>('page.screenshot', { targetId: id, highlight: locator });
    const image = PNG.sync.read(Buffer.from(pngBase64, 'base64'));
    expect([image.width, image.height]).toEqual([480, 180]);
    // The child has a green marker. The same crop of the host has a red one.
    const offset = (16 * image.width + 224) * 4;
    expect([...image.data.subarray(offset, offset + 4)]).toEqual([0, 255, 0, 255]);
    expect(outlinedOrders(pngBase64)).toEqual(['live']);

    const result = await execute(order(id));
    expect(await evidence()).toEqual([untouched, submitted, untouched]);
    expect(result).toMatchObject({ ok: true, progress: { enter: 'pass', ready: 'pass', submit: 'pass', home: 'pass' } });
  }, 60_000);

  it('仅宿主出现就绪文字时，子页等待失败且三份表单都没有按下或提交', async () => {
    const id = await discover();
    const { page } = session;
    const frame = page.frame({ name: 'orders' })!;
    // Keep the control enabled so skipping the wait would produce real pointer events.
    await frame.locator('input').evaluate(field => { field.oninput = null; });
    await page.locator('p').evaluate(status => { status.textContent = '可提交 R-204'; });
    const result = await execute(order(id));
    expect(await frame.locator('p').textContent()).toBe('');
    expect(await evidence()).toEqual([untouched, ['R-204', ''], untouched]);
    expect(result).toMatchObject({ ok: false, failedStepId: 'ready', progress: { enter: 'pass', ready: 'fail' } });
    expect(result).not.toHaveProperty('progress.submit');
    expect(result).not.toHaveProperty('progress.home');
  }, 60_000);

  it('同名同址重建后，旧标识不能读取、回放或单独提交，新标识仍可完成订单', async () => {
    const { page } = session;
    const id = await discover();
    const steps = order(id);
    expect(await execute(steps)).toMatchObject({ ok: true });
    expect(await evidence()).toEqual([untouched, submitted, untouched]);

    // Load the old click before replacement so no discovery or script preparation
    // intervenes between replacing the document and trying to submit through the old ID.
    const oldClick: Script = {
      schema: SCRIPT_SCHEMA, app: { name: 'orders' }, steps: steps.filter(step => step.type === 'click'),
    };
    expect(await call('script.open', { script: oldClick })).toMatchObject({ opened: true });
    const original = page.frame({ name: 'orders' })!;
    await page.locator('iframe[name=orders]').evaluate(frame => frame.replaceWith(frame.cloneNode(true)));
    await page.frameLocator('iframe[name=orders]').locator('input').waitFor();
    expect(original.isDetached()).toBe(true);
    const stale = await call('actions.execute_steps', { script: oldClick });
    expect.soft(await evidence()).toEqual([untouched, untouched, untouched]);
    expect(stale).toMatchObject({ ok: false, failedStepId: 'submit' });
    const replacement = await discover();
    expect(replacement).not.toBe(id);
    await expect(call('page.snapshot', { targetId: id })).rejects.toThrow();
    expect(await execute(steps)).toMatchObject({ ok: false, failedStepId: 'enter' });
    expect(await execute(steps.filter(step => step.type === 'click'))).toMatchObject({ ok: false, failedStepId: 'submit' });
    expect(await evidence()).toEqual([untouched, untouched, untouched]);

    expect(await execute(order(replacement))).toMatchObject({ ok: true });
    expect(await evidence()).toEqual([untouched, submitted, untouched]);
  }, 60_000);

  it.each(['同名替换', '跨源导航'])('显式子页计时在%s后拒绝旧标识并停止后续提交', async change => {
    const { page } = session;
    const target = await discover();
    const original = page.frame({ name: 'orders' })!;
    const timer: Step = { id: 'pause', type: 'wait', source: 'agent', params: { durationMs: 300 } };
    const script: Script = {
      schema: SCRIPT_SCHEMA, app: { name: 'orders' },
      steps: [{ ...timer, target }, { id: 'submit', type: 'click', source: 'agent', locator }],
    };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    const run = () => call('actions.execute_steps', { script, includeProgress: true });
    const started = performance.now();
    expect(await run()).toMatchObject({ ok: true, progress: { pause: 'pass', submit: 'pass' } });
    expect(performance.now() - started).toBeGreaterThanOrEqual(290);
    const once = [['', 'pointerdown::true:\nclick::true:\n'], untouched, untouched];
    expect(await evidence()).toEqual(once);

    // The observer changes the frame without any intervening MCP discovery or script preparation.
    if (change === '同名替换') {
      await page.locator('iframe[name=orders]').evaluate(el => el.replaceWith(el.cloneNode(true)));
      await page.frameLocator('iframe[name=orders]').locator('input').waitFor();
      expect(original.isDetached()).toBe(true);
      expect(page.frame({ name: 'orders' })!.url()).toBe(local);
    } else {
      await original.goto(foreign);
      expect(page.frame({ name: 'orders' })).toBe(original);
      expect(await page.locator('iframe[name=orders]').evaluate(el => (el as HTMLIFrameElement).contentDocument === null)).toBe(true);
    }
    await expectNoFrameEndpoint();
    expect(await evidence()).toEqual(once);
    const stale = await run();
    const afterStale = await evidence();
    expect.soft(afterStale).toEqual(once);
    expect.soft(stale).toMatchObject({ ok: false, failedStepId: 'pause', progress: { pause: 'fail' } });
    expect.soft(stale).not.toHaveProperty('progress.submit');
    const unboundStart = performance.now();
    expect(await execute([timer])).toMatchObject({ ok: true, progress: { pause: 'pass' } });
    expect(performance.now() - unboundStart).toBeGreaterThanOrEqual(290);
    expect(await evidence()).toEqual(afterStale);
  }, 60_000);

  async function navigateToForeignOrder() {
    const { page } = session;
    const id = await discover();
    const frame = page.frame({ name: 'orders' })!;
    await frame.goto(foreign);
    expect(page.frame({ name: 'orders' })).toBe(frame);
    expect(await frame.title()).toBe('外部订单');
    expect(await page.locator('iframe[name=orders]').evaluate(el => (el as HTMLIFrameElement).contentDocument === null)).toBe(true);
    await expectNoFrameEndpoint();
    return id;
  }

  it('同一 Frame 变成外源后，尚未刷新清单时旧点击稿也不能提交', async () => {
    const id = await navigateToForeignOrder();
    const result = await execute(order(id).filter(step => step.type === 'click'));
    expect.soft(await evidence()).toEqual([untouched, untouched, untouched]);
    expect(result).toMatchObject({ ok: false, failedStepId: 'submit' });
  }, 60_000);

  it('同一个 Frame 导航至外源后，刷新只列主页面并拒绝旧标识', async () => {
    const id = await navigateToForeignOrder();
    const targets = await call<TargetInfo[]>('app.list_targets');
    expect(targets).toEqual([expect.objectContaining({ type: 'page', isMain: true })]);
    await expect(call('page.snapshot', { targetId: id })).rejects.toThrow();
    await expect(call('page.screenshot', { targetId: id, highlight: locator })).rejects.toThrow();
    expect(await execute(order(id))).toMatchObject({ ok: false, failedStepId: 'enter' });
    expect(await evidence()).toEqual([untouched, untouched, untouched]);
  }, 60_000);
});
