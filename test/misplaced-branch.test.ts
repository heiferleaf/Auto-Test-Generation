import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { createMcpServer } from '../src/mcp/server';
import { createLiveSession } from '../src/mcp/session';
import type { Script, Step } from '../src/types/step';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';
import { replyText } from './helpers/read-text-failure';

const v1 = 'electron-auto-test/step/v1';
const v2 = 'electron-auto-test/step/v2';
const draft = (schema: Script['schema'], ...steps: Step[]): Script => ({
  schema, app: { name: 'Orders' }, steps,
});
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const choose = (id: string, answer: boolean, ...children: Step[]): Step => ({
  id, type: 'assert', source: 'agent', control: { kind: 'if', condition: { kind: 'expr', value: String(answer) } },
  children,
});

// Keep MCP decoding, the shared workbench and playback real. Observe dispatch at the adapter.
async function workbench() {
  const http = createServer();
  const adapter = new PlaywrightCdpAdapter();
  const bridge = attachKernelBridge(http, undefined, adapter);
  const client = new Client({ name: 'misplaced-branch', version: '1' });
  let session: ReturnType<typeof createLiveSession> | undefined;
  let server: ReturnType<typeof createMcpServer> | undefined;
  onTestFinished(async () => {
    try {
      await Promise.all([client.close(), server?.close()]);
    } finally {
      try { await session?.dispose(); }
      finally {
        try { await bridge.close(); }
        finally {
          if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
          try { await adapter.disconnect(); } finally { vi.restoreAllMocks(); }
        }
      }
    }
  });

  prepareTransportConnection();
  await adapter.connect({ port: 9222 });
  const write = vi.spyOn(adapter, 'click').mockResolvedValue(undefined);
  const evaluate = vi.spyOn(adapter, 'eval');
  const read = vi.spyOn(adapter, 'readExpression').mockImplementation(async code => code === 'true');
  vi.spyOn(adapter, 'captureRunScene').mockResolvedValue(Buffer.from('orders'));
  vi.spyOn(adapter, 'captureClickScene').mockResolvedValue(Buffer.from('orders'));
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const workbenchUrl = 'http://127.0.0.1:' + (http.address() as AddressInfo).port;
  session = createLiveSession(undefined, { workbenchUrl });
  server = createMcpServer(session);
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);

  function request(name: string, script: Script) {
    const args = name === 'script.import' ? { json: JSON.stringify(script) } : { script };
    return client.callTool({ name, arguments: args });
  }
  async function call(name: string, script: Script) {
    const reply = await request(name, script);
    const text = replyText(reply);
    if (reply.isError) throw new Error(text);
    return JSON.parse(text);
  }
  return { call, request, write, read, evaluate, state: bridge.getState };
}

const misplaced = [
  { field: 'thenChildren', slot: 'children[0]' },
  { field: 'elseChildren', slot: 'children[1]' },
].flatMap(({ field, slot }) => ['step', 'control'].flatMap(owner =>
  ['array', 'object'].map(shape => ({ field, slot, owner, shape }))));

async function expectRejection(name: string, script: Script, group: string, field: string, slot: string) {
  const { call, request, state, write, read, evaluate } = await workbench();
  const current = draft(v2, click('existing'));
  expect(await call('script.open', current)).toMatchObject({ opened: true });
  expect(state().script).toEqual(current);

  const reply = await request(name, script);
  expect.soft(state().script).toEqual(current);
  expect.soft(write).not.toHaveBeenCalled();
  expect.soft(read).not.toHaveBeenCalled();
  expect.soft(evaluate).not.toHaveBeenCalled();
  const error = replyText(reply);
  expect(reply.isError, error).toBe(true);
  expect(error).toContain(group + '.' + field);
  // The group path may occur in both the reported field and the proposed fix.
  expect(error.replaceAll(group, '')).toContain(slot);
}

describe.each(['script.import', 'script.open', 'actions.execute_steps'])('UC-09 %s', name => {
  it.each(misplaced)('rejects an unselected $field on $owner ($shape) before the first write', async ({
    field, slot, owner, shape,
  }) => {
    const nested = choose('review', false, click('approve'));
    const hidden = click('escalate');
    Object.assign(owner === 'step' ? nested : nested.control!, { [field]: shape === 'array' ? [hidden] : hidden });
    const script = draft(shape === 'array' ? v2 : v1, click('reserve'),
      choose('route', true, click('ship'), nested));
    const misplacedField = (owner === 'control' ? 'control.' : '') + field;
    await expectRejection(name, script, 'steps[1].children[1]', misplacedField, slot);
  });

  it.each(['omitted', 'empty'])('reports a misplaced true branch when children is %s', async shape => {
    const branch = { ...choose('route', true), thenChildren: [click('ship')] };
    if (shape === 'omitted') delete branch.children;
    await expectRejection(name, draft(v2, click('reserve'), branch), 'steps[1]', 'thenChildren', 'children[0]');
  });

  it.each([
    { label: 'only the true branch', children: [click('ship')] },
    { label: 'both canonical branches', children: [click('ship'), click('hold')] },
  ])('reports an extra fallback alongside $label when the condition is false', async ({ children }) => {
    const branch = { ...choose('route', false, ...children), elseChildren: [click('review')] };
    await expectRejection(name, draft(v2, click('reserve'), branch), 'steps[1]', 'elseChildren', 'children[1]');
  });
});

describe.each([v1, v2] as const)('UC-09 %s', schema => {
  it('preserves placeholders and metadata, skips a missing fallback and selects the two canonical paths', async () => {
    const { call, state, write, read, evaluate } = await workbench();
    const metadata = { thenChildren: [click('note')], elseChildren: click('reference') };
    const single = choose('optional', false, click('skip'));
    Object.assign(single, { thenChildren: [], elseChildren: null, metadata });
    Object.assign(single.control!, { thenChildren: null, elseChildren: [], metadata });
    const route = choose('route', true, click('ship'), click('hold'));
    const second = choose('review', false, click('approve'), click('escalate'));
    const finish = { ...click('finish'), ...metadata };
    const authored = { ...draft(schema, single, route, second, finish), metadata };
    const imported = await call('script.import', authored);
    expect(imported).toEqual(authored);
    expect(await call('script.open', imported)).toMatchObject({ opened: true });
    expect(state().script).toEqual(authored);
    const result = await call('actions.execute_steps', imported);
    expect(result.ok, result.error).toBe(true);
    expect(read.mock.calls).toEqual([['false'], ['true'], ['false']]);
    expect(evaluate).not.toHaveBeenCalled();
    expect(write.mock.calls).toEqual([[{ css: '#ship' }], [{ css: '#escalate' }], [{ css: '#finish' }]]);
  });
});
