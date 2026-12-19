import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { useOrderSession } from './helpers/independent-order-session';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const locator = { css: '#receipt' };
const hostReceipt = 'Parcel 31 cancelled';
const guestReceipt = 'Parcel 75 accepted';

describe.runIf(!!executablePath)('page.read_text in a native Electron webview', () => {
  const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call, client } = session;
  let rpc: RpcClient;
  let hostId: string;
  let guestId: string;

  // Arrange and inspect the owned fixture independently of the MCP response.
  function guest(code: string) {
    return session.page.evaluate(code => {
      const view = document.querySelector<HTMLElement & { executeJavaScript(code: string): Promise<unknown> }>('webview')!;
      return view.executeJavaScript(code);
    }, code);
  }

  beforeEach(async () => {
    const { page } = session;
    await page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    await page.locator('main').evaluate((main, receipt) => {
      main.innerHTML = '<button>Host ledger</button><section id="receipt">' + receipt + '</section>';
    }, hostReceipt);
    await guest(`
      document.querySelector('main').innerHTML = '<button>Guest ledger</button>' +
        '<section id="receipt"><span>${guestReceipt}</span><span hidden>Earlier rejection</span>' +
        '<input value="Filter"><textarea>Draft reply</textarea><div contenteditable><b>Pending change</b></div>' +
        '<select><option>Other carrier</option></select></section>';
      document.querySelector('textarea').focus();
      document.querySelector('textarea').setSelectionRange(1, 4);
      if (!window.events) {
        window.events = [];
        for (const type of ['pointerdown','click','input','change','focusin','focusout']) {
          document.addEventListener(type, () => window.events.push(type), true);
        }
      }
      window.events.length = 0;
    `);
    rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    const targets = await call<{ type: string; title: string; id: string }[]>('app.list_targets');
    function targetId(type: string, title: string) {
      const matches = targets.filter(t => t.type === type && t.title === title);
      expect(matches).toHaveLength(1);
      return matches[0].id;
    }
    hostId = targetId('page', 'Scoped ledger');
    guestId = targetId('webview', 'Scoped guest ledger');
    expect(guestId).not.toBe(hostId);
  }, 45_000);

  afterEach(() => rpc?.close());

  async function read(targetId: string, region?: typeof locator) {
    const reply = await client.callTool({ name: 'page.read_text', arguments: { targetId, locator: region } });
    const text = replyText(reply);
    expect(reply.isError, text).not.toBe(true);
    return JSON.parse(text);
  }

  async function expectSelected(button: string) {
    const nodes = await call<{ role: string; name: string; visible: boolean }[]>('page.snapshot');
    expect(nodes.filter(n => n.visible && n.role === 'button').map(n => n.name)).toEqual([button]);
  }

  const draft = () => guest(`[document.activeElement.tagName, document.activeElement.value,
    document.activeElement.selectionStart, document.activeElement.selectionEnd,
    document.querySelector('[contenteditable]').textContent, ...window.events]`);

  it('reads only the rendered guest receipt without changing selection, focus or draft', async () => {
    await rpc.call('selectTarget', [hostId]);
    await expectSelected('Host ledger');
    const before = await draft();
    expect(before).toEqual(['TEXTAREA', 'Draft reply', 1, 4, 'Pending change']);
    expect(await read(guestId, locator)).toEqual({ text: guestReceipt, truncated: false });
    await expectSelected('Host ledger');
    expect(await read(guestId)).toEqual({
      text: 'Guest ledger\n' + guestReceipt, truncated: false,
    });
    await expectSelected('Host ledger');
    for (const css of ['input', 'textarea', 'select', '[contenteditable]', '[contenteditable] b']) {
      expect(await read(guestId, { css }), css)
        .toEqual({ text: '', truncated: false });
      await expectSelected('Host ledger');
    }
    expect(await draft()).toEqual(before);
  });

  it('keeps the guest selected after a host read and refuses unknown targets or missing regions', async () => {
    await rpc.call('selectTarget', [guestId]);
    await expectSelected('Guest ledger');
    const before = await draft();
    expect(await read(hostId, locator)).toEqual({ text: hostReceipt, truncated: false });
    await expectSelected('Guest ledger');
    for (const args of [{ targetId: 'unknown-target', locator }, { targetId: guestId, locator: { css: '#absent' } }]) {
      const reply = await client.callTool({ name: 'page.read_text', arguments: args });
      expectReadFailure(reply, [hostReceipt, guestReceipt]);
      await expectSelected('Guest ledger');
      expect(await draft()).toEqual(before);
    }
  });
});
