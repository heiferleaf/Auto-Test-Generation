import { once } from 'node:events';
import { beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { Locator, SerializedNode } from '../src/cdp/contracts';
import { useOrderSession } from './helpers/independent-order-session';
import { expectReadFailure } from './helpers/read-text-failure';
import { surfaces, useScopedClickSession, type Surface } from './helpers/scoped-click-session';

// GENERIC_OBSERVATION_LIVE=1. Set INDEPENDENT_CHROME_EXE for headless Chrome,
// or INDEPENDENT_ORDER_ELECTRON for the offscreen window and its native webview.
const electron = process.env.INDEPENDENT_ORDER_ELECTRON;
const documents: Surface[] = electron ? [...surfaces] : surfaces.slice(0, 2);
const privateText = /旁栏专用|外部引用|外部标签|临时弹层|过期订单/;

function ledger(surface: Surface) {
  const markup = `
      <section class="lane" hidden><button>过期订单</button></section>
      <section class="lane" id="payments">
        <button id="submit" data-testid="submit-${surface}" aria-controls="popup">确认</button>
        <button data-testid="locked" disabled>撤回</button>
        <span id="component"></span>
      </section>
      <aside id="other">
        <button data-testid="neighbour">确认</button><button>旁栏专用</button>
        <label for="units">外部标签</label><span id="foreign">外部引用</span>
      </aside>
      <section id="fields">
        <label for="units" data-testid="local-label">件数</label><input id="units" data-testid="units-${surface}" value="6">
        <span id="local">备注</span><input data-testid="remark-${surface}" aria-labelledby="foreign local">
        <button>本栏核对</button>
      </section>
      <div style="position:fixed;right:0;top:0" id="popup"><button>临时弹层</button></div>
      <section id="empty">暂无记录</section>`;
  return `(() => {
    document.querySelector('main').innerHTML = ${JSON.stringify(markup)};
    document.querySelector('#component').attachShadow({mode:'open'}).innerHTML =
      '<button data-testid="detail-${surface}">查看详情</button>';
    const events = [];
    customElements.define('x-order', class extends HTMLElement {
      checkVisibility() {
        events.push(['business visibility check', this.dataset.testid]);
        return true;
      }
      get innerText() {
        events.push(['business getter', this.dataset.testid]);
        return document.querySelector('#other button:last-of-type').textContent;
      }
    });
    for (const type of ['click', 'pointerdown', 'keydown', 'beforeinput', 'input', 'change', 'focusin', 'focusout', 'submit']) {
      document.addEventListener(type, e => events.push([type, e.target.id]), true);
    }
    const observer = new MutationObserver(records => events.push(['mutation', records.length]));
    const watch = { childList: true, attributes: true, characterData: true, subtree: true };
    observer.observe(document.querySelector('main'), watch);
    observer.observe(document.querySelector('#component').shadowRoot, watch);
    window.ledgerState = () => ({
      events, focus: [document.activeElement.tagName, document.activeElement.id, document.activeElement.dataset.testid],
      scroll: [scrollX, scrollY],
      values: [...document.querySelectorAll('input')].map(el => el.value),
      html: document.querySelector('main').innerHTML,
      shadow: document.querySelector('#component').shadowRoot.innerHTML
    });
  })()`;
}

function expectRegionRefusal(reply: Parameters<typeof expectReadFailure>[0]) {
  const reason = expectReadFailure(reply);
  expect(reason).toMatch(/未找到|找不到|不存在|未命中|无匹配|未匹配|不匹配|不可见|隐藏|不唯一|歧义|冲突|无效|失效|多个|唯一可见|没有匹配|not[ _-]?(?:found|visible|unique)|hidden|ambiguous|invalid|mismatch|conflict/i);
  const envelope = JSON.stringify(reply);
  expect(envelope).not.toMatch(/(?:Type|Range|Syntax|Reference|Internal)Error|internal[ _-]error|内部错误|内部异常|\bat \S+ \(.*:\d+:\d+\)/i);
  expect(envelope).not.toMatch(privateText);
  expect(envelope).not.toMatch(/件数|备注|撤回|查看详情|本栏核对|(?:units|remark|submit|detail)-(?:主页面|同源子页|独立内嵌页)/);
  expect(envelope).not.toMatch(/"(?:enabled|visible|rect|tag)"\s*:/);
  expect(reason).not.toMatch(/"(?:enabled|visible|rect|tag)"\s*:/);
  expect(reply.content).toHaveLength(1);
}

// A fresh workbench subscriber sees the committed script independently of the MCP client.
async function sharedDraft(workbenchUrl: string) {
  const socket = new WebSocket('ws://' + new URL(workbenchUrl).host + '/kernel-ws');
  try {
    const [raw] = await once(socket, 'message', { signal: AbortSignal.timeout(5_000) });
    const message = JSON.parse(raw.toString());
    expect(message.event).toBe('session-state');
    return message.data.script;
  } finally {
    socket.terminate();
  }
}

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('stdio page.snapshot · 限定区域', () => {
  const desktop = electron ? useScopedClickSession(electron) : undefined;
  const session = desktop?.session ?? useOrderSession();
  const { call, client } = session;
  const ids = new Map<Surface, string>();
  const read = (surface?: Surface, locator?: Locator) => call<SerializedNode[]>('page.snapshot', {
    ...(surface && { targetId: ids.get(surface) }), ...(locator && { locator }),
  });
  const inspect = (surface: Surface, source: string) => {
    if (desktop) return desktop.inspect(surface, source);
    return surface === '主页面' ? session.page.evaluate(source) : session.page.frame({ name: 'orders' })!.evaluate(source);
  };
  const application = () => Promise.all(documents.map(surface => inspect(surface, 'window.ledgerState()')));
  async function observeOnly<T>(action: () => Promise<T>) {
    const cursor = await read();
    const before = await application();
    const draft = await sharedDraft(session.workbenchUrl);
    expect(draft.steps).toMatchObject([{ id: 'do-not-run' }]);
    const result = await action();
    expect(await application()).toEqual(before);
    expect(await sharedDraft(session.workbenchUrl)).toEqual(draft);
    expect(await read()).toEqual(cursor);
    return result;
  }

  async function mount() {
    if (desktop) {
      const mounted = await desktop.mount();
      for (const surface of surfaces) ids.set(surface, mounted[surface]);
    } else {
      await session.page.setContent(`<title>订单</title><main></main>
        <iframe name="orders" srcdoc="<title>详情</title><main></main>"></iframe>`);
      const targets = await call<Array<{ id: string; type: string; title: string }>>('app.list_targets');
      for (const [surface, type, title] of [['主页面', 'page', '订单'], ['同源子页', 'webview', '详情']] as const) {
        const matches = targets.filter(t => t.type === type && t.title === title);
        expect(matches).toHaveLength(1);
        ids.set(surface, matches[0].id);
      }
    }
    expect(new Set(ids.values()).size).toBe(documents.length);
    for (const surface of documents) await inspect(surface, ledger(surface));
    await call('script.open', { script: {
      schema: 'electron-auto-test/step/v2', app: { name: '订单' },
      steps: [{ id: 'do-not-run', type: 'click', source: 'agent', locator: { css: '#submit' } }],
    } });
  }

  // useOrderSession starts the browser in beforeAll. Do not race it with a sibling hook.
  let mounted: Promise<void> | undefined;
  beforeEach(async () => { await (mounted ??= mount()); }, 30_000);

  it('真实工具清单说明限定区域和目标条件', async () => {
    const snapshot = (await client.listTools()).tools.find(tool => tool.name === 'page.snapshot')!;
    expect(snapshot.inputSchema.properties).toHaveProperty('locator');
    expect(snapshot.description).toMatch(/locator/);
    expect(snapshot.description).toMatch(/targetId/);
  });

  it.each(documents)('%s · 排除隐藏副本、同名旁栏和外接弹层，保持顺序、定位、状态及原观察位置', async surface => {
    const full = await read(surface);
    const submit = 'submit-' + surface;
    const detail = 'detail-' + surface;
    const included = full.filter(n => [submit, 'locked', detail].includes(n.testId ?? ''));
    expect(included.map(n => n.testId).sort()).toEqual([submit, 'locked', detail].sort());
    expect(included).toContainEqual(expect.objectContaining({ testId: submit, name: '确认', visible: true, enabled: true }));
    expect(included).toContainEqual(expect.objectContaining({ testId: 'locked', visible: true, enabled: false }));
    expect(full).toContainEqual(expect.objectContaining({ testId: 'neighbour', name: '确认' }));
    expect(JSON.stringify(full)).toContain('临时弹层');
    const previous = documents.find(other => other !== surface)!;
    const cursor = await read(previous);
    expect(cursor.some(n => n.testId === 'submit-' + previous)).toBe(true);
    expect(await read()).toEqual(cursor);
    const region = await observeOnly(() => read(surface, { css: '.lane' }));
    expect(region).toEqual(included);
    expect(JSON.stringify(region)).not.toMatch(privateText);
    expect(await observeOnly(() => read(surface, { css: '#submit', role: 'button', name: '确认', textExact: true })))
      .toEqual(included.filter(n => n.testId === submit));
    // Both buttons have the same name. Only the second one has this test identifier.
    expect(await observeOnly(() => read(surface, { css: 'button', name: '确认', textExact: true, testId: 'neighbour' })))
      .toEqual(full.filter(n => n.testId === 'neighbour'));
    expect(await observeOnly(() => read(surface, { testId: detail }))).toEqual(included.filter(n => n.testId === detail));
    expect(await observeOnly(() => read(surface, { css: '#empty' }))).toEqual([]);
    expect(await call('page.snapshot', { targetId: null })).toEqual(cursor);
    expect(await read(surface)).toEqual(full);
  }, 30_000);

  it.each(documents)('%s · 只保留范围内的关联标签和 aria-labelledby 文字', async surface => {
    const full = await read(surface);
    const units = 'units-' + surface;
    const remark = 'remark-' + surface;
    expect(full.find(n => n.testId === units)?.name).toContain('外部标签');
    expect(full.find(n => n.testId === remark)?.name).toContain('外部引用');
    const expected = full.filter(n => n.testId === units || n.testId === remark || n.testId === 'local-label' || n.text === '本栏核对')
      .map(n => n.testId === units ? { ...n, name: '件数' } : n.testId === remark ? { ...n, name: '备注' } : n);
    expect(expected.some(n => n.text === '本栏核对' && !n.testId)).toBe(true);
    await read(documents.find(other => other !== surface)!);
    const response = await observeOnly(() => client.callTool({ name: 'page.snapshot', arguments: {
      targetId: ids.get(surface), locator: { xpath: '//*[@id="fields"]' },
    } }));
    expect(response.isError).not.toBe(true);
    expect(JSON.stringify(response)).not.toMatch(privateText);
    expect(response.content).toHaveLength(1);
    const [block] = response.content as Array<{ text: string }>;
    expect(JSON.parse(block.text)).toEqual(expected);
    if (response.structuredContent !== undefined) expect(response.structuredContent).toEqual(expected);
    expect(await read(surface)).toEqual(full);
  }, 15_000);

  it.each(documents)('%s · 不存在、不可见、歧义、条件冲突、失效目标均明确拒绝，不改观察位置或稿件', async surface => {
    await read(documents.find(other => other !== surface)!);
    const targetId = ids.get(surface);
    for (const args of [
      { targetId, locator: { css: '#missing' } },
      { targetId, locator: { css: '.lane[hidden]' } },
      { targetId, locator: { role: 'button', name: '确认', textExact: true } },
      { targetId, locator: { css: '#submit', testId: 'neighbour' } },
      { targetId, locator: { css: '#payments', xpath: '//*[@id="other"]' } },
      { targetId: 'deleted-target', locator: { css: '#payments' } },
    ]) {
      const reply = await observeOnly(() => client.callTool({ name: 'page.snapshot', arguments: args }));
      expectRegionRefusal(reply);
    }
  }, 30_000);

  it.each(documents)('%s · 组件使用原生渲染文字和可见性，不能调用应用的 innerText 或 checkVisibility', async surface => {
    await read(documents.find(other => other !== surface)!);
    await inspect(surface, `document.querySelector('main').insertAdjacentHTML('beforeend',
      '<section id="custom"><x-order role="button" data-testid="ticket-${surface}">当前订单<strong>编号</strong></x-order></section>')`);
    try {
      const response = await observeOnly(() => client.callTool({ name: 'page.snapshot', arguments: {
        targetId: ids.get(surface), locator: { css: '#custom' },
      } }));
      expect(response.isError).not.toBe(true);
      expect(JSON.stringify(response)).not.toMatch(privateText);
      expect(response.content).toHaveLength(1);
      const [block] = response.content as Array<{ text: string }>;
      expect(JSON.parse(block.text)).toEqual([expect.objectContaining({
        testId: 'ticket-' + surface, text: '当前订单编号', role: 'button', visible: true,
      })]);
    } finally {
      await inspect(surface, `document.querySelector('#custom').remove()`);
    }
  }, 15_000);

  it.each(documents)('%s · 表单的 querySelectorAll、contains 和外部 shadowRoot 同名字段不改变读取范围', async surface => {
    await read(documents.find(other => other !== surface)!);
    await inspect(surface, `document.querySelector('main').insertAdjacentHTML('beforeend',
      '<form id="f"><input name="querySelectorAll" data-testid="search-${surface}" aria-label="检索">' +
      '<span id="limit">范围</span><input name="contains" data-testid="limit-${surface}" aria-labelledby="limit foreign"></form>' +
      '<fieldset id="external-group" form="f" name="shadowRoot"><button>旁栏专用</button></fieldset>')`);
    try {
      expect(await inspect(surface, `['querySelectorAll', 'contains'].every(key =>
        document.getElementById('f')[key] instanceof HTMLInputElement)`)).toBe(true);
      expect(await inspect(surface, `(() => {
        const form = document.getElementById('f');
        const outside = document.getElementById('external-group');
        return outside.form === form && form.shadowRoot === outside && !Node.prototype.contains.call(form, outside);
      })()`)).toBe(true);
      const response = await observeOnly(() => client.callTool({ name: 'page.snapshot', arguments: {
        targetId: ids.get(surface), locator: { css: '#f' },
      } }));
      expect(response.isError).not.toBe(true);
      expect(JSON.stringify(response)).not.toMatch(privateText);
      expect(response.content).toHaveLength(1);
      const [block] = response.content as Array<{ text: string }>;
      const nodes: SerializedNode[] = JSON.parse(block.text);
      expect(nodes.map(n => [n.testId, n.name])).toEqual([
        ['search-' + surface, '检索'], ['limit-' + surface, '范围'],
      ]);
    } finally {
      await inspect(surface, `document.querySelectorAll('#f, #external-group').forEach(el => el.remove())`);
    }
  }, 15_000);

  it.each([
    ...documents.slice(1).map(surface => ({ surface, property: 'opacity', value: '0' })),
    { surface: '同源子页' as const, property: 'transform', value: 'scale(0)' },
  ])('$surface · 宿主 $property 设为 $value 时拒绝，恢复可见后可读取同一区域', async ({ surface, property, value }) => {
    const cursor = await read('主页面');
    const host = session.page.locator(surface === '同源子页' ? 'iframe[name="orders"]' : 'webview');
    await host.evaluate((el, style) => el.style.setProperty(style.property, style.value), { property, value });
    try {
      if (property === 'transform') expect(await host.evaluate(el => el.getBoundingClientRect().width)).toBe(0);
      const reply = await observeOnly(() => client.callTool({ name: 'page.snapshot', arguments: {
        targetId: ids.get(surface), locator: { css: '#payments' },
      } }));
      expectRegionRefusal(reply);
    } finally {
      await host.evaluate((el, key) => el.style.removeProperty(key), property);
    }
    expect(await observeOnly(() => read(surface, { css: '#payments' }))).toContainEqual(expect.objectContaining({ testId: 'submit-' + surface }));
    expect(await read()).toEqual(cursor);
  }, 15_000);
});
