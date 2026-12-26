import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { ContextFixture, contextSourceRoot } from './helpers/independent-default-operation-context';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const tool = 'page.read_text';
const receipts = { A: 'Parcel 187 accepted', B: 'Parcel 251 cancelled' };
const region = { testId: 'receipt' };
type Desk = keyof typeof receipts;
type Args = Record<string, unknown>;

const reason = {
  target: /target(?:Id)?|界面|页面|窗口|目标|标识|expired-desk/i,
  field: /target|locater|字段|参数|属性|field|property|argument|key/i,
  locator: /定位|线索|对象|元素|区域|选择器|匹配|找不到|未找到|未命中|冲突|可见|locator|selector|element|match|not found|css|xpath|testId|role|name|\btext(?:Exact)?\b|extra/i,
  ambiguous: /歧义|不唯一|多(?:个|项|处|条)|[2两二]\s*(?:个|项|处|条)|ambiguous|multiple|more than one|not unique|2 matches/i,
  guest: /guest|不可用|无法访问|内嵌|断开|中断|执行上下文|求值|读取失败|unavailable|disconnect|evaluation|read failed/i,
};

async function call<T = unknown>(client: Client, name: string, args: Args = {}) {
  const reply = await client.callTool({ name, arguments: args });
  const text = replyText(reply);
  if (reply.isError) throw new Error(name + ' failed: ' + text);
  return JSON.parse(text) as T;
}

describe('page.read_text across stdio and a shared workbench', () => {
  const fixture = new ContextFixture();
  const first = new Client({ name: 'read-text-one', version: '1' });
  const second = new Client({ name: 'read-text-two', version: '1' });
  let server: Server;
  let bridge: ReturnType<typeof attachKernelBridge>;

  beforeAll(async () => {
    await fixture.start();
    for (const [id, dom] of [['A', fixture.a], ['B', fixture.b]] as const) {
      const doc = dom.window.document as Document;
      const status = doc.querySelector<HTMLElement>('#status')!;
      status.dataset.testid = 'receipt';
      status.textContent = receipts[id];
      if (id === 'A') status.classList.add('host-only');
      // This transport fixture has two fixed, single-line rows. JSDOM lacks layout and innerText.
      doc.body.style.cssText = 'position:fixed;left:0;top:0;width:200px;height:100px';
      Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', {
        get(this: HTMLElement) {
          return this === doc.body ? Array.from(this.children, row => row.textContent).join('\n') : this.textContent;
        },
      });
    }

    server = createServer((req, res) => {
      if (req.url !== '/health') { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: bridge.getState().sessionId }));
    });
    bridge = attachKernelBridge(server, 39441, fixture.adapter);
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    for (const client of [first, second]) {
      await client.connect(new StdioClientTransport({
        command: process.execPath, cwd: contextSourceRoot, args: ['--import', 'tsx', 'src/mcp/main.ts'],
      }));
      expect(await call(client, 'workbench.start', { port })).toMatchObject({ reused: true });
      expect(await call(client, 'app.connect')).toMatchObject({ connected: true, port: 39441 });
      const targets = await call<{ id: string }[]>(client, 'app.list_targets');
      expect(targets.map(target => target.id).sort()).toEqual(['A', 'B']);
    }
  }, 45_000);

  afterEach(() => {
    expect(fixture.counts()).toEqual({ A: 0, B: 0 });
  });

  afterAll(async () => {
    try {
      await Promise.all([first.close(), second.close()]);
    } finally {
      try {
        await bridge?.close();
        if (server?.listening) await new Promise<void>((resolve, reject) =>
          server.close(error => error ? reject(error) : resolve()));
      } finally {
        try { await fixture.stop(); }
        finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
      }
    }
  }, 20_000);

  async function expectSelected(expected: Desk, select = false) {
    const nodes = await call<{ testId?: string; text?: string }[]>(first, 'page.snapshot', select ? { targetId: expected } : {});
    expect(nodes.filter(node => node.testId === 'receipt').map(node => node.text)).toEqual([receipts[expected]]);
  }

  async function expectFailure(args: Args, cause: keyof typeof reason) {
    const reply = await first.callTool({ name: tool, arguments: args });
    const message = expectReadFailure(reply, Object.values(receipts));
    expect(message).toMatch(reason[cause]);
  }

  it('publishes a required targetId and an optional locator in tools/list', async () => {
    const definitions = (await first.listTools()).tools.filter(entry => entry.name === tool);
    expect(definitions).toHaveLength(1);
    expect(definitions[0].description).toMatch(/\S/);
    expect(definitions[0].inputSchema).toMatchObject({
      type: 'object', required: ['targetId'], properties: { targetId: { type: 'string' }, locator: { type: 'object' } },
    });
  });

  it.each(['A', 'B'] as const)('reads the whole of %s only when locator is omitted', async targetId => {
    const selected = targetId === 'A' ? 'B' : 'A';
    await expectSelected(selected, true);
    await expectSelected(selected);
    expect(await call(first, tool, { targetId })).toEqual({ text: 'Manage\n' + receipts[targetId], truncated: false });
    await expectSelected(selected);
    expect(await call(first, tool, { targetId, locator: region })).toEqual({ text: receipts[targetId], truncated: false });
    await expectSelected(selected);
  });

  it('accepts consistent clues, including a non-editable button, without changing the open draft', async () => {
    const script = {
      schema: 'electron-auto-test/step/v2', app: { name: 'Parcel counter' },
      steps: [{ id: 'manage', type: 'click', target: 'A', source: 'agent', locator: { testId: 'manage' } }],
    };
    expect(await call(first, 'script.open', { script })).toMatchObject({ opened: true });
    const draft = structuredClone(bridge.getState().script);
    expect(draft).toMatchObject(script);
    await expectSelected('A', true);
    const clues = { css: '#manage', xpath: '//*[@id="manage"]', testId: 'manage',
      role: 'button', name: 'Manage', text: 'Manage', textExact: true };
    for (const locator of [clues, { role: 'button', name: 'Manage' }, { xpath: clues.xpath }, { text: 'Manage', textExact: true }]) {
      expect(await call(first, tool, { targetId: 'B', locator })).toEqual({ text: 'Manage', truncated: false });
    }
    await expectFailure({ targetId: 'B', locator: { ...clues, testId: 'receipt' } }, 'locator');
    await expectSelected('A');
    expect(bridge.getState().script).toEqual(draft);
  });

  it.each([
    {}, { target: 'B' }, { targetId: null }, { targetId: 1 }, { targetId: ['B'] }, { targetId: '' },
    { targetId: ' \t\n' }, { targetId: 'expired-desk' },
  ])('refuses %j despite a valid current page', async args => {
    await expectSelected('A', true);
    await expectFailure(args, 'target');
    await expectSelected('A');
  });

  it.each([{ targetId: 'B', target: 'A' }, { targetId: 'B', locater: region }])('rejects unknown fields %j', async args => {
    await expectSelected('A', true);
    await expectFailure(args, 'field');
    await expectSelected('A');
  });

  it.each([
    null, [], 'receipt', false, {}, { css: '  ' }, { testId: '' }, { textExact: true },
    { css: '#status', textExact: 'false' }, { text: 251 }, { role: ['button'] }, { name: null },
    { testId: 'receipt', xpath: 1 }, { testId: true }, { selector: '#status' }, { css: '#status', extra: 1 },
    { css: '[' }, { xpath: '//*[' }, { css: '.host-only' },
    { css: '#manage', testId: 'receipt' }, { xpath: '//*[@id="manage"]', css: '#status' },
    { css: '#status', role: 'button' }, { testId: 'receipt', text: 'Manage', textExact: true },
    { role: 'button', name: 'Absent' }, { css: '#status', testId: 'removed' },
  ].map(locator => ({ locator })))('refuses locator %j without broadening the read', async ({ locator }) => {
    await expectSelected('A', true);
    await expectFailure({ targetId: 'B', locator }, 'locator');
    await expectSelected('A');
  });

  it('identifies multiple visible matches instead of returning either one', async () => {
    await expectSelected('A', true);
    await expectFailure({ targetId: 'B', locator: { css: 'button, #status' } }, 'ambiguous');
    await expectSelected('A');
  });

  it('keeps each result and each error with the explicit caller during concurrent reads', async () => {
    await expectSelected('B', true);
    const [host, guest] = await Promise.all([
      call(first, tool, { targetId: 'A', locator: region }),
      call(second, tool, { targetId: 'B', locator: region }),
    ]);
    expect(host).toEqual({ text: receipts.A, truncated: false });
    expect(guest).toEqual({ text: receipts.B, truncated: false });
    await expectSelected('B');
    const [, other] = await Promise.all([
      expectFailure({ targetId: 'B', locator: { css: '.host-only' } }, 'locator'),
      call(second, tool, { targetId: 'A', locator: { css: '.host-only' } }),
    ]);
    expect(other).toEqual({ text: receipts.A, truncated: false });
    await expectSelected('B');
  });

  it('does not read the main page on guest evaluation failure, and can read a fresh result after recovery', async () => {
    await expectSelected('A', true);
    const args = { targetId: 'B', locator: region };
    expect(await call(first, tool, args)).toEqual({ text: receipts.B, truncated: false });
    const failed = vi.spyOn(fixture.b.window, 'eval').mockImplementation(() => { throw new Error('Guest unavailable'); });
    try {
      await expectFailure(args, 'guest');
      expect(failed).toHaveBeenCalled();
      await expectSelected('A');
    } finally { failed.mockRestore(); }
    const status = fixture.b.window.document.querySelector('#status');
    status.textContent = 'Replacement 399 approved';
    try {
      expect(await call(first, tool, args)).toEqual({ text: status.textContent, truncated: false });
      await expectSelected('A');
    } finally { status.textContent = receipts.B; }
  });
});
