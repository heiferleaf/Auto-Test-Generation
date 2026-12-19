import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { sourceModule } from './helpers/independent-default-operation-context';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ sourceModule('src/cdp/adapter.ts')) as typeof import('../src/cdp/adapter');
const { attachKernelBridge } = await import(/* @vite-ignore */ sourceModule('src/ui/bridge-server.ts')) as typeof import('../src/ui/bridge-server');
const { WsKernel } = await import(/* @vite-ignore */ sourceModule('src/ui/ws-kernel.ts')) as typeof import('../src/ui/ws-kernel');

it('two real WS clients share the execution lease and cannot replace a script during execution', async () => {
  const adapter = new PlaywrightCdpAdapter();
  prepareTransportConnection();
  vi.spyOn(adapter, 'connect');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const click = vi.spyOn(adapter, 'click').mockResolvedValue().mockImplementationOnce(() => gate);
  const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps: [
    { id: 'submit', type: 'click', source: 'agent', locator: { testId: 'submit' } },
  ] };
  const server = createServer();
  const bridge = attachKernelBridge(server, 9222, adapter);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  vi.stubGlobal('WebSocket', WebSocket);
  const a = new WsKernel(`ws://127.0.0.1:${address.port}/kernel-ws`);
  const b = new WsKernel(`ws://127.0.0.1:${address.port}/kernel-ws`);
  try {
    await a.connect({ port: 9222 });
    const first = a.playback(script);
    await vi.waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    const second = b.playback(script).catch(error => error);
    const interferingClick = b.click({ testId: 'submit' }).catch(error => error);
    // Only the first action is deferred: a broken implementation completes extra actions and fails the count oracle.
    const rejected = await second;
    const rejectedProbe = await interferingClick;
    release(); await first;
    expect(String(rejected)).toMatch(/SESSION_BUSY/);
    expect(String(rejectedProbe)).toMatch(/SESSION_BUSY/);
    expect(click).toHaveBeenCalledTimes(1);
    let replacementError: unknown;
    // Use a new deferred operation for the independent replacement check.
    let finish!: () => void;
    click.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const running = a.playback(script);
    await vi.waitFor(() => expect(click).toHaveBeenCalledTimes(2));
    try { bridge.loadScript(script); } catch (error) { replacementError = error; }
    finish(); await running;
    expect(String(replacementError)).toMatch(/SESSION_BUSY/);
  } finally {
    release();
    (a as any).ws.close(); (b as any).ws.close();
    await bridge.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    vi.unstubAllGlobals(); vi.restoreAllMocks();
  }
});
