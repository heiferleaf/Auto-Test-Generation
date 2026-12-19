import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import type { SerializedNode } from '../src/cdp/adapter';
import type { RunResultWithProgress } from '../src/types/run';
import type { Assertion, Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { replyText } from './helpers/read-text-failure';

type Surface = 'page' | 'iframe' | 'guest';
type Target = { id: string; type: string; title: string };
type CaptionCase = {
  label: string;
  text: string;
  name?: string;
  scope?: { css: string } | { xpath: string };
  request: string;
  preview: string;
  matches: boolean;
  hidden?: boolean;
};
const electron = process.env.ATG_RENDERED_TEXT_ELECTRON;
const prefix = '订单凭证'.repeat(50);
const short = prefix.slice(0, 199);
const revoked = prefix + '已撤销';
const submitted = prefix + '已提交';
const split = short + '📦已撤销';
const timeout = /超时|timed?\s*out/i;
const structuralCases = [
  { method: 'CSS', scope: { css: 'button[data-testid="receipt"]' } },
  { method: 'XPath', scope: { xpath: '//button[@data-testid="receipt"]' } },
].flatMap(({ method, scope }) => [
  { label: method + ' 唯一候选名称仅前缀', scope, text: submitted, name: revoked, request: prefix, preview: prefix, matches: false },
  { label: method + ' 唯一候选完整名称', scope, text: submitted, name: revoked, request: revoked, preview: prefix, matches: true },
  { label: method + ' 唯一候选正文仅前缀', scope, text: revoked, request: prefix, preview: prefix, matches: false },
  { label: method + ' 唯一候选完整正文', scope, text: revoked, request: revoked, preview: prefix, matches: true },
]);

function checkSurface(session: ReturnType<typeof useOrderSession>, surface: Surface) {
  const other = surface === 'page' ? 'iframe' : 'page';
  const title = { page: 'Orders', iframe: 'Details', guest: 'Scoped guest ledger' }[surface];
  let target: string;

  function inspect(where: Surface, code: string) {
    const { page } = session;
    if (where === 'page') return page.evaluate(code);
    if (where === 'iframe') return page.frame({ name: 'detail' })!.evaluate(code);
    return page.evaluate(source => {
      const guest = document.querySelector<HTMLElement & { executeJavaScript(s: string): Promise<unknown> }>('webview')!;
      return guest.executeJavaScript(source);
    }, code);
  }

  async function mount(where: Surface, text: string, hidden: boolean, name?: string) {
    const result = await inspect(where, `(() => {
      const main = document.querySelector('main');
      main.innerHTML = '<button id="release">放行</button><button id="hold">拦截</button>' +
        '<button id="finish">登记</button><br><button data-testid="receipt" style="width:96%;height:auto"></button>';
      const receipt = main.lastElementChild;
      receipt.textContent = ${JSON.stringify(text)};
      const name = ${JSON.stringify(name ?? null)};
      if (name !== null) receipt.setAttribute('aria-label', name);
      receipt.style.opacity = ${hidden ? 0 : 1};
      window.journal = [];
      main.onpointerdown = main.onclick = e => window.journal.push([e.type, e.target.id, e.isTrusted]);
      return [receipt.innerText, receipt.getAttribute('aria-label'),
        receipt.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })];
    })()`);
    expect(result).toEqual([text, name ?? null, !hidden]);
  }

  async function addUnrelatedOrder(request: string, byName: boolean) {
    // Only the scoped button has data-testid. An unrestricted search would find this exact match first.
    const result = await inspect(surface, `(() => {
      const button = document.createElement('button');
      button.id = 'unrelated';
      button.style.cssText = 'display:block;width:96%;height:auto;font:10px/11px sans-serif';
      button.textContent = ${JSON.stringify(byName ? '另一笔订单' : request)};
      if (${byName}) button.setAttribute('aria-label', ${JSON.stringify(request)});
      document.querySelector('button[data-testid="receipt"]').before(button);
      return [button.innerText, button.getAttribute('aria-label'), button.hasAttribute('data-testid'),
        button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })];
    })()`);
    expect(result).toEqual([byName ? '另一笔订单' : request, byName ? request : null, false, true]);
  }

  function click(id: string): Step {
    return { id, target, type: 'click', source: 'agent', locator: { css: '#' + id } };
  }

  async function run(gate: Step, expected: string[]) {
    const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'Orders' }, steps: [gate, click('finish')] };
    const result = await session.call<RunResultWithProgress>('actions.execute_steps', { script, includeProgress: true });
    expect.soft(await inspect(surface, 'window.journal.splice(0)'), JSON.stringify(result)).toEqual(
      expected.flatMap(id => [['pointerdown', id, true], ['click', id, true]]));
    expect(await inspect(other, 'window.journal')).toEqual([]);
    return result;
  }

  describe(surface, () => {
    beforeEach(async () => {
      const targets = await session.call<Target[]>('app.list_targets');
      const matches = targets.filter(t => t.title === title && t.type === (surface === 'page' ? 'page' : 'webview'));
      expect(matches).toHaveLength(1);
      target = matches[0].id;
    });

    it.each<CaptionCase>([
      { label: '预览正好 200，真实标题还有撤销后缀', text: revoked, request: prefix, preview: prefix, matches: false },
      { label: '预览在跨界代理对前止于 199', text: split, request: short, preview: short, matches: false },
      { label: '同前缀不同完整后缀', text: revoked, request: submitted, preview: prefix, matches: false },
      { label: '全文正好 200', text: prefix, request: prefix, preview: prefix, matches: true },
      { label: '完整长标题包含代理对', text: split, request: split, preview: short, matches: true },
      { label: '完整长标题隐藏', text: revoked, request: revoked, preview: prefix, matches: false, hidden: true },
      { label: '名称只匹配 200 字前缀', text: submitted, name: revoked, request: prefix, preview: prefix, matches: false },
      { label: '正文命中而名称后缀不同', text: submitted, name: revoked, request: submitted, preview: prefix, matches: false },
      { label: '完整名称命中而正文后缀不同', text: submitted, name: revoked, request: revoked, preview: prefix, matches: true },
      ...structuralCases,
    ])('$label', async ({ text, name, request, preview, matches, hidden = false, scope }) => {
      await mount(surface, text, hidden, name);
      if (scope && !matches) await addUnrelatedOrder(request, !!name);
      const opposite = matches ? '其它订单' : request;
      await mount(other, opposite, false, name ? opposite : undefined);
      const locator = { ...(scope ?? { role: 'button' }), ...(name ? { name: request } : { text: request }), textExact: true };
      const condition: Assertion = { kind: 'visible', locator };
      const nodes = await session.call<SerializedNode[]>('page.snapshot', { targetId: target });
      expect(nodes.filter(n => n.testId === 'receipt')).toEqual([expect.objectContaining({ text: preview, visible: !hidden })]);

      for (const kind of ['exists', 'visible']) {
        const reply = await session.client.callTool({
          name: 'page.waitUntil', arguments: { targetId: target, kind, locator, timeoutMs: 0 },
        });
        const message = replyText(reply);
        if (kind === 'exists' ? (name ?? text) === request : matches) {
          expect.soft(reply.isError, message).not.toBe(true);
          if (!reply.isError) expect.soft(JSON.parse(message)).toMatchObject({ ok: true });
        } else {
          expect.soft(reply.isError, message).toBe(true);
          expect.soft(message).toMatch(timeout);
        }
      }
      expect(await inspect(surface, 'window.journal')).toEqual([]);
      expect(await inspect(other, 'window.journal')).toEqual([]);

      const wait = await run({ id: 'wait', type: 'waitUntil', target, source: 'agent',
        params: { assertion: condition, timeoutMs: 250 } }, matches ? ['finish'] : []);
      if (matches) {
        expect.soft(wait.ok, wait.error).toBe(true);
        expect.soft(wait.progress).toEqual({ wait: 'pass', finish: 'pass' });
      } else {
        expect.soft(wait).toMatchObject({ ok: false, failedStepId: 'wait', error: expect.stringMatching(timeout) });
        expect.soft(wait.progress).toEqual({ wait: 'fail' });
      }
      const chosen = matches ? 'release' : 'hold';
      const branch = await run({ id: 'route', type: 'repeat', target, source: 'agent',
        control: { kind: 'if', condition }, children: [click('release'), click('hold')] }, [chosen, 'finish']);
      expect(branch.ok, branch.error).toBe(true);
      expect(branch.progress).toEqual({ route: 'pass', [chosen]: 'pass', finish: 'pass' });
    }, 30_000);
  });
}

// CONDITION_IDENTITY_LIVE=1 with INDEPENDENT_CHROME_EXE runs the stdio MCP and workbench on owned ports.
describe.runIf(process.env.CONDITION_IDENTITY_LIVE === '1')('Chrome 完整标题条件', () => {
  const session = useOrderSession();
  async function serve() {
    const { page } = session;
    await page.route('https://orders.test/**', route => {
      const home = route.request().url().endsWith('/home');
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
        <title>${home ? 'Orders' : 'Details'}</title><main></main>
        ${home ? '<iframe name="detail" src="/detail" width="605" height="175"></iframe>' : ''}` });
    });
  }
  let serving: Promise<void> | undefined;
  beforeEach(async () => {
    serving ??= serve();
    await serving;
    await session.page.goto('https://orders.test/home');
  });
  checkSurface(session, 'page');
  checkSurface(session, 'iframe');
});

describe.runIf(!!electron)('Electron 独立内嵌页完整标题条件', () => {
  const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: electron!, fixture });
  beforeEach(async () => {
    await session.page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
  }, 30_000);
  checkSurface(session, 'guest');
});
