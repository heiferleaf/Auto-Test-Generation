import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { createMcpServer } from '../src/mcp/server';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

afterEach(() => { vi.restoreAllMocks(); });

async function callWait(args: { text?: string; durationMs: number }) {
  prepareTransportConnection();
  const adapter = new PlaywrightCdpAdapter();
  const wait = vi.spyOn(adapter, 'wait').mockResolvedValue();
  const server = createMcpServer({
    adapter, loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(),
    startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
  });
  const client = new Client({ name: 'wait-text-contract', version: '1' });
  // Cross the same newline-delimited JSON transport as stdio without starting an external app.
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  try {
    await server.connect(new StdioServerTransport(toServer, toClient));
    await client.connect(new StdioServerTransport(toClient, toServer));
    const reply = await client.callTool({ name: 'page.wait', arguments: args });
    return { reply, waits: wait.mock.calls.map(([options]) => options) };
  } finally {
    await client.close();
    await server.close();
    await adapter.disconnect();
    toServer.destroy();
    toClient.destroy();
  }
}

describe('public MCP page.wait preserves the distinction between exact text and a timer', () => {
  it('delivers both surrounding spaces to the wait operation', async () => {
    const { reply, waits } = await callWait({ text: ' 回执 ', durationMs: 20 });
    expect(reply.isError).not.toBe(true);
    expect(waits).toEqual([{ text: ' 回执 ', durationMs: 20 }]);
  });

  it('rejects explicit empty text even with a duration and dispatches no wait', async () => {
    const { reply, waits } = await callWait({ text: '', durationMs: 20 });
    expect.soft(reply.isError).toBe(true);
    expect(waits).toEqual([]);
  });

  it('dispatches a duration-only wait when text is absent', async () => {
    const { reply, waits } = await callWait({ durationMs: 20 });
    expect(reply.isError).not.toBe(true);
    expect(waits).toHaveLength(1);
    expect(waits[0].durationMs).toBe(20);
    expect(waits[0].text).toBeUndefined();
  });
});
