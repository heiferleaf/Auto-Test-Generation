import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SCRIPT_SCHEMA, type Script } from '../src/types/step';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { ContextFixture, contextSourceRoot } from './helpers/independent-default-operation-context';
import { useOrderSession } from './helpers/independent-order-session';

const assertion = { kind: 'elementVisibleInViewport', locator: { testId: 'manage' } } as const;
const script: Script = {
  schema: SCRIPT_SCHEMA, app: { name: '订单' },
  steps: [{ id: 'check', type: 'assert', source: 'agent', params: { assertion } }],
};

// 两个同名按钮都已渲染，只有一个在视口内。互换位置时保留原来的 DOM 节点。
const controls = `<button data-testid="other">管理</button>
  <output></output><style>button { position:fixed; left:20px; width:120px; height:32px }</style>`;
const cases = [
  { inside: true, first: false }, { inside: false, first: false },
  { inside: true, first: true }, { inside: false, first: true },
];

function positionButtons(document: Document, inside: boolean, first: boolean) {
  const chosen = document.querySelector<HTMLElement>('[data-testid="manage"]')!;
  const other = document.querySelector<HTMLElement>('[data-testid="other"]')!;
  if (first) other.before(chosen);
  else other.after(chosen);
  const below = document.defaultView!.innerHeight + 64 + 'px';
  chosen.style.top = inside ? '20px' : below;
  other.style.top = inside ? below : '20px';
  document.onclick = () => document.querySelector('output')!.append('click');
}

function observe(document: Document) {
  const buttons = Array.from(document.querySelectorAll('button'), button => {
    const box = button.getBoundingClientRect();
    return [button.dataset.testid, box.width > 0 && box.height > 0,
      box.top >= 0 && box.bottom <= document.defaultView!.innerHeight];
  });
  return { buttons, writes: document.querySelector('output')!.textContent };
}

type Call = (name: string, args: Record<string, unknown>) => Promise<unknown>;

async function verify(call: Call, { inside, first }: typeof cases[number], read: () => Promise<ReturnType<typeof observe>>) {
  const buttons = [['other', true, !inside], ['manage', true, inside]];
  const expected = { buttons: first ? buttons.reverse() : buttons, writes: '' };
  expect(await read()).toEqual(expected);
  const probe = await call('assert.run', assertion).catch(error => ({ error: String(error) }));
  expect.soft(probe).toMatchObject({ passed: inside });
  expect(await read()).toEqual(expected);
  const receipt = await call('actions.execute_steps', { script, includeProgress: true });
  expect.soft(receipt).toMatchObject(inside
    ? { ok: true, progress: { check: 'pass' } }
    : { ok: false, failedStepId: 'check', progress: { check: 'fail' } });
  expect(await read()).toEqual(expected);
}

describe('公开 stdio MCP 通过工作台本机 WebSocket 检查视口', () => {
  const target = new ContextFixture();
  const client = new Client({ name: 'viewport-contract', version: '1' });
  let server: Server;
  let bridge: ReturnType<typeof attachKernelBridge>;
  const call: Call = async (name, args) => {
    const reply = await client.callTool({ name, arguments: args });
    const content = reply.content as Array<{ type: string; text?: string }>;
    const text = content.find(item => item.type === 'text')?.text;
    if (reply.isError || !text) throw new Error(name + ' ' + (text ?? 'missing MCP result'));
    return JSON.parse(text);
  };

  beforeAll(async () => {
    await target.start();
    // 保留夹具中两个页面原有的点击监听，既检查当前页，也检查意外切换到另一页的写入。
    const document = target.a.window.document;
    document.querySelector('#manage').textContent = '管理';
    document.body.insertAdjacentHTML('beforeend', controls);
    server = createServer((req, res) => {
      if (req.url !== '/health') { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: bridge.getState().sessionId }));
    });
    bridge = attachKernelBridge(server, 39441, target.adapter);
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await client.connect(new StdioClientTransport({
      command: process.execPath, cwd: contextSourceRoot, args: ['--import', 'tsx', 'src/mcp/main.ts'], stderr: 'pipe',
    }));
    expect(await call('workbench.start', { port })).toMatchObject({ reused: true });
    expect(await call('app.connect', {})).toMatchObject({ connected: true, port: 39441 });
  }, 45_000);

  afterAll(async () => {
    try {
      await client.close();
    } finally {
      try {
        await bridge?.close();
        if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      } finally {
        try { await target.stop(); }
        finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
      }
    }
  }, 15_000);

  it.each(cases)('探针与整稿应检查指定按钮，视口内 $inside，排在首位 $first', async row => {
    const document = target.a.window.document;
    positionButtons(document, row.inside, row.first);
    await verify(call, row, async () => {
      expect(target.counts()).toEqual({ A: 0, B: 0 });
      return observe(document);
    });
  }, 15_000);
});

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('受控 Chrome 内的同一管理按钮', () => {
  const session = useOrderSession();
  let prepared: Promise<void> | undefined;

  it.each(cases)('探针与整稿按真实布局检查指定按钮，视口内 $inside，排在首位 $first', async row => {
    const { page, call } = session;
    // 等会话的 beforeAll 完成后再创建控件。后续检查沿用同一份文档和按钮。
    prepared ??= page.setContent('<button data-testid="manage">管理</button>' + controls);
    await prepared;
    await page.evaluate('(' + positionButtons.toString() + ')(document,' + row.inside + ',' + row.first + ')');
    await verify(call, row, () => page.evaluate('(' + observe.toString() + ')(document)'));
  }, 20_000);
});
