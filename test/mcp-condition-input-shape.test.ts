import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter, Locator } from '../src/cdp/adapter';
import { independentDom } from './helpers/independent-dom';
import { sourceModule } from './helpers/independent-default-operation-context';

const { createMcpServer } = await import(/* @vite-ignore */ sourceModule('src/mcp/server.ts')) as typeof import('../src/mcp/server');
const cleanup: Array<() => void | Promise<void>> = [];
const redPng = new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url);
let client: Client;
let document: Document;
let reads: number;
let captures: number;

beforeEach(async () => {
  const dom = independentDom('<title>42</title><p>Receipt ready</p><button id="post">Post</button><output>0</output>');
  cleanup.push(() => dom.window.close());
  document = dom.window.document;
  const receipt = document.querySelector('output')!;
  document.querySelector('#post')!.addEventListener('click', () => { receipt.textContent = String(Number(receipt.textContent) + 1); });
  reads = 0;
  captures = 0;
  const adapter = {
    async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget() {},
    async click(locator: Locator) { document.querySelector<HTMLButtonElement>(locator.css!)!.click(); },
    async fill() {}, async select() {}, async hover() {}, async wait() {},
    async eval(expression: string) { reads++; return dom.window.eval(expression); },
    async query() { return null; }, async snapshot() { return []; },
    async screenshot() { captures++; return readFile(redPng); },
  } satisfies CdpAdapter & { screenshot(): Promise<Buffer> };
  const server = createMcpServer({
    adapter, loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
  });
  const [browserEnd, serverEnd] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'condition-input-contract', version: '1' });
  cleanup.push(() => server.close(), () => client.close());
  await server.connect(serverEnd);
  await client.connect(browserEnd);
});

afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const post = { id: 'post', source: 'agent', type: 'click', locator: { css: '#post' } };
function execute(steps: Record<string, unknown>[]) {
  return client.callTool({ name: 'actions.execute_steps', arguments: {
    script: { schema: 'electron-auto-test/step/v2', app: { name: 'Receipt' }, steps },
  } });
}
function data(reply: Awaited<ReturnType<Client['callTool']>>) {
  const text = (reply.content as Array<{ type: string; text: string }>).find(part => part.type === 'text')?.text;
  if (!text) throw new Error('Missing MCP text response');
  return JSON.parse(text);
}

describe.each([
  { tool: 'assert.run', type: 'assert' }, { tool: 'page.waitUntil', type: 'waitUntil' },
])('$tool respects the Script input types', ({ tool, type }) => {
  it.each([
    { title: 'a string locator cannot become a whole-page search', valid: { kind: 'textContains', value: 'Receipt ready' }, invalid: { kind: 'textContains', value: 'Receipt ready', locator: '#invalid-shape' } },
    { title: 'a numeric value cannot become the actual string title', valid: { kind: 'titleIs', value: '42' }, invalid: { kind: 'titleIs', value: 42 } },
  ])('$title', async ({ valid, invalid }) => {
    const validReply = await client.callTool({ name: tool, arguments: { ...valid, timeoutMs: 0 } });
    expect(validReply.isError).not.toBe(true);
    expect(data(validReply)).toMatchObject(type === 'assert' ? { passed: true } : { ok: true });
    const before = reads;
    const script = await execute([{ id: 'observe', source: 'agent', type, params: { timeoutMs: 0, assertion: invalid } }]);
    expect(script.isError).toBe(true);
    for (const input of [{ assertion: invalid }, { ...invalid }]) {
      const reply = await client.callTool({ name: tool, arguments: { ...input, timeoutMs: 0 } });
      expect.soft(reply.isError, JSON.stringify({ input, content: reply.content })).toBe(true);
    }
    expect(reads).toBe(before);
  });
});

const compare = (value: string) => ({ id: 'compare', type: 'assert', source: 'agent', expect: { kind: 'screenshotMatches', value } });
describe('Script screenshot baseline names before posting a receipt', () => {
  it.each([{ label: 'ideographic space', name: '\u3000' }, { label: 'no-break space', name: '\u00a0' }])('rejects a name consisting of $label before submitting', async ({ name }) => {
    const reply = await execute([post, compare(name)]);
    expect.soft(reply.isError).toBe(true);
    expect.soft(document.querySelector('output')!.textContent).toBe('0');
    expect(captures).toBe(0);
  });

  it('reads an approved baseline with a non-ASCII name and executes the preceding post once', async () => {
    const baselines = resolve('scripts/baselines');
    await mkdir(baselines, { recursive: true });
    const folder = await mkdtemp(join(baselines, 'unicode-baseline-'));
    cleanup.push(() => rm(folder, { recursive: true, force: true }));
    const name = '签收回执';
    await writeFile(join(folder, name + '.png'), await readFile(redPng));
    const reply = await execute([post, compare(basename(folder) + '/' + name)]);
    expect(reply.isError).not.toBe(true);
    expect(data(reply)).toEqual({ ok: true });
    expect(document.querySelector('output')!.textContent).toBe('1');
    expect(captures).toBe(1);
  });
});
