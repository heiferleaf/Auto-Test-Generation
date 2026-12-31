import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import * as domFixture from './helpers/independent-dom';
import { recoveryServer } from './helpers/online-recovery-server';

const existingPort = 39441;
const draft: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: '签收台' },
  steps: [{ id: 'open', type: 'click', source: 'agent', locator: { testId: 'receipt-731' } }],
  shots: { open: 'data:image/png;base64,' + readFileSync(
    new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url),
  ).toString('base64') },
};

async function open(query: string, connected = true) {
  // 保留夹具实际分配的服务地址，只替换用户输入的查询串。重复参数不能在测试中先合并。
  const create = domFixture.independentDom;
  vi.spyOn(domFixture, 'independentDom').mockImplementationOnce((html, url) =>
    create(html, new URL('/?live=1' + query, url).href));
  const ui = await recoveryServer({
    sessionId: 'receipt-station', revision: 8, mode: 'idle', connected,
    connectedPort: connected ? existingPort : undefined,
    targets: [{ id: 'orders', type: 'page', title: '签收订单' }], script: draft,
  });
  expect(new URL(ui.doc.URL).search).toBe('?live=1' + query);
  return { ...ui, status: () => ui.doc.querySelector('[data-conn-status]')?.textContent };
}

function visibleMessages(doc: Document) {
  const messages = new Map<Element, string>();
  const walker = doc.createTreeWalker(doc.body, doc.defaultView!.NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const element = walker.currentNode.parentElement;
    if (!element || element.closest('style,script,button,a,select,textarea,[role="button"],[hidden],[inert],[aria-hidden="true"]')) continue;
    const region = element.closest('[role="alert"],[role="status"],[aria-live],[data-banner],[data-run-notice],[data-connection-notice]')
      ?? element.closest('p,li') ?? element;
    let parent: Element | null = element;
    while (parent) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') break;
      parent = parent.parentElement;
    }
    if (!parent) messages.set(region, (messages.get(region) ?? '') + walker.currentNode.textContent!.trim());
  }
  return [...messages.values()];
}

const invalid = [
  'cdp', 'cdp=', 'cdp=%20', 'cdp=0', 'cdp=-1', 'cdp=65536', 'cdp=39441.5',
  'cdp=39441x', 'cdp=0x9a11', 'cdp=39441e0', 'cdp=%2B39441', 'cdp=%2039441',
  'cdp=39441&cdp=39442', 'cdp=39441&cdp=', 'cdp=&cdp=39441', 'cdp=39441&cdp=39441',
];
it.each([
  ...invalid.map(query => ({ query, connected: true })),
  ...['cdp=', 'cdp=oops', 'cdp=39441&cdp=39442'].map(query => ({ query, connected: false })),
])('显式错误地址 $query 应提示纠正，不复用也不回退（已有连接 $connected）', async ({ query, connected }) => {
  const probes = vi.fn(async () => Response.error());
  vi.stubGlobal('fetch', probes);
  const ui = await open('&' + query, connected);
  await ui.flush();
  expect(ui.clients, '错误地址不能打开真实工作台连接').toHaveLength(0);
  await vi.waitFor(() => {
    const messages = visibleMessages(ui.doc);
    const advice = /修正|更正|修改|改正|检查|确认|重新输入|请.{0,12}(?:提供|指定|填写|使用|输入)|[1１].{1,10}65535/;
    expect(messages.some(text => /端口|CDP/i.test(text) && advice.test(text)), JSON.stringify(messages)).toBe(true);
  });
  expect(ui.status()).not.toBe('已连接');
  expect(ui.doc.querySelector('[data-cfg-node="open"]')).toBeNull();
  for (const action of ['reconnect', 'run-all', 'toggle-record', 'pick']) ui.button(action)?.click();
  await ui.flush();
  expect(ui.clients).toHaveLength(0);
  expect(ui.deliveries).toEqual([]);
  expect(probes).not.toHaveBeenCalled();
});

it.each([
  { query: '', port: existingPort, connected: true },
  { query: '', port: 9222, connected: false },
  { query: '&cdp=39441', port: existingPort, connected: true },
  { query: '&cdp=1', port: 1, connected: false },
  { query: '&cdp=65535', port: 65535, connected: false },
])('工作台地址 "$query" 允许在已确认的 $port 上运行一次', async ({ query, port, connected }) => {
  const ui = await open(query, connected);
  const attempts = () => ui.deliveries.filter(frame => frame.method === 'connect');
  if (!connected && !query) {
    // 未指定端口时由服务自动接入。收到请求后才回报实际端口，用它核对运行时的目标。
    await vi.waitFor(() => expect(attempts()).toHaveLength(1));
    const options = attempts()[0].args?.[0] as { port?: number } | null | undefined;
    expect(options?.port ?? port).toBe(port);
    ui.publish({ connected: true, connectedPort: port });
    await ui.flush();
  }
  await vi.waitFor(() => {
    expect(ui.status()).toBe('已连接');
    expect(ui.doc.querySelector('[data-cfg-node="open"]')).toBeTruthy();
    expect(ui.button('run-all')?.disabled).toBe(false);
  });
  if (!connected && query) expect(attempts().map(frame => frame.args?.[0])).toEqual([expect.objectContaining({ port })]);
  const runs = () => ui.deliveries.filter(frame => frame.method === 'playback');
  expect(runs()).toHaveLength(0);
  ui.click('run-all');
  await vi.waitFor(() => {
    expect(runs()).toHaveLength(1);
    expect(ui.button('run-all')?.disabled).toBe(false);
  });
  await ui.flush();
  if (!connected) expect(attempts()).toHaveLength(1);
  expect(runs()).toMatchObject([{ expectedPort: port }]);
  expect(runs()[0].args?.[0]).toEqual(draft);
});

it('只读预览优先于无效的接入参数，仍可打开本地稿件，不能运行或接入', async () => {
  const ui = await open('&cdp=oops&preview=1');
  await vi.waitFor(() => expect(ui.button('import')?.disabled).toBe(false));
  ui.importDraft(draft);
  await vi.waitFor(() => expect(ui.doc.querySelector('[data-cfg-node="open"]')).toBeTruthy());
  ui.doc.querySelector<HTMLElement>('[data-cfg-node="open"]')!.click();
  await vi.waitFor(() => expect(ui.doc.querySelector('[data-stage] img')?.getAttribute('src')).toBe(draft.shots!.open));
  for (const action of ['edit', 'run-all', 'toggle-record', 'pick', 'reconnect']) expect(ui.button(action)).toBeNull();
  await ui.flush();
  expect(ui.clients).toHaveLength(0);
  expect(ui.deliveries).toEqual([]);
});
