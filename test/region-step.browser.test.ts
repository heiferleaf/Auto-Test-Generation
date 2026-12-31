import { join } from 'node:path';
import { chromium } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import type { RunResultWithTrace } from '../src/types/run';
import type { Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { launchContractBrowser } from './helpers/independent-ui-browser';
import { surfaces, useScopedClickSession, type Surface } from './helpers/scoped-click-session';
import { temporaryReports } from './helpers/temporary-reports';

// GENERIC_OBSERVATION_LIVE=1. The offscreen Electron fixture adds a native webview
// to the same main page and same-origin frame exercised in headless Chrome.
const electron = process.env.INDEPENDENT_ORDER_ELECTRON;
const documents: Surface[] = electron ? [...surfaces] : surfaces.slice(0, 2);

it.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')(
  'frameText 同源子页在读取区域的一刻才换单，恢复原标识也不能用另一单的清单放行提交', async () => {
    const browser = process.env.INDEPENDENT_CHROME_EXE
      ? await chromium.launch({ executablePath: process.env.INDEPENDENT_CHROME_EXE, headless: true })
      : await launchContractBrowser();
    const adapter = new PlaywrightCdpAdapter();
    try {
      const page = await browser.newPage();
      await page.setContent(`<title>订单</title><button id="submit">提交</button>
        <iframe name="detail" srcdoc="<title>详情</title><div>订单 A17</div><main></main>"></iframe>
        <script>
          window.writes = [];
          const button = document.querySelector('button');
          button.onpointerdown = () => writes.push('press');
          button.onclick = () => writes.push('send');
        </script>`);
      const frame = page.frame({ name: 'detail' })!;
      // Wrap the document in a plain object to obtain this session's JSHandle
      // prototype even when Playwright represents a document as an ElementHandle.
      const original = await frame.evaluateHandle(() => ({ doc: document, shared: null as HTMLElement | null }));
      const region = 'order-review-panel';
      const state = () => original.evaluate(({ doc, shared }, id) => [
        doc === document, doc.querySelector('div')!.innerText,
        doc.getElementById(id)?.innerText ?? null, doc.getElementById(id)?.getClientRects().length ?? 0,
        shared !== null && shared === doc.getElementById(id),
      ], region);
      const show = (line: string, visible?: boolean) => original.evaluate(({ doc }, { line, visible, id }) => {
        doc.querySelector('div')!.textContent = line;
        if (visible === undefined) return;
        doc.querySelector('main')!.innerHTML = visible ? '<section id="' + id + '"><button>查看明细</button></section>' : '';
      }, { line, visible, id: region });
      // Share the real renderer and its Playwright transport without opening a debugging port.
      vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
      await adapter.connect({ port: 9423 });
      const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps: [
        { id: 'read', type: 'snapshot', source: 'agent', target: { frameText: '订单 A17', timeoutMs: 2000 },
          locator: { css: '#' + region } },
        { id: 'send', type: 'click', source: 'agent', locator: { css: '#submit' } },
      ] };
      const observed: unknown[] = [];
      let mode: 'onlyB' | 'shared' | 'stable' = 'onlyB';
      // Match the fixture's locator, never the renderer function name or RPC ordinal.
      // The original document handle is an independent driver, including on a rejected read.
      async function observe(args: unknown[], deliver: () => Promise<unknown>) {
        const [expression, input] = args;
        const selector = '#' + region;
        if (!(typeof expression === 'string' && expression.includes(selector)) && !JSON.stringify(input)?.includes(selector)) {
          return deliver();
        }
        observed.push(await state());
        if (mode !== 'stable') await show('订单 B42', mode === 'onlyB' ? true : undefined);
        try {
          observed.push(await state());
          return await deliver();
        } finally {
          if (mode !== 'stable') await show('订单 A17', mode === 'onlyB' ? false : undefined);
          observed.push(await state());
        }
      }
      const evaluateFrame = frame.evaluate;
      vi.spyOn(frame, 'evaluate').mockImplementation((...args: unknown[]) =>
        observe(args, () => Reflect.apply(evaluateFrame, frame, args)));
      const prototype = Object.getPrototypeOf(original) as typeof original;
      const evaluateObject = prototype.evaluate;
      vi.spyOn(prototype, 'evaluate').mockImplementation(function (this: typeof original, ...args: unknown[]) {
        const deliver = () => Reflect.apply(evaluateObject, this, args);
        return this === original ? deliver() : observe(args, deliver);
      });
      const missing = [true, '订单 A17', null, 0, false];
      const ready = [true, '订单 A17', '查看明细', 1, true];
      async function rejectOtherOrder(shared: boolean) {
        mode = shared ? 'shared' : 'onlyB';
        observed.length = 0;
        const before = shared ? ready : missing;
        const failed = await runCli({ adapter, script });
        expect(observed, JSON.stringify(failed)).toEqual([before, [true, '订单 B42', '查看明细', 1, shared], before]);
        expect(await state()).toEqual(before);
        expect.soft(await page.evaluate('window.writes'), mode).toEqual([]);
        expect.soft(failed, mode).toMatchObject({ ok: false, failedStepId: 'read', error: expect.stringMatching(/\S/) });
      }
      await rejectOtherOrder(false);
      // Keep the very same region and controls through the next switch and the
      // successful replay. Only the business line changes during the read.
      await show('订单 A17', true);
      await original.evaluate((ref, id) => { ref.shared = ref.doc.getElementById(id); }, region);
      await rejectOtherOrder(true);

      mode = 'stable';
      observed.length = 0;
      const passed = await runCli({ adapter, script });
      expect(observed, JSON.stringify(passed)).toEqual([ready, ready, ready]);
      expect(passed).toMatchObject({ ok: true });
      expect(await page.evaluate('window.writes')).toEqual(['press', 'send']);
      await original.dispose();
    } finally {
      vi.restoreAllMocks();
      try { await adapter.disconnect(); }
      finally { await browser.close(); }
    }
  }, 30_000);

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('stdio · 文件稿中的区域快照叶子', () => {
  const directory = temporaryReports();
  const desktop = electron ? useScopedClickSession(electron) : undefined;
  const session = desktop?.session ?? useOrderSession();
  const { call, client } = session;
  const targets = new Map<Surface, string>();
  let nextFile = 0;

  function inspect(surface: Surface, source: string) {
    if (desktop) return desktop.inspect(surface, source);
    return surface === '主页面' ? session.page.evaluate(source) : session.page.frame({ name: 'orders' })!.evaluate(source);
  }

  async function mount() {
    if (desktop) {
      const ids = await desktop.mount();
      for (const surface of surfaces) targets.set(surface, ids[surface]);
    } else {
      await session.page.setContent(`<title>订单</title><main></main>
        <iframe name="orders" srcdoc="<title>详情</title><main></main>"></iframe>`);
      const listed = await call<Array<{ id: string; type: string; title: string }>>('app.list_targets');
      for (const [surface, type, title] of [['主页面', 'page', '订单'], ['同源子页', 'webview', '详情']] as const) {
        const matches = listed.filter(t => t.type === type && t.title === title);
        expect(matches).toHaveLength(1);
        targets.set(surface, matches[0].id);
      }
    }
    expect(new Set(targets.values()).size).toBe(documents.length);
  }

  let mounted: Promise<void> | undefined;
  beforeEach(async () => {
    await (mounted ??= mount());
    for (const surface of documents) {
      await inspect(surface, `(() => {
        document.querySelector('main').innerHTML =
          '<section class="orders">待核对</section><aside>待核对</aside>' +
          '<button id="send" data-testid="send-${surface}">提交</button><output id="receipt">尚未提交</output>';
        window.writes = [];
        const send = document.querySelector('#send');
        send.onpointerdown = () => window.writes.push('press');
        send.onclick = () => {
          window.writes.push('send');
          document.querySelector('#receipt').textContent = '${surface}已提交';
        };
      })()`);
    }
  }, 30_000);

  async function checkWrites(sent?: Surface) {
    for (const surface of documents) {
      const actual = await inspect(surface, `[window.writes, document.querySelector('#receipt').textContent]`);
      expect(actual, surface).toEqual(surface === sent ? [['press', 'send'], surface + '已提交'] : [[], '尚未提交']);
    }
  }

  function steps(surface: Surface) {
    const identity = { target: targets.get(surface)!, source: 'agent' } as const;
    const read: Step = { ...identity, id: 'read', type: 'snapshot', locator: { css: '.orders', text: '待核对', textExact: true } };
    const send: Step = { ...identity, id: 'send', type: 'click', locator: { css: '#send' } };
    const verify: Step = { ...identity, id: 'verify', type: 'assert',
      expect: { kind: 'textContains', locator: { css: '#receipt' }, value: surface + '已提交' } };
    return { read, send, verify };
  }

  async function save(steps: Step[]) {
    const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: '核对订单' }, steps };
    const path = join(directory, ++nextFile + '.json');
    await call('script.export', { script, path });
    const restored = await call<Script>('script.import', { path });
    expect(restored.steps).toEqual(steps);
    return path;
  }
  const run = (path: string) => call<RunResultWithTrace>('actions.execute_steps', { path, includeTrace: true });

  it.each(documents)('%s · 只在指定界面读唯一可见区域，失效时停止，同一份稿恢复后只提交一次', async surface => {
    const { read, send, verify } = steps(surface);
    const path = await save([read, send, verify]);
    // The other documents retain a valid region throughout. Neither the current
    // observation nor any matching neighbour may rescue this step.
    const other = documents.find(candidate => candidate !== surface)!;
    for (const html of [
      '', '<section class="orders" hidden>待核对</section>',
      '<section class="orders">待核对</section><section class="orders">待核对</section>',
      '<section class="orders">待核对的历史记录</section>',
    ]) {
      await inspect(surface, `(() => {
        document.querySelectorAll('.orders').forEach(el => el.remove());
        document.querySelector('main').insertAdjacentHTML('afterbegin', ${JSON.stringify(html)});
      })()`);
      await call('page.snapshot', { targetId: targets.get(other) });
      const failed = await run(path);
      expect(failed, html).toMatchObject({ ok: false, failedStepId: 'read', error: expect.stringMatching(/\S/) });
      expect(failed.trace.events).toEqual([{ stepId: 'read', status: 'fail' }]);
      await checkWrites();
    }
    await inspect(surface, `document.querySelector('.orders').outerHTML =
      '<section class="orders" hidden>待核对</section><section class="orders">待核对</section>'`);
    expect(await call('page.snapshot', { targetId: read.target, locator: read.locator })).toEqual([]);
    // Reverse the contrast: the observation target now lacks the requested region.
    await inspect(other, `document.querySelector('.orders').remove()`);
    await call('page.snapshot', { targetId: targets.get(other) });
    expect(await call('page.snapshot')).toContainEqual(expect.objectContaining({ testId: 'send-' + other }));
    const passed = await run(path);
    expect(passed.ok).toBe(true);
    expect(passed.trace.events).toEqual(['read', 'send', 'verify'].map(stepId => ({ stepId, status: 'pass' })));
    await checkWrites(surface);
  }, 45_000);

  it('成功读取空区域不能代替业务结果，断言失败后不提交', async () => {
    const { read, send, verify } = steps('同源子页');
    const result = await run(await save([read, verify, send]));
    expect(result).toMatchObject({ ok: false, failedStepId: 'verify' });
    expect(result.trace.events).toEqual([{ stepId: 'read', status: 'pass' }, { stepId: 'verify', status: 'fail' }]);
    await checkWrites();
  }, 15_000);

  it('未走分支不读缺失区域，旧快照不带定位也可执行', async () => {
    const { read, send, verify } = steps('主页面');
    const choice: Step = { id: 'choice', type: 'wait', source: 'agent', target: read.target,
      control: { kind: 'if', condition: { kind: 'exists', locator: { css: '#cancelled' } } },
      children: [{ ...read, locator: { css: '#missing' } },
        { id: 'old', type: 'snapshot', target: read.target, source: 'agent' }] };
    const result = await run(await save([choice, send, verify]));
    expect(result.ok).toBe(true);
    expect(result.trace.events).toEqual([
      { stepId: 'choice', status: 'pass', decision: false },
      ...['old', 'send', 'verify'].map(stepId => ({ stepId, status: 'pass' })),
    ]);
    await checkWrites('主页面');
  }, 15_000);

  it('允许读回未填完的定位草稿，执行前先拒绝，前置提交也不能发生', async () => {
    const { read, send } = steps('主页面');
    const path = await save([send, { ...read, id: 'invalid-region', locator: { textExact: true } }]);
    const reply = await client.callTool({ name: 'actions.execute_steps', arguments: { path, includeTrace: true } });
    expect(reply.isError).toBe(true);
    const diagnostic = JSON.stringify(reply.content);
    expect(diagnostic).toMatch(/定位|locator/i);
    expect(diagnostic).toMatch(/invalid-region|steps(?:\[1\]|\.1\b)|第\s*[二2]\s*步/i);
    await checkWrites();
  }, 15_000);
});
