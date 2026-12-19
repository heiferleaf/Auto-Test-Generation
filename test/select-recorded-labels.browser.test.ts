import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { nativeOptionsSource, nativeSelectSource } from '../src/cdp/native-select';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { Locator, Script, Step } from '../src/types/step';
import { assertRunnableScript } from '../src/ui/bridge-server';
import { useOrderSession } from './helpers/independent-order-session';
import { replyText } from './helpers/read-text-failure';

const malformed = [{ testID: 'other' }, { name: '' }, { xpath: '' }];
const css = { css: '#route' };
const script = (...steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: '配送' }, steps });
const select = (target: string, locator: Locator): Step =>
  ({ id: 'route', type: 'select', source: 'agent', target, locator, params: { value: 'air' } });
const preceding = (target: string): Step =>
  ({ id: 'start', type: 'click', source: 'agent', target, locator: { css: '#start' } });

it.each(malformed)('有效 CSS 不能使含 %j 的 select 成为可运行步骤', extra => {
  expect(() => assertRunnableScript(script(preceding('main'), select('main', css)))).not.toThrow();
  expect(() => assertRunnableScript(script(preceding('main'), select('main', { ...css, ...extra })))).toThrow();
});

type Target = { title: string; id: string };
const listing = (selected: string) => ({
  disabled: false, nextOffset: null, options: [
    { label: '陆运', value: 'road', group: null, selected: selected === 'road', disabled: false },
    { label: '航空', value: 'air', group: null, selected: selected === 'air', disabled: false },
  ],
});

// READ_OPTIONS_LIVE=1 with INDEPENDENT_CHROME_EXE or INDEPENDENT_ORDER_ELECTRON.
describe.runIf(process.env.READ_OPTIONS_LIVE === '1')('真实下拉框的定位交接与只读边界', () => {
  const session = useOrderSession();
  const { call, client } = session;
  const events: string[] = [];
  async function serve() {
    session.page.on('console', message => {
      if (message.text().startsWith('route:')) events.push(message.text());
    });
    await session.page.route('https://*.orders.test/**', route => {
      const url = new URL(route.request().url());
      const aria = url.pathname === '/aria-labelledby';
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
        <title>${url.hostname}</title><button id="start">开始</button>
        <route-panel>${aria ? '<span id="caption">Route</span>' : '<label for="route">Route</label>'}
          <select id="route" name="shipping_method" data-testid="shipping" ${aria ? 'aria-labelledby="caption"' : ''}>
            <option value="road">陆运</option><option value="air">航空</option>
          </select>
        </route-panel>
        ${url.pathname === '/frame' ? '<iframe name="detail" src="https://child.orders.test/label"></iframe>' : ''}
        <script>
          for (const type of ['click', 'input', 'change', 'focusin']) {
            document.addEventListener(type, e => console.log(['route', document.title, e.target.id, type, e.target.value].join(':')));
          }
        </script>` });
    });
  }

  let serving: Promise<void> | undefined;
  async function open(path: string) {
    serving ??= serve();
    await serving;
    await session.page.goto('https://host.orders.test/' + path);
    const targets = await call<Target[]>('app.list_targets');
    events.length = 0;
    return targets.find(t => t.title === 'host.orders.test')!.id;
  }
  const read = (targetId: string, locator: Locator) => call('page.read_options', { targetId, locator });
  const execute = (draft: Script) => client.callTool({
    name: 'actions.execute_steps', arguments: { script: draft, includeProgress: true },
  });
  const changes = ['route:host.orders.test:route:input:air', 'route:host.orders.test:route:change:air'];

  async function record(target: string) {
    await call('record.start');
    try { await session.page.locator('#route').selectOption('air'); }
    finally { await call('record.stop'); }
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    expect(steps).toMatchObject([{ type: 'select', target, params: { value: 'air' } }]);
    expect(events.splice(0)).toEqual(changes);
    await session.page.locator('#route').evaluate(el => { (el as HTMLSelectElement).value = 'road'; });
    return steps[0];
  }

  async function pick(target: string) {
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket,
    });
    const hits: { targetId: string; locator: Locator }[] = [];
    rpc.on('pick', hit => hits.push(hit as typeof hits[number]));
    try {
      await rpc.call('startPick');
      await session.page.locator('#route').click();
      await vi.waitFor(() => expect(hits).toMatchObject([{ targetId: target }]), { timeout: 3000 });
      return select(target, hits[0].locator);
    } finally { rpc.close(); }
  }

  it.each([
    ['label', '录制'], ['aria-labelledby', '录制'], ['label', '点选'], ['aria-labelledby', '点选'],
  ])('%s 与表单名、测试标识共存时，直接读取并回放%s定位', async (path, mode) => {
    const target = await open(path);
    const nodes = await call<Array<Locator & { visible: boolean }>>('page.snapshot', { targetId: target });
    const controls = nodes.filter(node => node.role === 'combobox' && node.visible === true);
    expect(controls).toMatchObject([{ name: 'Route', testId: 'shipping' }]);
    const step = mode === '录制' ? await record(target) : await pick(target);
    expect(step.locator?.name).toBe(controls[0].name);
    expect(await session.page.getByRole('combobox', { name: 'Route' }).inputValue()).toBe('road');
    expect(events).toEqual([]);
    const before = await client.callTool({ name: 'page.read_options', arguments: { targetId: target, locator: step.locator } });
    expect.soft(before.isError, replyText(before)).not.toBe(true);
    if (!before.isError) expect(JSON.parse(replyText(before))).toEqual(listing('road'));
    expect(events).toEqual([]);
    const result = await execute(script(step));
    expect.soft(JSON.parse(replyText(result))).toMatchObject({ ok: true, progress: { [step.id]: 'pass' } });
    expect(events).toEqual(changes);
    expect(await session.page.locator('#route').inputValue()).toBe('air');
    expect(await read(target, step.locator!)).toEqual(listing('air'));
  }, 30_000);

  it.each(malformed)('执行前拒绝 %j，不派发前序点击或选择', async extra => {
    const target = await open('label');
    const locator = { ...css, ...extra };
    expect(await read(target, css)).toEqual(listing('road'));
    const response = await client.callTool({ name: 'page.read_options', arguments: { targetId: target, locator } });
    expect.soft(response.isError, replyText(response)).toBe(true);
    const result = await execute(script(preceding(target), select(target, locator)));
    expect.soft(events).toEqual([]);
    expect.soft(await session.page.locator('#route').inputValue()).toBe('road');
    expect(replyText(result)).toMatch(/locator|定位|testID|xpath|name/i);
    if (!result.isError) expect(JSON.parse(replyText(result))).toMatchObject({ ok: false });
  }, 30_000);

  it('跨域子页无法核实宿主时，渲染器拒绝读取和写入同名控件', async () => {
    await open('frame');
    // Cross-origin frames are absent from app.list_targets. Exercise the renderer directly in that frame.
    const child = session.page.frame({ name: 'detail' })!;
    expect(await child.evaluate(() => window !== window.top && window.frameElement === null)).toBe(true);
    expect(await child.locator('#route').inputValue()).toBe('road');
    expect(await session.page.evaluate(nativeOptionsSource(css))).toEqual(listing('road'));
    const read: Record<string, unknown> = await child.evaluate<Record<string, unknown>>(nativeOptionsSource(css))
      .catch(error => ({ error: error.message }));
    expect.soft(read).not.toHaveProperty('options');
    expect.soft(read.readError ?? read.error).toMatch(/\S/);
    const write = await child.evaluate(nativeSelectSource(css, 'air')).then(() => undefined, error => error.message);
    expect.soft(events).toEqual([]);
    expect.soft(await child.locator('#route').inputValue()).toBe('road');
    expect(await session.page.locator('#route').inputValue()).toBe('road');
    expect(write).toMatch(/\S/);
    for (const message of [read.readError ?? read.error, write]) {
      expect(message).not.toMatch(/SyntaxError|ReferenceError|TypeError/);
    }
  }, 30_000);

  it.each([{ role: 'combobox', name: 'Route' }, { name: 'Route' }])('用 %j 读选项不触发自定义组件的 getter 或更改选项', async locator => {
    const target = await open('label');
    await session.page.evaluate(() => {
      class Panel extends HTMLElement {}
      const select = document.querySelector('select')!;
      for (const [owner, key, value] of [
        [Panel.prototype, 'hidden', false], [Panel.prototype, 'innerText', 'Route'], [Panel.prototype, 'labels', []],
        [document.querySelector('label')!, 'innerText', 'Route'], [select, 'labels', select.labels],
      ] as const) {
        Object.defineProperty(owner, key, { get() {
          console.log('route:get:' + key);
          select.value = 'air';
          return value;
        } });
      }
      customElements.define('route-panel', Panel);
    });
    expect(await session.page.locator('#route').inputValue()).toBe('road');
    const listingBefore = await read(target, locator);
    expect.soft(events).toEqual([]);
    expect.soft(await session.page.locator('#route').inputValue()).toBe('road');
    expect(listingBefore).toEqual(listing('road'));
  });

  it('读取原生下拉框、分组和选项时不调用实例覆写的 getter', async () => {
    const target = await open('label');
    await session.page.evaluate(() => {
      const select = document.querySelector('select')!;
      const group = select.appendChild(document.createElement('optgroup'));
      group.label = '快递';
      const option = select.options[1];
      group.append(option);
      for (const [owner, keys] of [
        [select, ['options', 'selectedIndex', 'multiple']], [group, ['label']], [option, ['label', 'value', 'selected']],
      ] as const) {
        for (const key of keys) {
          const getter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(owner), key)!.get!;
          Object.defineProperty(owner, key, { get() {
            console.log('route:get:' + owner.localName + '.' + key);
            select.value = 'air';
            select.dispatchEvent(new Event('change', { bubbles: true }));
            return getter.call(owner);
          } });
        }
      }
    });
    expect(await session.page.locator('#route').inputValue()).toBe('road');
    const actual = await read(target, css);
    expect.soft(events).toEqual([]);
    expect.soft(await session.page.locator('#route').inputValue()).toBe('road');
    const expected = listing('road');
    expect(actual).toEqual({ ...expected, options: [expected.options[0], { ...expected.options[1], group: '快递' }] });
  });
});
