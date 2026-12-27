import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { SCRIPT_SCHEMA, type Script, type Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const home = 'http://orders.test/home';
const detail = 'http://orders.test/detail';
const staleTarget = /CDP_TARGET_(?:UNAVAILABLE|NOT_FOUND)\b/;
type Target = { id: string; type: string; title: string; isMain?: boolean };
type Journal = { entries: string[]; changes: string[]; interactions: string[] };

// 两次详情响应完全相同。由宿主页在每个文档执行时分配序号，保留已离开的页面产生的回执。
function orderPage(host: boolean) {
  return `<!doctype html><title>${host ? '订单列表' : '订单详情'}</title>
    <select id="route" data-testid="shipping" aria-label="配送方式">
      <option value="road">陆运</option><option value="air">航空</option><option value="sea">海运</option>
    </select>
    <select id="backup" aria-label="备用方式">
      <option value="road">陆运</option><option value="air">航空</option><option value="sea">海运</option>
    </select>
    <output>未确认</output><a href="#cost">查看运费</a>
    <script>
      if (top === window) top.orders = { entries: [], changes: [], interactions: [] }
      const journal = top.orders
      const owner = top === window ? 'host' : 'detail-' + journal.entries.length
      journal.entries.push(owner)
      for (const type of ['input', 'change', 'pointerdown', 'focusin', 'click']) {
        document.addEventListener(type, event => {
          const field = event.target
          if (!(field instanceof HTMLSelectElement)) return
          const entry = [owner, field.id, type, field.value].join('/')
          if (type === 'input' || type === 'change') journal.changes.push(entry)
          else journal.interactions.push(entry)
          if (type === 'change') document.querySelector('output').value = owner + '/' + field.id + '/' + field.value
        }, true)
      }
    </script>
    ${host ? '<iframe name="order" src="/detail" width="540" height="160"></iframe>' : ''}`;
}

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('同源详情页停录后的文档身份', () => {
  const session = useOrderSession();
  const { call } = session;

  beforeEach(async () => {
    const served = await session.page.route('http://orders.test/**', route => route.fulfill({
      contentType: 'text/html; charset=utf-8', body: orderPage(new URL(route.request().url()).pathname === '/home'),
    }));
    onTestFinished(() => served.dispose());
    await session.page.goto(home);
    expect(await state()).toMatchObject({
      journal: { entries: ['host', 'detail-1'], changes: [], interactions: [] },
      host: ['road', 'road', '未确认'], child: ['road', 'road', '未确认'],
    });
  });

  function state() {
    return session.page.evaluate(() => {
      const fields = (doc: Document) => [
        doc.querySelector<HTMLSelectElement>('#route')!.value,
        doc.querySelector<HTMLSelectElement>('#backup')!.value,
        doc.querySelector('output')!.value,
      ];
      return {
        journal: (window as typeof window & { orders: Journal }).orders,
        host: fields(document), child: fields(document.querySelector('iframe')!.contentDocument!),
      };
    });
  }

  async function targets() {
    const all = await call<Target[]>('app.list_targets');
    expect(all).toHaveLength(2);
    const main = all.find(t => t.isMain && t.type === 'page' && t.title === '订单列表')!;
    const child = all.find(t => t.type === 'webview' && t.title === '订单详情')!;
    expect(main?.id).toMatch(/\S/);
    expect(child?.id).toMatch(/\S/);
    expect(child.id).not.toBe(main.id);
    return { main: main.id, child: child.id };
  }

  async function record(target: string, value: string) {
    const field = session.page.frameLocator('iframe').getByRole('combobox', { name: '配送方式', exact: true });
    expect(await field.isVisible()).toBe(true);
    expect(await field.inputValue()).not.toBe(value);
    await call('record.start');
    let stopped: { events: Pick<Step, 'type' | 'target' | 'params' | 'locator'>[] };
    try { await field.selectOption(value); }
    finally { stopped = await call('record.stop'); }
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    for (const actions of [stopped.events, steps]) {
      expect(actions).toMatchObject([{ type: 'select', target, params: { value }, locator: { name: '配送方式' } }]);
    }
    expect(steps[0].source).toBe('recorded');
    const draft: Script = { schema: SCRIPT_SCHEMA, app: { name: '订单列表' }, steps };
    const { json } = await call<{ json: string }>('script.export', { script: draft });
    const script = await call<Script>('script.import', { json });
    expect(script.steps).toEqual(steps);
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    return script;
  }

  const execute = (script: Script) => call('actions.execute_steps', { script, includeProgress: true });
  async function replay(script: Script) {
    expect(await execute(script)).toMatchObject({ ok: true, progress: { [script.steps[0].id]: 'pass' } });
  }

  async function rejectStale(script: Script, before: Awaited<ReturnType<typeof state>>) {
    const result = await execute(script);
    expect.soft(await state()).toEqual(before);
    const id = script.steps[0].id;
    expect.soft(result).toMatchObject({
      ok: false, failedStepId: id, progress: { [id]: 'fail' }, error: expect.stringMatching(staleTarget),
    });
  }

  async function expectOrders(...orders: [number, string][]) {
    const [index, value] = orders[orders.length - 1];
    expect(await state()).toMatchObject({
      journal: {
        entries: index === 1 ? ['host', 'detail-1'] : ['host', 'detail-1', 'detail-2'],
        changes: orders.flatMap(([n, v]) => ['input', 'change'].map(type => `detail-${n}/route/${type}/${v}`)),
      },
      host: ['road', 'road', '未确认'], child: [value, 'road', `detail-${index}/route/${value}`],
    });
  }

  it('同文档切换锚点并再次录制，原稿和新稿均能在原编号上各执行一次', async () => {
    const ids = await targets();
    const frame = session.page.frame({ name: 'order' })!;
    const first = await record(ids.child, 'air');
    await expectOrders([1, 'air']);
    await frame.getByRole('link', { name: '查看运费' }).click();
    expect(frame.url()).toBe(detail + '#cost');
    expect(await targets()).toEqual(ids);
    const second = await record(ids.child, 'sea');
    await expectOrders([1, 'air'], [1, 'sea']);
    expect(await targets()).toEqual(ids);
    await replay(first);
    await expectOrders([1, 'air'], [1, 'sea'], [1, 'air']);
    await replay(second);
    await expectOrders([1, 'air'], [1, 'sea'], [1, 'air'], [1, 'sea']);
  }, 45_000);

  it('父页切换锚点保留编号，重载后首次枚举即可使用新子页且旧稿不能误投', async () => {
    const { page } = session;
    const ids = await targets();
    const frame = page.frame({ name: 'order' })!;
    const script = await record(ids.child, 'air');
    await expectOrders([1, 'air']);
    await page.getByRole('link', { name: '查看运费', exact: true }).click();
    expect(page.url()).toBe(home + '#cost');
    expect(page.frame({ name: 'order' })).toBe(frame);
    expect(await targets()).toEqual(ids);
    await frame.locator('#route').evaluate(field => { (field as HTMLSelectElement).value = 'road'; });
    await replay(script);
    await expectOrders([1, 'air'], [1, 'air']);

    await page.reload();
    expect(frame.isDetached()).toBe(true);
    const before = await state();
    expect(before).toMatchObject({
      journal: { entries: ['host', 'detail-1'], changes: [], interactions: [] },
      host: ['road', 'road', '未确认'], child: ['road', 'road', '未确认'],
    });
    const current = await targets();
    expect(current.child).not.toBe(ids.child);
    await rejectStale(script, before);
    await expect(call('page.snapshot', { targetId: ids.child })).rejects.toThrow(staleTarget);
    const updated = { ...script, steps: [{ ...script.steps[0], target: current.child }] };
    expect(await call('script.open', { script: updated })).toMatchObject({ opened: true });
    expect(await state()).toEqual(before);
    await replay(updated);
    await expectOrders([1, 'air']);
  }, 45_000);

  it.each([
    { destination: detail, refresh: false },
    { destination: detail, refresh: true },
    { destination: 'http://orders.test/another', refresh: false },
    { destination: 'http://orders.test/another', refresh: true },
  ])('停录后原 iframe 导航到 $destination，先枚举目标=$refresh，旧稿拒绝且新编号可用', async ({ destination, refresh }) => {
    const { page } = session;
    const ids = await targets();
    const frame = page.frame({ name: 'order' })!;
    const original = await page.evaluateHandle(() => document.querySelector('iframe')!);
    onTestFinished(() => original.dispose());
    const script = await record(ids.child, 'air');
    await expectOrders([1, 'air']);
    await frame.locator('#route').evaluate(field => { (field as HTMLSelectElement).value = 'road'; });
    await replay(script);
    await expectOrders([1, 'air'], [1, 'air']);

    await frame.goto(destination);
    expect(page.frame({ name: 'order' })).toBe(frame);
    expect(await original.evaluate(el => el === document.querySelector('iframe'))).toBe(true);
    expect(frame.url()).toBe(destination);
    expect(await frame.title()).toBe('订单详情');
    const before = await state();
    expect(before).toMatchObject({
      journal: { entries: ['host', 'detail-1', 'detail-2'] },
      host: ['road', 'road', '未确认'], child: ['road', 'road', '未确认'],
    });

    // 直接回放分支中，在导航与执行之间只允许测试观察器取证，不能让 MCP 提前更新目标。
    const observed = refresh ? await targets() : undefined;
    await rejectStale(script, before);
    const current = await targets();
    if (observed) expect(current).toEqual(observed);
    expect(current.main).toBe(ids.main);
    expect(current.child).not.toBe(ids.child);
    await expect(call('page.snapshot', { targetId: ids.child })).rejects.toThrow(staleTarget);
    const nodes = await call<{ role: string; name: string; visible: boolean }[]>('page.snapshot', { targetId: current.child });
    expect(nodes.filter(n => n.visible && n.role === 'combobox').map(n => n.name).sort()).toEqual(['备用方式', '配送方式']);
    const updated = { ...script, steps: [{ ...script.steps[0], target: current.child }] };
    expect(await call('script.open', { script: updated })).toMatchObject({ opened: true });
    expect(await state()).toEqual(before);
    await replay(updated);
    await expectOrders([1, 'air'], [1, 'air'], [2, 'air']);
  }, 45_000);
});
