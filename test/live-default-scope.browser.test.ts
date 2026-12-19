import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CDPSession, ConsoleMessage, Page } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCRIPT_SCHEMA, type Script, type Step } from '../src/types/step';
import { locator, useOrderSession } from './helpers/independent-order-session';

type Target = { id: string; type: string; title: string };
type Receipt = { ok: boolean; error?: string; failedStepId?: string; progress: Record<string, string> };
const confirm: Step = { id: 'submit', type: 'click', source: 'agent', locator };
const submitted = ['A:pointerdown:submit:true', 'A:click:submit:true'];
const ambiguousWindow = /默认|唯一|多个窗口|歧义|default|ambiguous|multiple|unique/i;

// Wait for Chrome's target inventory to settle without refreshing MCP or retrying an action.
async function verifyWindows(cdp: CDPSession, titles: string[]) {
  await vi.waitFor(async () => {
    const { targetInfos } = await cdp.send('Target.getTargets');
    expect(targetInfos.filter(t => t.type === 'page').map(t => t.title).sort()).toEqual(titles);
  }, { timeout: 3000 });
}

async function mount(page: Page, owner: 'A' | 'B') {
  const html = `<title>订单 ${owner}</title>
    <button id="prepare">准备</button><button id="submit">确认订单</button>
    <output></output><p></p>`;
  await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await page.evaluate(id => {
    for (const type of ['pointerdown', 'click']) document.addEventListener(type, event => {
      const button = event.target as HTMLElement;
      console.log([id, event.type, button.id, event.isTrusted].join(':'));
      if (event.type === 'click') document.querySelector('output')!.append(id + '/' + button.id + '\n');
    }, true);
  }, owner);
  expect(await page.getByRole('button', { name: '确认订单', exact: true }).isVisible()).toBe(true);
  expect(await page.locator('output').textContent()).toBe('');
}

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('公开 MCP 整稿运行的默认窗口', () => {
  const session = useOrderSession();
  const { call } = session;
  const events: string[] = [];
  let targetA: string;

  // Keep a separate audit trail even if an order page is later reloaded or closed.
  function record(message: ConsoleMessage) {
    if (/^[AB]:(pointerdown|click):/.test(message.text())) events.push(message.text());
  }

  beforeEach(async () => {
    const { page } = session;
    events.length = 0;
    page.context().on('console', record);
    await mount(page, 'A');
    const pages = (await call<Target[]>('app.list_targets')).filter(t => t.type === 'page');
    expect(pages.map(t => t.title)).toEqual(['订单 A']);
    targetA = pages[0].id;
    expect(targetA.trim()).not.toBe('');
  });

  afterEach(async () => {
    const context = session.page.context();
    context.off('console', record);
    for (const other of context.pages()) if (other !== session.page) await other.close();
  });

  // The observer opens an independent top-level window without refreshing MCP's target list.
  async function openB() {
    const context = session.page.context();
    const cdp = await context.newCDPSession(session.page);
    try {
      const [other, { targetId }] = await Promise.all([
        context.waitForEvent('page', { timeout: 5000 }),
        cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true }),
      ]);
      const a = await cdp.send('Browser.getWindowForTarget');
      const b = await cdp.send('Browser.getWindowForTarget', { targetId });
      expect(b.windowId).not.toBe(a.windowId);
      await mount(other, 'B');
      expect(await other.opener()).toBeNull();
      await verifyWindows(cdp, ['订单 A', '订单 B']);
      return other;
    } finally { await cdp.detach(); }
  }

  async function openDraft(...steps: Step[]) {
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: 'orders' }, steps };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    return () => call<Receipt>('actions.execute_steps', { script, includeProgress: true });
  }

  async function receipts(...pages: Page[]) {
    return Promise.all(pages.map(page => page.locator('output').textContent()));
  }

  it('只列出 A 后新增 B，未刷新列表的新稿必须在按下前拒绝省略目标的操作', async () => {
    const run = await openDraft(confirm, { ...confirm, id: 'later', target: targetA });
    const other = await openB();
    const result = await run();
    expect.soft(events).toEqual([]);
    expect.soft(await receipts(session.page, other)).toEqual(['', '']);
    expect(result).toMatchObject({
      ok: false, failedStepId: 'submit', progress: { submit: 'fail' },
      error: expect.stringMatching(ambiguousWindow),
    });
    expect(result).not.toHaveProperty('progress.later');
  }, 30_000);

  it('新增 B 后显式 A 仍只提交原订单一次', async () => {
    const run = await openDraft({ ...confirm, target: targetA });
    const other = await openB();
    expect(await run()).toMatchObject({ ok: true, progress: { submit: 'pass' } });
    expect(events).toEqual(submitted);
    expect(await receipts(session.page, other)).toEqual(['A/submit\n', '']);
  }, 30_000);

  it('独立窗口 B 首次加载尚未收到响应时也不能把订单提交给 A', async () => {
    const run = await openDraft(confirm);
    const { page } = session;
    const cdp = await page.context().newCDPSession(page);
    let pending: ServerResponse | undefined;
    const server = createServer((request, response) => {
      if (request.url === '/pending') pending ??= response;
      else response.writeHead(404).end();
    });
    let targetId: string | undefined;
    try {
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
      const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/pending';
      // A new Playwright Page may be announced only after its first navigation commits.
      targetId = (await cdp.send('Target.createTarget', { url, newWindow: true })).targetId;
      await vi.waitFor(() => expect(pending).toBeDefined(), { timeout: 5000 });
      const a = await cdp.send('Browser.getWindowForTarget');
      const b = await cdp.send('Browser.getWindowForTarget', { targetId });
      expect(b.windowId).not.toBe(a.windowId);
      const { targetInfos } = await cdp.send('Target.getTargets');
      expect(targetInfos.filter(t => t.type === 'page')).toEqual(expect.arrayContaining([
        expect.objectContaining({ title: '订单 A' }), expect.objectContaining({ targetId }),
      ]));
      expect(pending).toMatchObject({ headersSent: false, destroyed: false });
      const result = await run();
      expect(pending).toMatchObject({ headersSent: false, destroyed: false });
      expect.soft(events).toEqual([]);
      expect.soft(await receipts(page)).toEqual(['']);
      expect(result).toMatchObject({
        ok: false, failedStepId: 'submit', progress: { submit: 'fail' },
        error: expect.stringMatching(ambiguousWindow),
      });
    } finally {
      try {
        if (targetId) {
          await cdp.send('Target.closeTarget', { targetId });
          await verifyWindows(cdp, ['订单 A']);
        }
      } finally {
        try {
          await new Promise<void>(resolve => {
            server.close(() => resolve());
            server.closeAllConnections();
          });
        } finally { await cdp.detach(); }
      }
    }
  }, 30_000);

  it('显式指定已列出的 B 时只提交 B 的订单一次', async () => {
    const other = await openB();
    const targets = await call<Target[]>('app.list_targets');
    const b = targets.filter(t => t.type === 'page' && t.title === '订单 B');
    expect(b).toHaveLength(1);
    expect(b[0].id).not.toBe(targetA);
    const run = await openDraft({ ...confirm, target: b[0].id });
    expect(await run()).toMatchObject({ ok: true, progress: { submit: 'pass' } });
    expect(events).toEqual(['B:pointerdown:submit:true', 'B:click:submit:true']);
    expect(await receipts(session.page, other)).toEqual(['', 'B/submit\n']);
  }, 30_000);

  it('双窗口无默认时纯计时仍按时长完成', async () => {
    const run = await openDraft({ id: 'pause', source: 'agent', type: 'wait', params: { durationMs: 500 } });
    const other = await openB();
    const start = performance.now();
    const result = await run();
    expect(performance.now() - start).toBeGreaterThanOrEqual(490);
    expect(result).toMatchObject({ ok: true, progress: { pause: 'pass' } });
    expect(events).toEqual([]);
    expect(await receipts(session.page, other)).toEqual(['', '']);
  }, 30_000);

  it('两窗口均被列出后关闭临时 B，不再刷新也能恢复原 A 为默认', async () => {
    const other = await openB();
    const pages = (await call<Target[]>('app.list_targets')).filter(t => t.type === 'page');
    expect(pages.map(t => t.title).sort()).toEqual(['订单 A', '订单 B']);
    const run = await openDraft(confirm);
    const cdp = await session.page.context().newCDPSession(session.page);
    try {
      await other.close();
      await verifyWindows(cdp, ['订单 A']);
    } finally { await cdp.detach(); }
    const result = await run();
    expect.soft(events).toEqual(submitted);
    expect.soft(await receipts(session.page)).toEqual(['A/submit\n']);
    expect(result, result.error).toMatchObject({ ok: true, progress: { submit: 'pass' } });
  }, 30_000);

  it.each([
    { observation: '不刷新列表', refresh: false },
    { observation: '主动查询窗口列表', refresh: true },
  ])('首步已在 A 完成后新增 B 并$observation，本次继续使用 A，原稿重跑时拒绝首步', async ({ refresh }) => {
    const { page } = session;
    const prepared = ['A:pointerdown:prepare:true', 'A:click:prepare:true'];
    const run = await openDraft(
      { id: 'prepare', type: 'click', source: 'agent', locator: { role: 'button', name: '准备' } },
      { id: 'ready', type: 'waitUntil', source: 'agent', params: {
        timeoutMs: 8000, assertion: { kind: 'textContains', value: '允许提交' },
      } },
      confirm,
    );
    const [result, other] = await Promise.all([
      run(),
      (async () => {
        await page.getByText('A/prepare', { exact: true }).waitFor({ timeout: 5000 });
        const other = await openB();
        if (refresh) {
          // The running session may expose its frozen list. openB checks both live windows independently.
          const pages = (await call<Target[]>('app.list_targets')).filter(t => t.type === 'page');
          expect.soft(pages).toContainEqual(expect.objectContaining({ id: targetA, title: '订单 A' }));
        }
        expect.soft(events).toEqual(prepared);
        expect.soft(await receipts(page, other)).toEqual(['A/prepare\n', '']);
        const beforeRelease = await page.locator('p').evaluate(status => {
          const receipt = document.querySelector('output')!.textContent;
          status.textContent = '允许提交';
          return receipt;
        });
        expect(beforeRelease).toBe('A/prepare\n');
        return other;
      })(),
    ]);
    expect(result).toMatchObject({ ok: true, progress: { prepare: 'pass', ready: 'pass', submit: 'pass' } });
    const firstEvents = [...prepared, ...submitted];
    const firstReceipts = ['A/prepare\nA/submit\n', ''];
    expect(events).toEqual(firstEvents);
    expect(await receipts(page, other)).toEqual(firstReceipts);

    const replay = await run();
    expect.soft(events).toEqual(firstEvents);
    expect.soft(await receipts(page, other)).toEqual(firstReceipts);
    expect(replay).toMatchObject({
      ok: false, failedStepId: 'prepare', progress: { prepare: 'fail' },
      error: expect.stringMatching(ambiguousWindow),
    });
    expect(replay).not.toHaveProperty('progress.ready');
    expect(replay).not.toHaveProperty('progress.submit');
  }, 30_000);
});
