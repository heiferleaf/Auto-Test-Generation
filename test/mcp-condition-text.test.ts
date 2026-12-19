import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { createMcpServer } from '../src/mcp/server';
import type { Assertion, Script } from '../src/types/step';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';
import { independentDom } from './helpers/independent-dom';

const cleanup: Array<() => void | Promise<void>> = [];
let client: Client;
let document: Document;
let observations: number;

beforeEach(async () => {
  const dom = independentDom('<title></title><pre id="scope"></pre><pre id="outside"></pre>');
  cleanup.push(() => dom.window.close());
  document = dom.window.document;
  observations = 0;
  prepareTransportConnection(async expression => {
    observations++;
    return dom.window.eval(expression);
  });
  const adapter = new PlaywrightCdpAdapter();
  cleanup.push(() => adapter.disconnect());
  const server = createMcpServer({
    adapter, loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(),
    startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
  });
  const requests = new PassThrough();
  const replies = new PassThrough();
  cleanup.push(() => { requests.destroy(); replies.destroy(); });
  cleanup.push(() => server.close());
  await server.connect(new StdioServerTransport(requests, replies));
  client = new Client({ name: 'condition-text-contract', version: '1' });
  cleanup.push(() => client.close());
  await client.connect(new StdioServerTransport(replies, requests));
  const connected = await client.callTool({ name: 'app.connect', arguments: { port: 9222 } });
  expect(connected.isError).not.toBe(true);
});

afterEach(async () => {
  try { for (const close of cleanup.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); }
});

function scriptFor(type: 'assert' | 'waitUntil', assertion: Assertion): Script {
  return {
    schema: 'electron-auto-test/step/v2', app: { name: '受控回执页' },
    steps: [{ id: 'receipt', source: 'agent', type, params: { assertion, timeoutMs: 0 } }],
  };
}

function payload(reply: Awaited<ReturnType<Client['callTool']>>) {
  const content = reply.content as Array<{ type: string; text?: string }>;
  const message = content.find(block => block.type === 'text')?.text;
  if (!message) throw new Error('Missing MCP text response');
  return JSON.parse(message);
}

const tools = [
  { name: 'assert.run', step: 'assert' },
  { name: 'page.waitUntil', step: 'waitUntil' },
] as const;
const scoped = { css: '#scope' };
const cases: Array<{ label: string; assertion: Assertion; inside: string; outside?: string; matches: boolean }> = [
  { label: 'page has only the unpadded word', assertion: { kind: 'textContains', value: ' 回执 ' }, inside: '〔回执〕', matches: false },
  { label: 'only a different element has the padded word', assertion: { kind: 'textContains', value: ' 回执 ', locator: scoped }, inside: '〔回执〕', outside: '〔 回执 〕', matches: false },
  { label: 'selected element has both spaces', assertion: { kind: 'textContains', value: ' 回执 ', locator: scoped }, inside: '〔 回执 〕', matches: true },
  { label: 'a whitespace-only substring exists', assertion: { kind: 'textContains', value: '  ' }, inside: '甲  乙', matches: true },
  { label: 'two spaces are absent', assertion: { kind: 'textContains', value: '  ' }, inside: '甲 乙', matches: false },
  { label: 'the page has an explicitly empty title', assertion: { kind: 'titleIs', value: '' }, inside: '回执', matches: true },
];

describe.each(tools)('$name matches the Script condition on the same rendered page', ({ name, step }) => {
  it.each(cases)('$label', async ({ assertion, inside, outside, matches }) => {
    document.querySelector('#scope')!.textContent = inside;
    document.querySelector('#outside')!.textContent = outside ?? '';
    const scriptRun = await client.callTool({ name: 'actions.execute_steps', arguments: { script: scriptFor(step, assertion) } });
    expect(scriptRun.isError).not.toBe(true);
    expect(payload(scriptRun)).toMatchObject(matches ? { ok: true } : { ok: false, failedStepId: 'receipt' });

    for (const input of [{ assertion }, { ...assertion }]) {
      const args = step === 'waitUntil' ? { ...input, timeoutMs: 0 } : input;
      const reply = await client.callTool({ name, arguments: args });
      if (step === 'assert') {
        expect.soft(reply.isError).not.toBe(true);
        if (!reply.isError) expect.soft(payload(reply)).toEqual({ passed: matches });
      } else if (matches) {
        expect.soft(reply.isError).not.toBe(true);
        if (!reply.isError) expect.soft(payload(reply)).toMatchObject({ ok: true });
      } else {
        expect.soft(reply.isError).toBe(true);
      }
    }
  });

  it.each([{ name: 'empty', value: '' }, { name: 'missing', value: undefined }])('rejects $name text before observing the target', async ({ value }) => {
    document.querySelector('#scope')!.textContent = '普通回执';
    const assertion: Assertion = value === undefined ? { kind: 'textContains' } : { kind: 'textContains', value };
    const before = observations;
    const scriptRun = await client.callTool({ name: 'actions.execute_steps', arguments: { script: scriptFor(step, assertion) } });
    expect(scriptRun.isError).toBe(true);
    for (const input of [{ assertion }, { ...assertion }]) {
      const args = step === 'waitUntil' ? { ...input, timeoutMs: 0 } : input;
      const reply = await client.callTool({ name, arguments: args });
      expect.soft(reply.isError).toBe(true);
    }
    expect(observations).toBe(before);
  });
});
