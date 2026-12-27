import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RpcSocket } from '../src/transport/rpc-client';
import type { Script } from '../src/types/step';
import type { InteractionEvent } from '../src/recorder/recorder';
import { sourceModule } from './helpers/independent-default-operation-context';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';
import { browserLive, launchContractBrowser } from './helpers/independent-ui-browser';

const { attachKernelBridge } = await import(/* @vite-ignore */ sourceModule('src/ui/bridge-server.ts')) as typeof import('../src/ui/bridge-server');
const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ sourceModule('src/cdp/adapter.ts')) as typeof import('../src/cdp/adapter');
const { RpcClient } = await import(/* @vite-ignore */ sourceModule('src/transport/rpc-client.ts')) as typeof import('../src/transport/rpc-client');
const { createLiveSession } = await import(/* @vite-ignore */ sourceModule('src/mcp/session.ts')) as typeof import('../src/mcp/session');
const { dispatchTool } = await import(/* @vite-ignore */ sourceModule('src/mcp/dispatch.ts')) as typeof import('../src/mcp/dispatch');

const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps: [
  { id: 'submit', type: 'click', source: 'agent', locator: { testId: 'submit' } },
] };
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.reverse()) await close(); cleanup.length = 0; vi.restoreAllMocks(); });
async function harness(assets?: { html: string; js: string }) {
  const adapter = new PlaywrightCdpAdapter();
  prepareTransportConnection();
  // Observe calls without replacing successful connection preparation or its actual target registry.
  vi.spyOn(adapter, 'connect');
  vi.spyOn(adapter, 'listTargets');
  vi.spyOn(adapter, 'refreshTargets').mockImplementation(async () => adapter.listTargets());
  const click = vi.spyOn(adapter, 'click').mockResolvedValue();
  // Distinct transport payloads let clients distinguish the original control from a failure observed later.
  vi.spyOn(adapter, 'captureClickScene').mockResolvedValue(Buffer.from('original submit control'));
  vi.spyOn(adapter, 'captureRunScene').mockResolvedValue(Buffer.from('current failure scene'));
  vi.spyOn(adapter, 'locateVisual').mockResolvedValue({ x: 1, y: 2, width: 3, height: 4, visible: true, inViewport: true });
  const server = createServer((req, res) => {
    if (req.url === '/health') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: bridge.getState().sessionId }));
    }
    else if (assets && req.url === '/') { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(assets.html); }
    else if (assets && req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); res.end(assets.js); }
    else { res.statusCode = 404; res.end(); }
  });
  const bridge = attachKernelBridge(server, 9222, adapter);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { await bridge.close(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address() as { port: number };
  const client = () => {
    const rpc = new RpcClient(`ws://127.0.0.1:${address.port}/kernel-ws`, { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    cleanup.push(() => rpc.close()); return rpc;
  };
  return { adapter, click, client, url: `http://127.0.0.1:${address.port}/` };
}

describe('shared workbench session over real WebSocket', () => {
  it('切换工作台后旧录制不能停止新连接，保留已完成稿并可在新工作台重新开录', async () => {
    const first = await harness();
    const second = await harness();
    const clickEvent = (name: string): InteractionEvent => ({ type: 'click', locator: { role: 'button', name } });
    const archived = [clickEvent('Original completed input')];
    const unrelated = [clickEvent('Other workbench history')];
    const fresh = [clickEvent('Newly started input')];
    vi.spyOn(first.adapter, 'startRecording').mockImplementation(() => {});
    vi.spyOn(second.adapter, 'startRecording').mockImplementation(() => {});
    const firstStop = vi.spyOn(first.adapter, 'stopRecording').mockResolvedValue(archived);
    const secondStop = vi.spyOn(second.adapter, 'stopRecording').mockResolvedValue(unrelated);
    const deps = createLiveSession(undefined, { workbenchUrl: first.url });
    cleanup.push(() => deps.dispose());
    const call = (name: string, args = {}) => dispatchTool(name, args, deps);

    // Seed the second workbench at its own recording entry before the MCP client knows about it.
    expect((await call('app.connect', { port: 9222 })).ok).toBe(true);
    const otherOwner = second.client();
    await otherOwner.call('connect', [{ port: 9222 }]);
    await otherOwner.call('startRecording');
    expect(await otherOwner.call('stopRecording')).toEqual(unrelated);
    expect((await call('record.start')).ok).toBe(true);
    expect(await call('record.stop')).toEqual({ ok: true, data: { events: archived } });
    const originalSteps = await call('record.get_steps');
    expect(originalSteps).toMatchObject({ ok: true, data: { steps: [{ locator: { name: 'Original completed input' } }] } });
    expect(firstStop).toHaveBeenCalledTimes(1);

    expect((await call('record.start')).ok).toBe(true);
    expect(await call('workbench.start', { port: Number(new URL(second.url).port) })).toMatchObject({ ok: true, data: { reused: true } });
    // The old connection's bridge finishes its own recording when its owner disconnects.
    await vi.waitFor(() => expect(firstStop).toHaveBeenCalledTimes(2));
    const staleStop = await call('record.stop');
    expect.soft(secondStop).toHaveBeenCalledTimes(1);
    expect.soft(staleStop.ok).toBe(false);
    if (!staleStop.ok) expect(staleStop.error.trim().length).toBeGreaterThan(0);
    expect.soft(await call('record.get_steps')).toEqual(originalSteps);

    secondStop.mockResolvedValue(fresh);
    expect((await call('record.start')).ok).toBe(true);
    expect(await call('record.stop')).toEqual({ ok: true, data: { events: fresh } });
    expect(await call('record.get_steps')).toMatchObject({ ok: true, data: { steps: [{ locator: { name: 'Newly started input' } }] } });
    expect(secondStop).toHaveBeenCalledTimes(2);
  });

  it.each(['录制期间', '停录后'])('另一会话在同一工作台切换 CDP 靶机后，原录制在新靶机%s迟到停录必须失败且不取得新历史', async phase => {
    const bridge = await harness();
    const a = createLiveSession(undefined, { workbenchUrl: bridge.url });
    const b = createLiveSession(undefined, { workbenchUrl: bridge.url });
    cleanup.push(() => a.dispose(), () => b.dispose());
    const observer = bridge.client();
    const archive: InteractionEvent[] = [{ type: 'click', locator: { testId: 'first-target' } }];
    const other: InteractionEvent[] = [{ type: 'click', locator: { testId: 'second-target-b' } }];
    const fresh: InteractionEvent[] = [{ type: 'click', locator: { testId: 'second-target-a' } }];
    const start = vi.spyOn(bridge.adapter, 'startRecording').mockImplementation(() => {});
    const stop = vi.spyOn(bridge.adapter, 'stopRecording').mockResolvedValue(archive);
    const callA = (name: string, args = {}) => dispatchTool(name, args, a);
    const callB = (name: string, args = {}) => dispatchTool(name, args, b);

    expect((await callA('app.connect', { port: 9222 })).ok).toBe(true);
    expect((await callA('record.start')).ok).toBe(true);
    expect(await callA('record.stop')).toEqual({ ok: true, data: { events: archive } });
    const original = await callA('record.get_steps');
    expect(original).toMatchObject({ ok: true, data: { steps: [{ locator: { testId: 'first-target' } }] } });
    expect((await callA('record.start')).ok).toBe(true);
    expect(await observer.call('session.state')).toMatchObject({ mode: 'recording', connectedPort: 9222 });

    const disconnect = vi.spyOn(bridge.adapter, 'disconnect');
    const denied = await callB('app.disconnect');
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error).toMatch(/录制|发起|占用|SESSION_BUSY|owner|recording/i);
    expect(disconnect).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
    const ongoing: InteractionEvent = { type: 'click', locator: { testId: 'still-on-first-target' } };
    const pushed: unknown[] = [];
    observer.on('recording', event => pushed.push(event));
    start.mock.calls[1][0]?.(ongoing);
    expect(await observer.call('session.state')).toMatchObject({ connected: true, mode: 'recording', connectedPort: 9222 });
    expect(pushed).toEqual([ongoing]);

    // 关闭夹具绑定的底层浏览器，触发真实的 disconnected 订阅，独立于旁观者的主动断开请求。
    const [binding] = vi.mocked(chromium.connectOverCDP).mock.results;
    if (binding?.type !== 'return') throw new Error('未取得受控 CDP 连接');
    const controlled = await binding.value;
    expect(controlled.isConnected()).toBe(true);
    await controlled.close();
    expect(await observer.call('session.state')).toMatchObject({ connected: false, mode: 'idle' });
    prepareTransportConnection();
    // The new port and its CDP discovery response both belong to the fixture.
    vi.mocked(globalThis.fetch).mockImplementation(async input => {
      expect(String(input)).toBe('http://127.0.0.1:9333/json');
      return Response.json([{ id: 'main', type: 'page', title: 'Replacement form', url: 'https://controlled.fixture.invalid/' }]);
    });
    expect((await callB('app.connect', { port: 9333 })).ok).toBe(true);
    expect(await observer.call('session.state')).toMatchObject({ connected: true, connectedPort: 9333 });
    stop.mockResolvedValue(other);
    expect((await callB('record.start')).ok).toBe(true);
    // 两条用例分别首次提交失效的停录请求，避免第二次停录受上一次拒绝后的本地状态影响。
    async function rejectOldStop() {
      const before = stop.mock.calls.length;
      const lost = await callA('record.stop');
      expect.soft(lost.ok).toBe(false);
      if (!lost.ok) expect(lost.error.trim().length).toBeGreaterThan(0);
      expect.soft(stop).toHaveBeenCalledTimes(before);
      expect.soft(await callA('record.get_steps')).toEqual(original);
    }
    if (phase === '录制期间') {
      await rejectOldStop();
      start.mock.calls[2][0]?.(other[0]);
      expect(await observer.call('session.state')).toMatchObject({ connected: true, connectedPort: 9333, mode: 'recording' });
      expect(pushed).toEqual([ongoing, other[0]]);
    }
    expect(await callB('record.stop')).toEqual({ ok: true, data: { events: other } });
    const otherSteps = await callB('record.get_steps');
    expect(otherSteps).toMatchObject({ ok: true, data: { steps: [{ locator: { testId: 'second-target-b' } }] } });

    const completedStops = stop.mock.calls.length;
    if (phase === '停录后') await rejectOldStop();
    expect.soft(await callA('record.get_steps')).toEqual(original);
    expect.soft(await callB('record.get_steps')).toEqual(otherSteps);

    stop.mockResolvedValue(fresh);
    expect((await callA('record.start')).ok).toBe(true);
    expect(await callA('record.stop')).toEqual({ ok: true, data: { events: fresh } });
    expect(stop).toHaveBeenCalledTimes(completedStops + 1);
    expect(await callA('record.get_steps')).toMatchObject({ ok: true, data: { steps: [{ locator: { testId: 'second-target-a' } }] } });
  });

  it('MCP target enumeration refreshes the shared adapter rather than returning an old proxy cache', async () => {
    const h = await harness(); const deps = createLiveSession(undefined, { workbenchUrl: h.url }); cleanup.push(() => deps.dispose());
    await deps.adapter.connect({ port: 9222 });
    const updated = [...h.adapter.listTargets(), { id: 'nested', type: 'webview' as const, title: 'New panel' }];
    vi.mocked(h.adapter.refreshTargets).mockImplementationOnce(async () => { vi.mocked(h.adapter.listTargets).mockReturnValue(updated); return updated; });
    expect(await dispatchTool('app.list_targets', {}, deps)).toMatchObject({ ok: true, data: updated });
  });
  it('private adapter methods are not callable through the public bridge', async () => {
    const h = await harness(); const privateCall = vi.spyOn(h.adapter as any, 'launchApp').mockReturnValue({});
    const result = await h.client().call('launchApp', ['unused']).catch(error => error);
    expect(String(result)).toMatch(/未知方法/);
    expect(privateCall).not.toHaveBeenCalled();
  });
  it('explicitly selecting another workbench changes the MCP control endpoint as well as its advertised URL', async () => {
    const first = await harness(), second = await harness();
    const deps = createLiveSession(undefined, { workbenchUrl: first.url }); cleanup.push(() => deps.dispose());
    await deps.adapter.connect({ port: 9222 }); await deps.executeScript!(script);
    const selected = await deps.startWorkbench({ port: Number(new URL(second.url).port) });
    expect(new URL(selected.url).port).toBe(new URL(second.url).port);
    await deps.adapter.connect({ port: 9222 }); await deps.executeScript!(script);
    expect(first.click).toHaveBeenCalledTimes(1);
    expect(second.click).toHaveBeenCalledTimes(1);
  });
  it('the production MCP session delegates to this server and never creates another CDP connection', async () => {
    const h = await harness();
    const otherConnection = vi.spyOn(PlaywrightCdpAdapter.prototype, 'connect').mockRejectedValue(new Error('unexpected second CDP connection'));
    const deps = createLiveSession(undefined, { workbenchUrl: h.url }); cleanup.push(() => deps.dispose());
    expect(await dispatchTool('app.connect', { port: 9222 }, deps)).toMatchObject({ ok: true });
    expect(await dispatchTool('script.open', { script }, deps)).toMatchObject({ ok: true });
    expect(await dispatchTool('actions.execute_steps', { script }, deps)).toMatchObject({ ok: true, data: { ok: true } });
    expect(await h.client().call('session.state')).toMatchObject({ script, run: { status: 'passed' } });
    expect(h.click).toHaveBeenCalledTimes(1);
    expect(otherConnection).not.toHaveBeenCalled();
    expect(h.adapter.connect).toHaveBeenCalledTimes(2);
    expect((await h.client().call<any>('session.state')).script.shots.submit).toBe('data:image/png;base64,' + Buffer.from('original submit control').toString('base64'));
  });
  it('all clients observe one run, concurrent requests are refused, and a new client recovers the result without executing', async () => {
    const h = await harness(); const a = h.client(), b = h.client();
    await a.call('connect', [{ port: 9222 }]);
    const initial = await b.call<any>('session.state'); expect(initial.connected).toBe(true);
    let release!: () => void;
    h.click.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const progress: any[] = []; b.on('step-progress', event => progress.push(event));
    const first = a.call('playback', [script]);
    await vi.waitFor(() => expect(h.click).toHaveBeenCalledTimes(1));
    const active = await b.call<any>('session.state');
    expect(active).toMatchObject({ sessionId: initial.sessionId, mode: 'running', script, run: { status: 'running', steps: { submit: 'running' } } });
    const refused = await b.call('playback', [script]).catch(error => error);
    expect(String(refused)).toMatch(/SESSION_BUSY/);
    release(); await expect(first).resolves.toEqual({ ok: true });
    // Subscribe on a new socket and send no requests. A later state query cannot mask a missing initial push.
    const received = vi.fn();
    h.client().on('session-state', received);
    await vi.waitFor(() => expect(received).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: initial.sessionId, mode: 'idle', run: expect.objectContaining({
        id: active.run.id, status: 'passed', result: { ok: true }, steps: { submit: 'pass' },
      }),
    })));
    const recovered = await h.client().call<any>('session.state');
    expect(recovered).toMatchObject({ mode: 'idle', run: { id: active.run.id, status: 'passed', result: { ok: true }, steps: { submit: 'pass' } } });
    expect(progress).toEqual([{ runId: active.run.id, stepId: 'submit', status: 'running' }, { runId: active.run.id, stepId: 'submit', status: 'pass' }]);
    expect(h.click).toHaveBeenCalledTimes(1);
  });

  it.runIf(browserLive)('a browser reload restores the completed run from its new connection without requesting playback', async () => {
    const bundle = await build({ entryPoints: [sourceModule('src/ui/app.ts')], bundle: true, platform: 'browser', format: 'esm', write: false });
    const h = await harness({ html: await readFile(sourceModule('src/ui/index.html'), 'utf8'), js: bundle.outputFiles[0].text });
    const rpc = h.client();
    await rpc.call('connect', [{ port: 9222 }]);
    const browser = await launchContractBrowser();
    cleanup.push(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    const connections: string[][] = [];
    page.on('websocket', socket => {
      if (new URL(socket.url()).pathname !== '/kernel-ws') return;
      const requests: string[] = [];
      connections.push(requests);
      socket.on('framesent', frame => requests.push(JSON.parse(frame.payload.toString()).method));
    });
    await page.goto(h.url);
    await page.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
    await rpc.call('loadScript', [script]);
    await page.locator('[data-cfg-node="submit"]').waitFor();
    await page.locator('[data-action="run-all"]').click();
    const passed = page.locator('[data-cfg-node="submit"][data-cfg-status="pass"]');
    await passed.waitFor();
    expect(h.click).toHaveBeenCalledTimes(1);
    expect(connections[0].filter(method => method === 'playback')).toHaveLength(1);

    await page.reload();
    await page.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
    await passed.waitFor();
    expect(connections).toHaveLength(2);
    expect(connections[1]).not.toContain('playback');
    expect(h.click).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('failure evidence is captured before completion and matches the stopped run', async () => {
    const h = await harness(); const rpc = h.client();
    await rpc.call('connect', [{ port: 9222 }]);
    h.click.mockRejectedValueOnce(new Error('failure after dispatch'));
    const result = await rpc.call<{ error?: string }>('playback', [script]);
    const snapshot = await rpc.call<any>('session.state');
    expect(result.error).toContain('failure after dispatch');
    expect(snapshot.run.error).toBe(result.error);
    expect(snapshot).toMatchObject({ mode: 'idle', run: { status: 'failed', result: { ok: false, failedStepId: 'submit' }, failure: { stepId: 'submit', pngBase64: Buffer.from('current failure scene').toString('base64'), rect: { visible: true } } } });
    expect(h.click).toHaveBeenCalledTimes(1);
  });

  it('a single-step probe uses the shared runner without replacing the published script', async () => {
    const h = await harness(); const rpc = h.client();
    await rpc.call('connect', [{ port: 9222 }]);
    await rpc.call('loadScript', [script]);
    const probe = { ...script, steps: [{ ...script.steps[0], id: 'probe' }] };
    await rpc.call('playback', [probe, null, { kind: 'probe' }]);
    expect(await rpc.call('session.state')).toMatchObject({ script, run: { kind: 'probe', status: 'passed' } });
    expect(h.click).toHaveBeenCalledTimes(1);
  });
});
