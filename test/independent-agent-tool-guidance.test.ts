import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { createMcpServer } from '../src/mcp/server';
import type { InteractionEvent } from '../src/recorder/recorder';
import { SCRIPT_SCHEMA } from '../src/types/step';

const targetId = 'editor-webview';
const highlight = { role: 'button', name: 'Save' };
const interactions: InteractionEvent[] = [
  { type: 'fill', target: targetId, locator: { testId: 'title' }, params: { value: 'draft' } },
  { type: 'click', target: targetId, locator: highlight },
];
const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function agentSession() {
  // Stub only the application boundary. The catalog, dispatch, recording conversion and import are real.
  const adapter = Object.assign(new PlaywrightCdpAdapter(), {
    screenshot: vi.fn(async () => bytes),
    startRecording: vi.fn(),
    stopRecording: vi.fn(async () => interactions),
  });
  const server = createMcpServer({
    adapter, recorded: [], loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(),
    startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
  });
  const client = new Client({ name: 'agent-tool-guidance', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(remote);
  await client.connect(local);
  const { tools } = await client.listTools();
  function listed(name: string) {
    const tool = tools.find(entry => entry.name === name);
    if (!tool) throw new Error('Missing MCP tool ' + name);
    return tool;
  }
  async function call(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const reply = CallToolResultSchema.parse(await client.callTool({ name: listed(name).name, arguments: args }));
    const part = reply.content[0];
    if (part?.type !== 'text') throw new Error('Missing JSON text from ' + name);
    expect(reply.isError, part.text).not.toBe(true);
    return JSON.parse(part.text);
  }
  return { adapter, listed, call };
}

describe('MCP guidance for a script author', () => {
  // Match public field names independently of prose. The tool name record.get_steps alone cannot identify the steps field.
  it.each([
    ['page.screenshot', /\btargetId\b/],
    ['page.screenshot', /\bhighlight\b/],
    ['record.stop', /\bevents\b/],
    ['record.get_steps', /\bsteps\b/],
  ] as const)('%s identifies %s in the listed description', async (name, field) => {
    const { listed } = await agentSession();
    expect(listed(name).description).toMatch(field);
  });

  it('delivers both advertised screenshot parameters and returns the captured bytes', async () => {
    const { adapter, listed, call } = await agentSession();
    const args = { targetId, highlight };
    const properties = listed('page.screenshot').inputSchema.properties;
    for (const key of Object.keys(args)) expect(properties).toHaveProperty(key);
    const result = await call('page.screenshot', args);
    expect(adapter.screenshot).toHaveBeenCalledWith({ target: targetId, highlight });
    expect(result).toMatchObject({ pngBase64: bytes.toString('base64'), byteLength: bytes.length });
  });

  it('reads events and imports the corresponding steps as a complete script in the same session', async () => {
    const { call } = await agentSession();
    await call('record.start');
    const { events } = await call('record.stop');
    expect(events).toEqual(interactions);
    const { steps } = await call('record.get_steps');
    expect(steps).toMatchObject(interactions.map(event => ({ ...event, source: 'recorded', id: expect.any(String) })));
    const script = { schema: SCRIPT_SCHEMA, app: { name: 'Editor', version: '1.0' }, steps };
    expect(await call('script.import', { json: JSON.stringify(script) })).toEqual(script);
  });
});
