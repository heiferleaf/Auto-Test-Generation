// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { createMcpServer } from '../src/mcp/server';

const product = 'Electron Flow Studio';

it('网页首屏在脚本执行前就有正确标题', () => {
  const html = readFileSync('src/ui/index.html', 'utf8');
  expect(new DOMParser().parseFromString(html, 'text/html').title).toBe(product);
});

it('只读工作台载入已有格式的稿件，保持产品名且不连接被测软件', async () => {
  const id = '76bcad63-4511-47f9-b4a4-dc800948452d';
  const listeners = vi.spyOn(window, 'addEventListener');
  const oldTitle = document.title;
  const oldUrl = location.href;
  try {
    document.body.innerHTML = '<div id="app"></div>';
    document.title = '被测软件窗口';
    history.replaceState({}, '', '/?preview=1#' + id);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const socket = vi.fn();
    vi.stubGlobal('WebSocket', socket);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      schema: 'electron-auto-test/step/v2', app: { name: '被测软件窗口' },
      steps: [{ id: 'review', type: 'click', source: 'agent', locator: { name: '查看回执' } }],
    })));
    await import('../src/ui/app');
    await vi.waitFor(() => expect(document.querySelector('[data-cfg-node="review"]')).toBeTruthy());
    expect(document.title).toBe(product);
    expect(document.querySelector('[data-product-title]')?.textContent).toBe(product);
    expect(document.querySelector('[data-action="run-all"]')).toBeNull();
    expect(socket).not.toHaveBeenCalled();
  } finally {
    for (const [type, handler, options] of listeners.mock.calls) window.removeEventListener(type, handler, options);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
    document.title = oldTitle;
    history.replaceState({}, '', oldUrl);
  }
});

it('MCP 工作台启动帮助使用新名称，服务标识、命令和既有工具仍可用', async () => {
  const { name, scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  expect(name).toBe('electron-auto-test');
  for (const script of ['mcp', 'ui', 'cli', 'run']) expect(scripts[script]).toMatch(/\S/);
  const client = new Client({ name: 'product-name-test', version: '1' });
  const server = createMcpServer({
    adapter: {
      async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget() {},
      async click() {}, async fill() {}, async select() {}, async hover() {}, async wait() {},
      async eval() {}, async query() { return null; }, async snapshot() { return []; },
    },
    loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
  });
  const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverEnd);
    await client.connect(clientEnd);
    expect(client.getServerVersion()?.name).toBe('electron-auto-test');
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
      'app.connect', 'actions.execute_steps', 'workbench.start', 'workbench.stop', 'script.preview',
    ]));
    const help = tools.find(tool => tool.name === 'workbench.start')!.description;
    expect(help).toContain('npm run ui');
    expect(help).toContain(product);
    expect(tools.map(tool => tool.description).join('\n')).not.toContain('测试步骤中台');
  } finally {
    try { await client.close(); } finally { await server.close(); }
  }
});
