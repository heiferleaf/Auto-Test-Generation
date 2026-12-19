import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextFixture, sourceModule } from './helpers/independent-default-operation-context';

const { createMcpServer } = await import(/* @vite-ignore */ sourceModule('src/mcp/server.ts')) as typeof import('../src/mcp/server');
const locator = { testId: 'manage' };

describe('public MCP target scope on a host and a guest with the same button', () => {
  let fixture: ContextFixture;
  let client: Client;
  let server: ReturnType<typeof createMcpServer>;

  async function call(name: string, args: Record<string, unknown>) {
    const reply = await client.callTool({ name, arguments: args });
    const body = (reply.content as { type: string; text: string }[]).find(part => part.type === 'text')!.text;
    return { failed: reply.isError === true, data: reply.isError ? body : JSON.parse(body) };
  }

  beforeEach(async () => {
    fixture = new ContextFixture();
    await fixture.start();
    for (const [id, dom] of [['A', fixture.a], ['B', fixture.b]] as const) {
      dom.window.document.querySelector('#status').setAttribute('data-testid', 'surface');
      dom.window.document.querySelector('#status').textContent = 'Receipt desk ' + id;
    }
    const [caller, receiver] = InMemoryTransport.createLinkedPair();
    server = createMcpServer({ adapter: fixture.adapter, loadScript: vi.fn(), launchTarget: vi.fn(),
      stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn() });
    client = new Client({ name: 'surface-contract', version: '1' });
    await server.connect(receiver);
    await client.connect(caller);
  });

  afterEach(async () => {
    try { await client?.close(); await server?.close(); }
    finally { await fixture.stop(); vi.unstubAllGlobals(); vi.restoreAllMocks(); }
  });

  it.each([
    { targetId: '' }, { targetId: ' \t ' }, { targetId: ' ', target: 'B' }, { target: ' \t' },
  ])('rejects explicitly blank scope %j before dispatching or returning current observations', async scope => {
    const fill = vi.spyOn(fixture.adapter, 'fill');
    const reads = vi.spyOn(fixture.adapter, 'snapshot');
    const photo = vi.spyOn(fixture.adapter, 'screenshot');
    const read = await call('page.snapshot', scope);
    expect.soft(read.failed, JSON.stringify(read)).toBe(true);
    expect.soft(reads).not.toHaveBeenCalled();
    const image = await call('page.screenshot', scope);
    expect.soft(image.failed, JSON.stringify(image)).toBe(true);
    expect.soft(photo).not.toHaveBeenCalled();

    const click = await call('page.click', { ...scope, locator });
    expect.soft(click.failed, JSON.stringify(click)).toBe(true);
    expect.soft(fixture.counts()).toEqual({ A: 0, B: 0 });
    const filled = await call('page.fill', { ...scope, locator, value: 'new value' });
    expect.soft(filled.failed, JSON.stringify(filled)).toBe(true);
    expect(fill).not.toHaveBeenCalled();
  });

  it.each([{}, { targetId: null }])('omitted scope %j observes the active guest and sends a business click to the main window', async scope => {
    const hostShot = await call('page.screenshot', { targetId: 'A' });
    expect(hostShot.failed).toBe(false);
    expect(Buffer.from(hostShot.data.pngBase64, 'base64').toString()).toBe('capture:A:count=0');
    expect(await call('page.snapshot', { targetId: 'B' })).toMatchObject({ failed: false,
      data: expect.arrayContaining([expect.objectContaining({ text: 'Receipt desk B' })]) });
    const guestShot = await call('page.screenshot', { targetId: 'B' });
    const captures = fixture.trace.filter(entry => entry.object === 'A' && entry.operation === 'screenshot').length;
    const activeShot = await call('page.screenshot', scope);
    expect(activeShot.failed).toBe(guestShot.failed);
    if (!activeShot.failed) expect(activeShot.data.pngBase64).toBe(guestShot.data.pngBase64);
    expect(fixture.trace.filter(entry => entry.object === 'A' && entry.operation === 'screenshot')).toHaveLength(captures);
    expect(await call('page.snapshot', scope)).toMatchObject({ failed: false,
      data: expect.arrayContaining([expect.objectContaining({ text: 'Receipt desk B' })]) });
    expect((await call('page.click', { ...scope, locator })).failed).toBe(false);
    expect(fixture.counts()).toEqual({ A: 1, B: 0 });
  });

  it('keeps each requested desk in concurrent snapshot results', async () => {
    const desks = ['A', 'B'];
    // Both scans already know the same two mounted targets and finish discovery together.
    vi.spyOn(fixture.adapter, 'refreshTargets').mockResolvedValue(fixture.adapter.listTargets());
    const replies = await Promise.all(desks.map(targetId => call('page.snapshot', { targetId })));
    for (const [index, reply] of replies.entries()) {
      expect(reply.failed).toBe(false);
      const receipts = (reply.data as Array<{ testId?: string; text?: string }>).filter(node => node.testId === 'surface');
      expect(receipts.map(node => node.text)).toEqual(['Receipt desk ' + desks[index]]);
    }
  });

  it.each([false, true])('keeps the desk until an injected adapter finishes reading (async selection=%s)', async asyncSelection => {
    Object.defineProperty(fixture.adapter, 'snapshotTarget', { value: undefined });
    const snapshot = fixture.adapter.snapshot.bind(fixture.adapter);
    if (asyncSelection) {
      const select = fixture.adapter.selectTarget.bind(fixture.adapter);
      vi.spyOn(fixture.adapter, 'selectTarget').mockImplementation(async id => {
        await new Promise<void>(resolve => setImmediate(resolve));
        select(id);
      });
    }
    vi.spyOn(fixture.adapter, 'refreshTargets').mockResolvedValue(fixture.adapter.listTargets());
    vi.spyOn(fixture.adapter, 'snapshot').mockImplementation(async () => {
      // A supported adapter can wait for rendering before it reads its selected view.
      await new Promise<void>(resolve => setImmediate(resolve));
      return snapshot();
    });
    const desk = async (id: string) => {
      const reply = await call('page.snapshot', { targetId: id });
      expect(reply.failed).toBe(false);
      return (reply.data as Array<{ testId?: string; text?: string }>).find(node => node.testId === 'surface')?.text;
    };
    expect(await desk('A')).toBe('Receipt desk A');
    expect(await Promise.all([desk('A'), desk('B')])).toEqual(['Receipt desk A', 'Receipt desk B']);
  });

  it('continues to the next requested desk after the first snapshot rejects', async () => {
    Object.defineProperty(fixture.adapter, 'snapshotTarget', { value: undefined });
    vi.spyOn(fixture.adapter, 'refreshTargets').mockResolvedValue(fixture.adapter.listTargets());
    vi.spyOn(fixture.adapter, 'snapshot').mockImplementationOnce(async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      throw new Error('Preview is no longer available');
    });
    const [failure, next] = await Promise.all(['A', 'B'].map(targetId => call('page.snapshot', { targetId })));
    expect(failure).toMatchObject({ failed: true, data: expect.stringContaining('Preview is no longer available') });
    expect(next).toMatchObject({ failed: false, data: expect.arrayContaining([expect.objectContaining({ text: 'Receipt desk B' })]) });
  });

  it.each([{ targetId: 'B' }, { targetId: null, target: 'B' }, { targetId: 'B', target: 'A' }])(
    'preserves exact guest identity for %j', async scope => {
      expect(await call('page.snapshot', scope)).toMatchObject({ failed: false,
        data: expect.arrayContaining([expect.objectContaining({ text: 'Receipt desk B' })]) });
      expect((await call('page.click', { ...scope, locator })).failed).toBe(false);
      expect(fixture.counts()).toEqual({ A: 0, B: 1 });
    });
});
