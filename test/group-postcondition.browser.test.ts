import { describe, expect, it } from 'vitest';
import type { RunResultWithTrace } from '../src/types/run';
import type { Script } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { launchContractBrowser } from './helpers/independent-ui-browser';

// GROUP_POSTCONDITION_LIVE=1 runs the public stdio server, shared workbench and isolated target browser.
describe.runIf(process.env.GROUP_POSTCONDITION_LIVE === '1')('UC-06 订单组结果按主界面判定', () => {
  const session = useOrderSession();
  const { call } = session;
  const events: string[] = [];
  let serving: Promise<void> | undefined;
  async function serve() {
    session.page.on('console', msg => {
      if (msg.text().startsWith('order:')) events.push(msg.text());
    });
    await session.page.route('https://orders.test/**', route => {
      const url = new URL(route.request().url());
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: url.pathname === '/detail'
        ? `<title>订单明细</title><button id="submit">提交订单</button><p id="receipt">A17 已受理</p>
          <script>document.querySelector('button').onclick = e => parent.sendOrder(e.isTrusted)</script>`
        : `<title>订单台</title><p id="ready">待处理</p>
          <section id="receipt" style="position:absolute;left:306px;top:62px;width:184px;height:48px">
            <span>尚未提交</span><span hidden>A17 已受理</span><input value="A17 已受理">
            <i id="marker" style="position:absolute;right:0;top:0;width:24px;height:24px;background:gray"></i>
          </section>
          <iframe src="/detail" width="240" height="140"></iframe><button id="finish">结单</button>
          <script>
            window.sendOrder = trusted => {
              console.log('order:submit:' + trusted)
              document.querySelector('#receipt span').textContent = '${url.search === '?reject' ? 'A17 已拒绝' : 'A17 已受理'}'
              document.querySelector('#marker').style.background = '${url.search === '?reject' ? 'red' : 'lime'}'
            }
            document.querySelector('#finish').onclick = e => console.log('order:finish:' + e.isTrusted)
          </script>` });
    });
  }

  it.each([
    { mode: 'accept', implicit: false }, { mode: 'reject', implicit: false }, { mode: 'accept', implicit: true },
  ])('核对本次回执，排除子页、隐藏副本与输入草稿 ($mode, 默认目标=$implicit)', async ({ mode, implicit }) => {
    await (serving ??= serve());
    events.length = 0;
    await session.page.goto('https://orders.test/home?' + mode);
    const targets = await call<{ id: string; title: string }[]>('app.list_targets');
    const desk = targets.find(t => t.title === '订单台')!.id;
    const detail = targets.find(t => t.title === '订单明细')!.id;
    expect(detail).not.toBe(desk);
    if (implicit) {
      // Only the main window can satisfy the default-target positive case.
      await session.page.frameLocator('iframe').locator('#receipt').evaluate(el => { el.textContent = '请查订单台'; });
    }
    const locator = { css: '#receipt' };
    const read = (targetId: string) => call('page.read_text', { targetId, locator });
    expect(await read(desk)).toMatchObject({ text: '尚未提交' });
    expect(await read(detail)).toMatchObject({ text: implicit ? '请查订单台' : 'A17 已受理' });
    const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: '订单台' }, steps: [{
      id: 'route', type: 'assert', ...(!implicit && { target: desk }), source: 'agent',
      control: { kind: 'if', condition: { kind: 'textContains', locator: { css: '#ready' }, value: '待处理' } },
      children: [{ id: 'send', type: 'click', target: detail, source: 'agent', locator: { css: '#submit' } }],
      expect: { kind: 'textContains', locator, value: 'A17 已受理' },
    }, { id: 'finish', type: 'click', source: 'agent', target: desk, locator: { css: '#finish' } }] };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    expect(events).toEqual([]);
    const result = await call<RunResultWithTrace>('actions.execute_steps', { script, includeTrace: true });
    const accepted = mode === 'accept';
    expect(await read(desk)).toMatchObject({ text: accepted ? 'A17 已受理' : 'A17 已拒绝' });
    if (implicit) expect(await read(detail)).toMatchObject({ text: '请查订单台' });
    const marker = session.page.locator('#marker');
    const color = () => marker.evaluate(el => getComputedStyle(el).backgroundColor);
    expect(await color()).toBe(accepted ? 'rgb(0, 255, 0)' : 'rgb(255, 0, 0)');
    expect(events, JSON.stringify(result)).toEqual(accepted ? ['order:submit:true', 'order:finish:true'] : ['order:submit:true']);
    expect(result.ok).toBe(accepted);
    expect(result.trace.events).toEqual([
      { stepId: 'route', status: 'pass', decision: true }, { stepId: 'send', status: 'pass' },
      { stepId: 'route', status: accepted ? 'pass' : 'fail' }, ...(accepted ? [{ stepId: 'finish', status: 'pass' }] : []),
    ]);
    if (accepted) return;
    expect(result.failedStepId).toBe('route');
    expect(result.error).toMatch(/A17 已受理|不包含|未包含|未出现|未匹配/);
    expect(result.progress).toEqual({ send: 'pass', route: 'fail' });

    // A late recapture would be blue, the previous success green and an earlier condition shot gray.
    await session.page.locator('#receipt span').first().evaluate(el => { el.textContent = '回执已归档'; });
    await marker.evaluate(el => { el.style.background = 'blue'; });
    expect(await read(desk)).toMatchObject({ text: '回执已归档' });
    expect(await color()).toBe('rgb(0, 0, 255)');
    const browser = await launchContractBrowser();
    try {
      const ui = await browser.newPage();
      ui.setDefaultTimeout(5000);
      await ui.goto(session.workbenchUrl);
      const card = ui.locator('[data-cfg-node="route"][data-cfg-status="fail"]');
      await card.waitFor();
      expect((await card.innerText()).replace(/\s+/g, ' ')).toMatch(/(?:选择|判断|条件).*待处理.*(?:期望|后置).*A17 已受理/);
      expect(await ui.locator('[data-run-notice]').innerText()).toContain(result.error!);
      const stage = ui.locator('[data-stage][data-failure-capture="ready"]');
      const pixel = await stage.locator('img').evaluate(async el => {
        const img = el as HTMLImageElement;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, 0, 0);
        // Centre of the marker on the original 640 × 360 target, independent of the UI overlay.
        return Array.from(ctx.getImageData(478 * canvas.width / 640, 74 * canvas.height / 360, 1, 1).data);
      });
      expect(pixel).toEqual([255, 0, 0, 255]);
      const image = (await stage.locator('img').boundingBox())!;
      const highlight = stage.locator('[data-highlight-step="route"].is-fail');
      await highlight.waitFor();
      const box = (await highlight.boundingBox())!;
      const scale = Math.min(image.width / 640, image.height / 360);
      expect(Math.abs(box.width - 184 * scale)).toBeLessThan(3);
      expect(Math.abs(box.height - 48 * scale)).toBeLessThan(3);
      expect(Math.abs(box.x + box.width / 2 - (image.x + image.width / 2 + (306 + 92 - 320) * scale))).toBeLessThan(3);
      expect(Math.abs(box.y + box.height / 2 - (image.y + image.height / 2 + (62 + 24 - 180) * scale))).toBeLessThan(3);
      expect(events, JSON.stringify(result)).toEqual(['order:submit:true']);
    } finally { await browser.close(); }
  }, 30_000);
});
