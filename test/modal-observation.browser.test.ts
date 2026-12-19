import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import WebSocket from 'ws';
import type { Frame } from 'playwright';
import type { SerializedNode, TargetInfo } from '../src/cdp/adapter';
import { readElementSource, SNAPSHOT_COLLECT } from '../src/cdp/dom-query';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { independentDom } from './helpers/independent-dom';
import { useOrderSession } from './helpers/independent-order-session';

const controls = `<button data-testid="list">确认</button>
  <input data-testid="search" aria-label="搜索">
  <aside><button data-testid="aside">确认</button></aside>`;
const detail = `<button data-testid="detail">确认</button>
  <fieldset disabled><button data-testid="locked">提交</button></fieldset>`;

function checkIdentity(testId: string, enabled: boolean, nodes: SerializedNode[], single: SerializedNode | null) {
  const expected = {
    testId, visible: true, enabled,
    role: testId === 'search' ? 'textbox' : 'button',
    name: testId === 'search' ? '搜索' : testId === 'locked' ? '提交' : '确认',
  };
  expect.soft(nodes.filter(node => node.testId === testId), `snapshot ${testId}`)
    .toEqual([expect.objectContaining(expected)]);
  expect.soft(single, `query ${testId}`).toMatchObject(expected);
}

it('并排面板和 open 非模态对话框不会禁用同名对象', () => {
  const { window } = independentDom(`${controls}<dialog open>${detail}</dialog>`);
  try {
    const nodes = window.eval(SNAPSHOT_COLLECT);
    for (const testId of ['list', 'search', 'aside', 'detail', 'locked']) {
      checkIdentity(testId, testId !== 'locked', nodes, window.eval(readElementSource({ testId })));
    }
  } finally { window.close(); }
});

const layout = `<style>
  aside {position:absolute; left:12px; top:150px}
  input,button {display:block; width:110px; height:32px}
  dialog {position:fixed; margin:0; inset:40px auto auto 200px}
  dialog#review {left:420px}
  dialog::backdrop {background:rgba(0,0,0,.12)}
</style>`;
const receipts = `<output></output><script>
  document.onclick = event => {
    const id = event.target.dataset.testid;
    if (id) document.querySelector('output').append(id + '/' + event.isTrusted + ' ');
  };
</script>`;

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('原生对话框打开和关闭后的观察结果', () => {
  const session = useOrderSession();

  // Browser coordinates bypass Playwright's auto-wait for actionability. A blocked click
  // must stay blocked even if the dialog closes later in this same test.
  async function verify(states: Record<string, boolean>, frame: Frame = session.page.mainFrame(), targetId?: string) {
    const output = frame.locator('output');
    let expected = await output.innerText();
    const nodes = await session.call<SerializedNode[]>('page.snapshot', { targetId });
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket,
    });
    try {
      if (targetId) await rpc.call('selectTarget', [targetId]);
      for (const [testId, enabled] of Object.entries(states)) {
        const single = await rpc.call<SerializedNode | null>('query', [{ testId }]);
        checkIdentity(testId, enabled, nodes, single);
      }
    } finally { rpc.close(); }
    expect(await output.innerText()).toBe(expected);
    for (const [testId, enabled] of Object.entries(states)) {
      const box = await frame.getByTestId(testId).boundingBox();
      if (!box || box.width <= 0 || box.height <= 0) throw new Error(`No rendered box for ${testId}`);
      await session.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      if (enabled) expected = (expected + ' ' + testId + '/true').trim();
      expect(await output.innerText(), `trusted click at ${testId}`).toBe(expected);
    }
  }

  it('同一对话框 show 和 showModal 时背景按钮及输入框的可操作性不同，关闭后恢复', async () => {
    const { page } = session;
    await page.setContent(`${layout}${controls}<dialog>${detail}</dialog>${receipts}`);
    const dialog = page.locator('dialog');
    const background = { list: true, search: true, aside: true };
    await verify(background);
    await dialog.evaluate((d: HTMLDialogElement) => d.show());
    await verify({ ...background, detail: true, locked: false });
    await dialog.evaluate((d: HTMLDialogElement) => { d.close(); d.showModal(); });
    await verify({ list: false, search: false, aside: false, detail: true, locked: false });
    await dialog.evaluate((d: HTMLDialogElement) => d.close());
    await verify(background);
  }, 30_000);

  it('背景按钮元素截图加上精确文字后仍只截取原按钮，且不触发点击', async () => {
    const { page } = session;
    await page.setContent(`${layout}
      <button id="original" style="background:lime;border:0;border-radius:0">确认</button>
      <dialog><button style="background:red">确认</button></dialog>
      <output></output><script>
        document.querySelector('dialog').showModal();
        document.onpointerdown = document.onclick = event => document.querySelector('output').append(event.type);
      </script>`);
    const css = '#original';
    const clip = await page.locator(css).boundingBox();
    if (!clip) throw new Error('Missing background button');
    const expected = PNG.sync.read(await page.screenshot({ clip }));
    expect(expected.data[1]).toBeGreaterThan(expected.data[0] + 150);
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket,
    });
    try {
      for (const element of [{ css }, { css, text: '确认', textExact: true }]) {
        const { __base64 } = await rpc.call<{ __base64: string }>('screenshot', [{ element }])
          .catch(error => { throw new Error(`screenshot ${JSON.stringify(element)}: ${error}`); });
        const actual = PNG.sync.read(Buffer.from(__base64, 'base64'));
        expect([actual.width, actual.height]).toEqual([expected.width, expected.height]);
        expect(actual.data.equals(expected.data)).toBe(true);
        expect(await page.locator('dialog:modal').count()).toBe(1);
        expect(await page.locator('output').textContent()).toBe('');
      }
    } finally { rpc.close(); }
  }, 30_000);

  it.each(['detail', 'review'])('同名按钮叠加时仅最后打开的 %s 层可用，逐层关闭后恢复', async top => {
    const { page } = session;
    await page.setContent(`${layout}
      <dialog id="detail">${detail}</dialog>
      <main><button data-testid="list">确认</button></main>
      <dialog id="review"><section><button data-testid="review">确认</button></section></dialog>${receipts}`);
    const lower = top === 'detail' ? 'review' : 'detail';
    for (const id of [lower, top]) {
      await page.locator('#' + id).evaluate((d: HTMLDialogElement) => d.showModal());
    }
    await verify({ list: false, [lower]: false, [top]: true, locked: false });
    await page.locator('#' + top).evaluate((d: HTMLDialogElement) => d.close());
    await verify({ list: false, [lower]: true });
    await page.locator('#' + lower).evaluate((d: HTMLDialogElement) => d.close());
    await verify({ list: true });
  }, 30_000);

  it('宿主模态框遮挡同源子页面，子页面内对象保持可见并在关闭后恢复操作', async () => {
    const { page } = session;
    await page.setContent(`${layout}<iframe name="orders" style="width:160px;height:230px"></iframe>
      <dialog>${detail}</dialog>`);
    const frame = page.frame({ name: 'orders' })!;
    await frame.setContent(`<title>订单列表</title>${layout}${controls}${receipts}`);
    const targets = (await session.call<TargetInfo[]>('app.list_targets')).filter(t => t.type === 'webview');
    expect(targets).toHaveLength(1);
    const targetId = targets[0].id;
    await verify({ list: true, search: true }, frame, targetId);
    await page.locator('dialog').evaluate((d: HTMLDialogElement) => d.showModal());
    await verify({ list: false, search: false }, frame, targetId);
    await page.locator('dialog').evaluate((d: HTMLDialogElement) => d.close());
    await verify({ list: true, search: true }, frame, targetId);
  }, 30_000);
});
