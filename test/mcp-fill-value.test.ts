import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import type { CdpAdapter, Locator } from '../src/cdp/adapter';
import { independentDom } from './helpers/independent-dom';
import { sourceModule } from './helpers/independent-default-operation-context';

const { createMcpServer } = await import(/* @vite-ignore */ sourceModule('src/mcp/server.ts')) as typeof import('../src/mcp/server');
const locator = { css: '#draft' };
const draft = '未发送的草稿';

describe.each(['page.fill', 'actions.execute_steps'])('%s protects an existing draft', tool => {
  it.each([
    { name: 'omitted value', params: {} },
    { name: 'null', params: { value: null } },
    { name: 'number', params: { value: 42 } },
    { name: 'explicit clear', params: { value: '' } },
    { name: 'surrounding whitespace', params: { value: '  新草稿  ' } },
  ])('$name', async ({ params }) => {
    const dom = independentDom('<textarea id="draft"></textarea><output>未保存</output>');
    const field = dom.window.document.querySelector('#draft') as HTMLTextAreaElement;
    const receipt = dom.window.document.querySelector('output') as HTMLOutputElement;
    field.value = draft;
    const edits: string[] = [];
    field.addEventListener('input', () => {
      edits.push(field.value);
      receipt.value = field.value === '' ? '已清空' : '已保存 ' + field.value;
    });
    const fill = vi.fn(async (target: Locator, value: string) => {
      const input = dom.window.document.querySelector(target.css!);
      input.value = value;
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    const adapter: CdpAdapter = {
      async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget() {},
      fill, async click() {}, async hover() {}, async select() {}, async wait() {},
      async eval() {}, async query() { return null; }, async snapshot() { return []; },
    };
    const server = createMcpServer({ adapter, launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(),
      stopWorkbench: vi.fn(), loadScript: vi.fn() });
    const client = new Client({ name: 'draft-fill-contract', version: '1' });
    const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverEnd);
      await client.connect(clientEnd);
      const args = tool === 'page.fill' ? { locator, ...params } : { script: {
        schema: 'electron-auto-test/step/v2', app: { name: 'Drafts' },
        steps: [{ id: 'edit-draft', source: 'agent', type: 'fill', locator, params }],
      } };
      const reply = await client.callTool({ name: tool, arguments: args });
      if (typeof params.value === 'string') {
        expect(reply.isError).not.toBe(true);
        const text = (reply.content as Array<{ type: string; text?: string }>).find(part => part.type === 'text')?.text;
        expect(JSON.parse(text!)).toMatchObject({ ok: true });
        expect(fill.mock.calls).toEqual([[locator, params.value]]);
        expect([field.value, edits, receipt.value]).toEqual([
          params.value, [params.value], params.value === '' ? '已清空' : '已保存 ' + params.value,
        ]);
      } else {
        expect.soft(reply.isError, JSON.stringify(reply.content)).toBe(true);
        expect.soft(fill).not.toHaveBeenCalled();
        expect([field.value, edits, receipt.value]).toEqual([draft, [], '未保存']);
      }
    } finally {
      await client.close();
      await server.close();
      dom.window.close();
    }
  });
});
