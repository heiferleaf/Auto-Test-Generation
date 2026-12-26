import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { SCRIPT_SCHEMA, type Script } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const live = process.env.GENERIC_OBSERVATION_LIVE === '1' || !!process.env.INDEPENDENT_ORDER_ELECTRON;
type Target = { id: string; type: string; title: string };

// Advancing a paused renderer can leave it delivering animation frames even
// after a second pause. Each comparison therefore owns its own renderer.
describe.runIf(live).each([
  ['稳定', undefined],
  ['固定定位', undefined],
  ['定位容器缩放', undefined],
  ['子页', undefined],
  ['复核高子页', undefined],
  ['复核框架透明', /透明|不可见|隐藏|命中|遮挡|变化|改变|失效|不可用|not visible|invisible|hidden|opacity/i],
  ['复核按钮透明', /透明|不可见|隐藏|命中|遮挡|变化|改变|失效|不可用|not visible|invisible|hidden|opacity/i],
  ['滚动', undefined],
  ['持续移动', /稳定|位置|移动|stable|moving|position/i],
  ['被遮挡', /遮挡|覆盖|命中|可点击|点击位置|接收|covered|intercept|hit target/i],
  ['悬停禁用', /禁用|不可用|未启用|不可操作|disabled|not enabled/i],
  ['悬停替换', /替换|失效|移除|改变|变化|变更|脱离|replaced|changed|detached|stale/i],
  ['移动无回执', /移动|超时|回执|timeout|mouse move/i],
] as const)('公开 MCP 点击 · %s', (mode, reason) => {
  const session = useOrderSession();
  const { call } = session;

  it(reason ? '本步失败，所有对象均未收到按下' : '仅指定订单收到一次可信按下和点击', async () => {
    const { page } = session;
    await page.route('http://orders.test/**', route => {
      const path = new URL(route.request().url()).pathname;
      const frame = path === '/detail';
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
        <title>${frame ? '内嵌订单' : '主订单'}</title>
        <style>
          button, #cover {position:absolute;left:80px;top:60px;width:240px;height:60px}
          #cover {background:white}
          iframe {position:absolute;left:30px;top:150px;width:460px;height:180px;border:0}
        </style>
        <button id="pay">确认支付</button><output></output>
        <script>
          if (window === top) window.events = []
          const original = document.querySelector('button')
          for (const type of ['pointerdown', 'click']) document.addEventListener(type, event => {
            top.events.push([document.title, event.target === original, type, event.isTrusted, event.pointerType, event.button])
          }, true)
          original.onclick = () => document.querySelector('output').append('已支付')
          window.moves = 0
          original.addEventListener('pointermove', () => window.moves++)
          const raf = requestAnimationFrame, cancel = cancelAnimationFrame, queued = new Map()
          let serial = 0, painted = false
          function holdFrames() {
            window.requestAnimationFrame = fn => { queued.set(--serial, fn); return serial }
            window.cancelAnimationFrame = id => { if (!queued.delete(id)) cancel(id) }
            requestAnimationFrame(() => painted = true)
          }
          function releaseFrames() {
            window.requestAnimationFrame = raf
            window.cancelAnimationFrame = cancel
            for (const fn of queued.values()) requestAnimationFrame(fn)
            queued.clear()
          }
          ${path === '/pump' ? `
            window.paints = 0
            requestAnimationFrame(function tick() { paints++; requestAnimationFrame(tick) })
          ` : ''}
        </script>
        ${path === '/host' ? '<iframe name="detail" src="/detail"></iframe>' : ''}` });
    });
    const child = mode === '子页' || mode === '复核高子页' || mode === '复核框架透明';
    const pause = mode !== '滚动' && mode !== '复核框架透明' && mode !== '复核按钮透明';
    const direct = child && pause;
    const title = child ? '内嵌订单' : '主订单';
    const stalledMove = mode === '移动无回执';
    await page.goto('http://orders.test/' + (child ? 'host' : stalledMove ? 'pump' : 'main'));
    if (mode === '复核高子页') {
      await page.evaluate(() => { document.querySelector('iframe')!.style.height = '950px'; });
      expect(await page.evaluate('document.querySelector("iframe").getBoundingClientRect().height > innerHeight')).toBe(true);
      expect(await page.evaluate('document.elementFromPoint(230,240) === document.querySelector("iframe")')).toBe(true);
    }
    const root = child ? page.frame({ name: 'detail' })! : page.mainFrame();
    await root.evaluate(mode => {
      const button = document.querySelector('button')!;
      if (mode === '固定定位') {
        document.body.style.cssText = 'overflow:hidden;height:0';
        const box = document.createElement('div');
        box.style.cssText = 'overflow:hidden;width:20px;height:20px';
        button.before(box);
        button.style.position = 'fixed';
        box.append(button);
      }
      if (mode === '定位容器缩放') {
        const box = document.createElement('div');
        box.style.cssText = 'position:absolute;left:10px;top:10px;overflow:hidden;width:320px;height:120px;transform:scale(1.5);transform-origin:0 0';
        button.before(box);
        button.style.cssText = 'left:60px;top:40px';
        box.append(button);
      }
      if (mode === '滚动') button.style.top = '1100px';
      if (mode === '被遮挡') button.insertAdjacentHTML('afterend', '<div id="cover">阻挡</div>');
      button.addEventListener('pointerenter', () => {
        if (mode === '悬停禁用') button.disabled = true;
        if (mode === '悬停替换') button.replaceWith(button.cloneNode(true));
        if (mode === '复核框架透明') (window.frameElement as HTMLElement).style.opacity = '0';
        if (mode === '复核按钮透明') button.style.opacity = '0';
      }, { once: true });
    }, mode);
    if (mode === '固定定位' || mode === '定位容器缩放') {
      expect(await root.evaluate(() => {
        const button = document.querySelector('button')!;
        const box = button.parentElement!.getBoundingClientRect();
        const { left, top, right, bottom } = button.getBoundingClientRect();
        const hits = [left + 2, right - 2].flatMap(x =>
          [top + 2, bottom - 2].map(y => document.elementFromPoint(x, y) === button));
        return [box.width, box.height, ...hits];
      })).toEqual(mode === '固定定位' ? [20, 20, true, true, true, true] : [480, 180, true, true, true, true]);
      if (mode === '固定定位') expect(await root.evaluate('document.body.offsetHeight')).toBe(0);
    }
    const matches = (await call<Target[]>('app.list_targets')).filter(t =>
      t.type === (child ? 'webview' : 'page') && t.title === title);
    expect(matches).toHaveLength(1);
    const target = matches[0].id;
    const locator = mode === '复核按钮透明' ? { css: '#pay' } : { role: 'button', name: '确认支付', textExact: true };
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '订单' }, steps: [
      { id: 'pay', type: 'click', source: 'agent', target, locator },
    ] };
    if (!direct) expect(await call('script.open', { script })).toMatchObject({ opened: true });

    const cdp = await page.context().newCDPSession(page);
    const clock = () => root.evaluate<number>('performance.now()');
    const frames = child ? [page.mainFrame(), root] : [root];
    const hold = pause && !stalledMove;
    async function verifyDelivery() {
      expect.soft(await page.evaluate('window.events')).toEqual(reason ? [] : [
        [title, true, 'pointerdown', true, 'mouse', 0], [title, true, 'click', true, 'mouse', 0],
      ]);
      expect.soft(await root.evaluate("document.querySelector('output').textContent")).toBe(reason ? '' : '已支付');
      if (child) expect(await page.evaluate("document.querySelector('output').textContent")).toBe('');
    }
    let stop = false;
    let motion: Promise<void> | undefined;
    let pending: Promise<unknown> | undefined;
    const deadline = new AbortController();
    let moves = 0;
    // Page timers pause too. Move the real DOM from the driver, keeping (200,90)
    // clickable throughout so that checking a single point cannot detect the motion.
    async function move() {
      while (!stop) {
        await root.evaluate(x => { document.querySelector('button')!.style.left = x + 'px'; }, 60 + ++moves % 101);
        await delay(3);
      }
    }
    try {
      if (mode === '滚动') {
        expect(await root.evaluate('original.getBoundingClientRect().top > innerHeight')).toBe(true);
      } else if (pause) {
        if (stalledMove) await page.waitForFunction('window.paints > 2');
        else {
          // Let the initial render finish. Pausing during it can leave Chromium
          // waiting for another frame to deliver even the first pointer move.
          await root.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
          await delay(750);
        }
        await cdp.send('Emulation.setVirtualTimePolicy', { policy: 'pause' });
        // Virtual time stalls the browser clock. Hold page callbacks separately:
        // requesting a native frame can itself delay a trusted mouse move.
        if (hold) for (const frame of frames) await frame.evaluate('holdFrames()');
        await root.evaluate('window.ticked = false; setTimeout(() => window.ticked = true, 0)');
        const t = await clock();
        await delay(200);
        expect(await clock()).toBe(t);
        if (stalledMove) await vi.waitFor(async () => {
          const paints = await root.evaluate('window.paints');
          await delay(200);
          expect(await root.evaluate('window.paints')).toBe(paints);
        }, { timeout: 4000, interval: 300 });
        expect(await root.evaluate('document.elementFromPoint(200,90) === original')).toBe(mode !== '被遮挡');
        if (mode === '持续移动') motion = move();
      }
      expect(await page.evaluate('window.events')).toEqual([]);
      const before = await clock();
      pending = direct ? call('page.click', { targetId: target, locator }) :
        call('actions.execute_steps', { script, includeProgress: true });
      const result = await Promise.race([
        pending, delay(18_000, 'timeout', { signal: deadline.signal }),
      ]);
      if (result === 'timeout') throw new Error('请求 18s 未完成，停绘期间的事件 ' + JSON.stringify(await page.evaluate('window.events')));
      if (mode === '滚动') expect(await page.evaluate('scrollY')).toBeGreaterThan(0);
      if (mode === '持续移动') expect(moves).toBeGreaterThan(2);
      if (mode === '悬停禁用') expect(await root.evaluate('original.disabled')).toBe(true);
      if (mode === '悬停替换') expect(await root.evaluate('original.isConnected')).toBe(false);
      if (mode === '被遮挡') expect(await root.evaluate('document.elementFromPoint(200,90).id')).toBe('cover');
      if (mode === '复核框架透明') expect(await root.evaluate('getComputedStyle(window.frameElement).opacity')).toBe('0');
      if (mode === '复核按钮透明') expect(await root.evaluate('getComputedStyle(original).opacity')).toBe('0');
      if (pause) {
        expect(await clock()).toBe(before);
        expect(await root.evaluate('window.ticked')).toBe(false);
      }
      if (stalledMove) expect(await root.evaluate('window.moves')).toBe(0);
      if (hold) for (const frame of frames) expect(await frame.evaluate('painted')).toBe(false);
      await verifyDelivery();
      if (reason) {
        expect(result, JSON.stringify(result)).toMatchObject({
          ok: false, failedStepId: 'pay', progress: { pay: 'fail' }, error: expect.stringMatching(reason),
        });
        // A move can be dispatched even when no press was attempted. Keep any separate click diagnostic.
        const diagnostic = (result as { error: string }).error
          .replace(/(?:鼠标|指针|光标)?(?:移动|移入)(?:事件|请求)?\s*(?:已派发|结果未确认|回执未知)|已派发(?:鼠标|指针|光标)(?:移动|移入)/g, '')
          .replace(/(?:mouse|pointer)\s*move(?: event)? (?:was |has been )?already dispatched|(?:already dispatched|unknown outcome for) (?:the )?(?:mouse|pointer)\s*move/gi, '');
        expect(diagnostic).not.toMatch(/结果未确认|回执未知|已派发|已按下|已点击|already dispatched|unknown outcome|(?:press|click|mouse\s*down) (?:was )?dispatched/i);
      } else {
        expect(result, JSON.stringify(result)).toMatchObject(direct ? { ok: true } : { ok: true, progress: { pay: 'pass' } });
      }
    } finally {
      deadline.abort();
      stop = true;
      try {
        await motion;
        if (pause) await cdp.send('Emulation.setVirtualTimePolicy', { policy: 'advance' });
        if (hold) for (const frame of frames) await frame.evaluate('releaseFrames()');
        await pending;
      } finally { await cdp.detach(); }
    }
    if (pause) {
      if (stalledMove) await page.waitForFunction('window.moves > 0', undefined, { timeout: 3000 });
      if (hold) for (const frame of frames) await frame.waitForFunction('painted', undefined, { timeout: 3000 });
      await delay(400);
      await verifyDelivery();
    }
  }, 35_000);
});
