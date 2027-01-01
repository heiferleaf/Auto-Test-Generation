import { fileURLToPath } from 'node:url';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import type { Script } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { launchContractBrowser } from './helpers/independent-ui-browser';
import { browserExport, browserImport } from './helpers/independent-ui-contract';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON ?? '';
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const path = fileURLToPath(new URL('./fixtures/frame-business-target/orders.html', import.meta.url));
const target = { frameText: '订单 028', timeoutMs: 7300 };
const received = '办理完成 live';
const cases = (['动作', '后置校验'] as const).flatMap(field =>
  ['订单 029', '主窗口', '标识重复', '标识变动'].map(problem => ({ field, problem })));

describe.runIf(!!executablePath || !!process.env.INDEPENDENT_CHROME_EXE)('UC-08A 按业务行重新点选真实详情子页', () => {
  const session = useOrderSession({ executablePath, fixture });
  let routeReady: ReturnType<typeof session.page.route> | undefined;
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchContractBrowser();
  });
  afterAll(async () => {
    try {
      const served = await routeReady;
      await served?.dispose();
    } finally {
      await browser?.close();
    }
  });

  async function mountOrders(sharedLocators = false) {
    const page = session.page;
    await (routeReady ??= page.route('http://orders.test/**', route => route.fulfill({ path, contentType: 'text/html; charset=utf-8' })));
    const events: string[] = [];
    const record = (message: { text(): string }) => {
      if (message.text().startsWith('business:')) events.push(message.text().slice(9));
    };
    page.on('console', record);
    onTestFinished(() => { page.off('console', record); });
    await page.goto('http://orders.test/host?mixed');
    const frames = [page.mainFrame(), page.frame({ name: 'sibling' })!, page.frame({ name: 'live' })!];
    // 主窗口也有完全相同的标识，不能作为详情页。三个界面具有相同的操作文案。
    await Promise.all(frames.map(frame => frame.evaluate(shared => {
      const name = location.pathname.slice(1);
      document.querySelector('#line')!.textContent = name === 'sibling' ? '订单 029' : '订单 028';
      const receipt = document.querySelector('output')!;
      receipt.textContent = '待办理';
      const controls = new Map<string, Element>([['submit', document.querySelector('#submit')!], ['receipt', receipt]]);
      if (shared) {
        const cancel = document.querySelector('#cancel')!;
        controls.set('cancel', cancel);
        cancel.addEventListener('click', () => { receipt.textContent = '已取消'; });
      }
      for (const [id, node] of controls) {
        node.setAttribute('data-testid', shared ? id : name + '-' + id);
        for (const type of ['pointerdown', 'mousedown', 'click']) {
          node.addEventListener(type, () => console.log('business:' + [name, id, type].join('/')));
        }
      }
    }, sharedLocators)));
    const receipts = () => Promise.all(frames.map(frame => frame.locator('output').innerText()));
    async function untouched() {
      expect(await receipts()).toEqual(['待办理', '待办理', '待办理']);
      expect(events).toEqual([]);
    }
    await untouched();
    return { frames, events, receipts, untouched };
  }

  async function openEditor(draft: Script) {
    const ui = await browser.newPage({ viewport: { width: 1600, height: 1250 }, reducedMotion: 'reduce' });
    onTestFinished(() => ui.close());
    ui.setDefaultTimeout(6000);
    const action = (name: string) => ui.locator(`[data-action="${name}"]`).click();
    const card = ui.locator('[data-cfg-node="send"]');
    const editor = ui.locator('[data-edit-area]');
    async function expand() {
      for (const panel of await editor.locator('details').all()) {
        if (await panel.getAttribute('open') === null) await panel.locator(':scope > summary').click();
      }
    }
    async function edit() {
      await card.click();
      await action('edit');
      await editor.waitFor();
      await expand();
    }
    await ui.goto(session.workbenchUrl);
    await ui.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
    await browserImport(ui, draft);
    await edit();
    async function beginPick(actionPick: boolean) {
      const selector = actionPick ? '[data-pick-field="action-locator"]' : '[data-action="pick"]:not([data-pick-field="action-locator"])';
      await editor.locator(selector).click();
      const banner = ui.locator('[data-pick-mode]');
      await banner.filter({ hasText: /真实软件|靶机|目标软件/ }).filter({ hasNotText: /准备|安装|初始化|启动中/ }).waitFor();
      return banner;
    }
    return { ui, action, card, editor, edit, beginPick };
  }

  it.each(cases)('$field 拒绝$problem，保留编辑后可重选并只提交订单 028 一次', async ({ field, problem }) => {
    const { frames, events, receipts, untouched } = await mountOrders();
    const actionPick = field === '动作';
    const step = {
      id: 'send', type: 'click' as const, source: 'agent' as const, target,
      locator: { testId: actionPick ? 'previous-submit' : 'live-submit' },
      expect: { kind: 'textContains' as const, value: '旧回执', waitMs: 1200,
        locator: { testId: actionPick ? 'live-receipt' : 'previous-receipt' } },
    };
    const draft: Script = { schema: 'electron-auto-test/step/v2', app: { name: '订单中心' }, steps: [step] };
    const { ui, action, card, editor, edit, beginPick } = await openEditor(draft);
    const input = editor.locator('[data-edit-field="assertion.value"]');
    await input.fill(received);
    const fields = () => editor.locator('[data-edit-field]').evaluateAll(nodes => Object.fromEntries(
      nodes.map(node => [node.getAttribute('data-edit-field'), (node as HTMLInputElement).value])));
    const before = await fields();
    async function pick(retry = false) {
      const banner = await beginPick(actionPick);
      const [host, sibling, live] = frames;
      const hit = retry ? live : problem === '主窗口' ? host : problem === '订单 029' ? sibling : live;
      if (!retry && problem === '标识重复') await sibling.locator('#line').evaluate(el => el.textContent = '订单 028');
      if (!retry && problem === '标识变动') await live.locator('#line').evaluate(el => el.textContent = '订单 030');
      await hit.locator(actionPick ? '#submit' : 'output').click({ timeout: 5000 });
      await banner.waitFor({ state: 'detached' });
      await untouched();
    }
    const lines = async () => (await ui.locator('body').innerText()).split('\n');
    const oldText = new Set(await lines());
    await pick();
    expect.soft(await fields()).toEqual(before);
    const notice = (await lines()).filter(line => !oldText.has(line)).join(' ');
    expect.soft(notice).toMatch(/子页|子界面|业务|详情|订单|界面|页面|窗口/);
    expect.soft(notice).toMatch(/请|重新|重选|切换|回到|另行|单独/);
    await action('save-edit');
    await ui.keyboard.press('Escape');
    const retained = { ...step, expect: { ...step.expect, value: received } };
    expect.soft((await browserExport(ui)).steps).toEqual([retained]);
    await untouched();

    await frames[1].locator('#line').evaluate(el => el.textContent = '订单 029');
    await frames[2].locator('#line').evaluate(el => el.textContent = '订单 028');
    await edit();
    await pick(true);
    await action('save-edit');
    await ui.keyboard.press('Escape');
    const saved: Script = await browserExport(ui);
    expect(saved.steps).toEqual([{
      ...retained, locator: actionPick ? expect.objectContaining({ testId: 'live-submit' }) : step.locator,
      expect: { ...retained.expect, locator: actionPick ? step.expect.locator : expect.objectContaining({ testId: 'live-receipt' }) },
    }]);
    await untouched();
    await action('run-all');
    await ui.locator('[data-cfg-node="send"]:is([data-cfg-status="pass"], [data-cfg-status="fail"])').waitFor({ timeout: 15_000 });
    expect(await card.getAttribute('data-cfg-status')).toBe('pass');
    expect(await receipts()).toEqual(['待办理', '待办理', received]);
    expect(events).toEqual(['live/submit/pointerdown', 'live/submit/mousedown', 'live/submit/click']);
  }, 40_000);

  it('三处定位完全相同，重选 028 后只能在本单核对回执，029 的成功不能放行下一次写入', async () => {
    const { frames, events, receipts, untouched } = await mountOrders(true);
    const [, sibling, live] = frames;
    const approved = '核销成功';
    const send = {
      id: 'send', type: 'click' as const, source: 'agent' as const, target, locator: { testId: 'previous-submit' },
      expect: { kind: 'textContains' as const, value: approved, waitMs: 350, locator: { testId: 'previous-receipt' } },
    };
    const cancel = { id: 'cancel', type: 'click' as const, source: 'agent' as const, target, locator: { testId: 'cancel' } };
    const draft: Script = { schema: 'electron-auto-test/step/v2', app: { name: '订单中心' }, steps: [send, cancel] };
    const { ui, action, card, edit, beginPick } = await openEditor(draft);
    async function pick(frame: typeof live, id: 'submit' | 'receipt') {
      const banner = await beginPick(id === 'submit');
      await frame.getByTestId(id).click({ timeout: 5000 });
      await banner.waitFor({ state: 'detached' });
      await untouched();
    }
    async function save() {
      await action('save-edit');
      await ui.keyboard.press('Escape');
      const saved: Script = await browserExport(ui);
      await untouched();
      return saved.steps;
    }
    // 三处按钮和回执在点选时的可见文字、testId 和 CSS 一致，只有业务行能区分两张订单。
    await pick(sibling, 'submit');
    expect(await save()).toEqual(draft.steps);
    await edit();
    await pick(live, 'submit');
    const afterAction = await save();
    expect(afterAction).toEqual([{ ...send, locator: expect.objectContaining({ testId: 'submit' }) }, cancel]);
    await edit();
    await pick(sibling, 'receipt');
    expect(await save()).toEqual(afterAction);
    await edit();
    await pick(live, 'receipt');
    expect(await save()).toEqual([{
      ...afterAction[0], expect: { ...send.expect, locator: expect.objectContaining({ testId: 'receipt' }) },
    }, cancel]);

    await sibling.getByTestId('receipt').evaluate((el, value) => { el.textContent = value; }, approved);
    expect(await receipts()).toEqual(['待办理', approved, '待办理']);
    expect(events).toEqual([]);
    await action('run-all');
    await ui.locator('[data-cfg-node="send"]:is([data-cfg-status="pass"], [data-cfg-status="fail"])').waitFor({ timeout: 15_000 });
    expect(await card.getAttribute('data-cfg-status')).toBe('fail');
    expect(await ui.locator('[data-cfg-node="cancel"]').getAttribute('data-cfg-status')).not.toBe('pass');
    expect(await receipts()).toEqual(['待办理', approved, received]);
    expect(events).toEqual(['live/submit/pointerdown', 'live/submit/mousedown', 'live/submit/click']);
  }, 40_000);
});
