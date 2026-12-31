import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import WebSocket, { WebSocketServer } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { WsKernel } from '../src/ui/ws-kernel';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { Script } from '../src/types/step';
import type { SessionSnapshot } from '../src/session/shared-state';
import { PlaywrightPageTarget } from '../src/cdp/webview-session';

const enabled = process.env.INDEPENDENT_RUNTIME_LIVE === '1';
const evidence: { startedAt: string; port?: number; profile?: string; cases: unknown[]; finishedAt?: string } = { startedAt: new Date().toISOString(), cases: [] };
let context: BrowserContext | undefined, page: Page, server: Server, bridge: ReturnType<typeof attachKernelBridge>;
let rpc: RpcClient, observer: RpcClient, kernel: WsKernel, adapter: PlaywrightCdpAdapter;
let url: string;
const selectLocator = { testId: 'runtime-plan' };
const actionScript: Script = { schema: 'electron-auto-test/step/v1', app: { name: 'runtime-controlled' }, steps: [
  { id: 'commit-once', type: 'click', source: 'agent', locator: { testId: 'runtime-commit' } },
  { id: 'after-commit', type: 'click', source: 'agent', locator: { testId: 'runtime-next' } },
] };

const read = () => page.evaluate(() => {
  const select = document.querySelector('select')!;
  return { index: select.selectedIndex, value: select.value, label: select.selectedOptions[0]?.label, ...(window as any).__runtimeCounts };
});
const reset = () => page.evaluate(() => {
  document.querySelector('select')!.selectedIndex = 1;
  (window as any).__runtimeCounts = { input: 0, change: 0, commit: 0, next: 0 };
});

type Trace = (name: string, extra?: unknown) => void;

async function launchOwnedChrome(prefix: string, trace?: Trace) {
  const profile = mkdtempSync(join(tmpdir(), prefix));
  trace?.('fresh-launch', { profile });
  const browserContext = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.INDEPENDENT_CHROME_EXE!, headless: true, args: ['--remote-debugging-port=0'],
  });
  try {
    const port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]);
    expect(port).toBeGreaterThan(0);
    trace?.('fresh-context-ready', { port });
    // A persistent context already has a tab. A second page would make targetless playback ambiguous.
    const firstPage = browserContext.pages()[0] ?? await browserContext.newPage();
    expect(browserContext.pages()).toHaveLength(1);
    return { context: browserContext, page: firstPage, port, profile };
  } catch (error) {
    await browserContext.close();
    throw error;
  }
}

async function attachRecordingChrome(owned: Awaited<ReturnType<typeof launchOwnedChrome>>, trace?: Trace) {
  ({ context, page } = owned);
  const { port, profile } = owned;
  await page.goto('data:text/html,<title>Fresh runtime recording</title><input aria-label="Fresh input" data-testid="fresh-input">');
  trace?.('fresh-page-ready');
  await kernel.connect({ port });
  trace?.('fresh-kernel-connected');
  const target = kernel.listTargets().find(entry => entry.title === 'Fresh runtime recording');
  if (!target) throw new Error('Fresh owned target was not enumerated'); await kernel.selectTarget(target.id);
  return { port, profile, target: target.id };
}

async function freshOwnedChrome(prefix: string, trace?: Trace) {
  trace?.('fresh-close-previous');
  await context?.close(); context = undefined;
  return attachRecordingChrome(await launchOwnedChrome(prefix, trace), trace);
}

beforeAll(async () => {
  if (!enabled) return;
  const executablePath = process.env.INDEPENDENT_CHROME_EXE;
  if (!executablePath || !existsSync(executablePath)) throw new Error('Set INDEPENDENT_CHROME_EXE to an explicitly selected installed Chrome');
  const owned = await launchOwnedChrome('atg-runtime-boundary-');
  ({ context, page } = owned);
  const { port, profile } = owned; evidence.port = port; evidence.profile = profile;
  await page.goto('data:text/html,' + encodeURIComponent('<!doctype html><title>Independent runtime boundary</title><select aria-label="Runtime plan" data-testid="runtime-plan"><option value="">Empty plan</option><option value="beta-id">Beta plan</option><option value="same">Alpha</option><option value="same">Beta</option></select><button data-testid="runtime-commit">Commit once</button><button data-testid="runtime-next">Must not run</button><script>window.__runtimeCounts={input:0,change:0,commit:0,next:0};document.querySelector("select").addEventListener("input",()=>window.__runtimeCounts.input++);document.querySelector("select").addEventListener("change",()=>window.__runtimeCounts.change++);document.querySelector("[data-testid=runtime-commit]").onclick=()=>window.__runtimeCounts.commit++;document.querySelector("[data-testid=runtime-next]").onclick=()=>window.__runtimeCounts.next++;</script>'));
  adapter = new PlaywrightCdpAdapter(); server = createServer(); bridge = attachKernelBridge(server, 9222, adapter);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/kernel-ws`;
  const options = { createSocket: (address: string) => new WebSocket(address) as unknown as RpcSocket };
  rpc = new RpcClient(url, options); observer = new RpcClient(url, options); kernel = new WsKernel(url, options);
  await kernel.connect({ port });
  const target = kernel.listTargets().find(entry => entry.title === 'Independent runtime boundary');
  if (!target) throw new Error('The controlled browser target was not enumerated');
  expect(kernel.listTargets().filter(entry => entry.type === 'page')).toEqual([target]);
  await kernel.selectTarget(target.id);
  const png = await kernel.screenshot();
  const bytes = Buffer.from(String(png), 'base64');
  expect(bytes.length).toBeGreaterThan(500); expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  evidence.cases.push({ name: 'real-cdp-ws-screenshot', bytes: bytes.length, target: target.id });
}, 60_000);

afterAll(async () => {
  if (!enabled) return;
  rpc?.close(); observer?.close(); kernel?.close();
  await bridge?.close(); if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  await adapter?.disconnect().catch(() => {}); await context?.close().catch(() => {});
  evidence.finishedAt = new Date().toISOString(); mkdirSync('test/reports/runtime-boundary', { recursive: true });
  writeFileSync('test/reports/runtime-boundary/results.json', JSON.stringify(evidence, null, 2), 'utf8');
  vi.restoreAllMocks();
}, 60_000);

describe('independent real WS/JSON/CDP runtime boundary', () => {
  it.runIf(enabled)('normalizes optional select values across actual JSON and changes the exact native option once', async () => {
    const variants: Array<{ name: string; args: unknown[] }> = [
      { name: 'omitted', args: [selectLocator, ''] },
      { name: 'undefined-array-slot', args: [selectLocator, '', undefined] },
      { name: 'null', args: [selectLocator, '', null] },
      { name: 'empty-string-options', args: [selectLocator, '', ''] },
      { name: 'empty-array-options', args: [selectLocator, '', []] },
    ];
    for (const variant of variants) {
      await reset(); let error: string | undefined;
      try { await rpc.call('select', variant.args); } catch (failure) { error = String(failure); }
      const actual = await read(); evidence.cases.push({ name: `select-options-${variant.name}`, wire: JSON.stringify(variant.args), actual, error });
      if (variant.name === 'empty-string-options' || variant.name === 'empty-array-options') {
        if (error) { expect(actual).toMatchObject({ index: 1, input: 0, change: 0 }); continue; }
      } else expect(error).toBeUndefined();
      expect(actual).toMatchObject({ index: 0, value: '', label: 'Empty plan', input: 1, change: 1 });
    }
    await reset(); await kernel.select(selectLocator, 'Beta', { by: 'label' });
    const duplicateValue = await read(); expect(duplicateValue).toMatchObject({ index: 3, value: 'same', label: 'Beta', input: 1, change: 1 });
    evidence.cases.push({ name: 'select-label-duplicate-value', actual: duplicateValue });
  });

  it.runIf(enabled)('rejects missing/null/empty/array locator or option before mutating any native select', async () => {
    for (const [field, values] of [['locator', [undefined, null, '', []]], ['option', [undefined, null, []]]] as const) {
      for (const value of values) {
        await reset(); const args = field === 'locator' ? [value, 'beta-id'] : [selectLocator, value];
        await expect(rpc.call('select', args)).rejects.toThrow(); const actual = await read();
        expect(actual).toMatchObject({ index: 1, input: 0, change: 0 }); evidence.cases.push({ name: `invalid-select-${field}`, wire: JSON.stringify(args), actual });
      }
    }
    await reset(); await expect(rpc.call('select', [selectLocator, 'Beta', { by: 'unexpected' }])).rejects.toThrow(/SELECT/);
    expect(await read()).toMatchObject({ input: 0, change: 0 });
    for (const rawScript of [undefined, null, '', []]) {
      await expect(rpc.call('playback', [rawScript])).rejects.toThrow(); expect(await read()).toMatchObject({ commit: 0, next: 0 });
    }
  });

  it.runIf(enabled)('serializes errors after one actual native action, including null/undefined/empty/cyclic causes', async () => {
    const cycle = new Error('runtime cyclic cause') as Error & { cause: unknown }; cycle.cause = cycle;
    const failures = [null, undefined, '', [], new Error('commit recorded but acknowledgement failed', { cause: cycle })];
    const original = adapter.click.bind(adapter);
    for (const failure of failures) {
      await reset(); const dispatch = vi.spyOn(adapter, 'click').mockImplementation(async locator => { await original(locator); throw failure; });
      try {
        const result = await rpc.call<{ ok: boolean; failedStepId?: string; error?: string }>('playback', [actionScript, undefined, { kind: 'script' }]);
        const state = await observer.call<SessionSnapshot>('session.state'); const actual = await read();
        expect(result).toMatchObject({ ok: false, failedStepId: 'commit-once' }); expect(typeof result.error).toBe('string'); expect(result.error!.length).toBeGreaterThan(0); expect(result.error!.length).toBeLessThanOrEqual(8000);
        expect(state.run).toMatchObject({ status: 'failed', error: result.error, result }); expect(actual).toMatchObject({ commit: 1, next: 0 }); expect(dispatch).toHaveBeenCalledOnce();
        if (failure instanceof Error) { expect(result.error).toContain('runtime cyclic cause'); expect(result.error).toContain('循环'); }
        evidence.cases.push({ name: 'serialized-action-failure', thrown: failure === undefined ? 'undefined' : failure === null ? 'null' : Array.isArray(failure) ? '[]' : String(failure), result, runError: state.run?.error, actual });
      } finally { dispatch.mockRestore(); }
    }
  });

  it.runIf(enabled)('times out observation while the server run stays busy, then accepts the actual result without another action', async () => {
    await reset(); const original = adapter.click.bind(adapter); let release!: () => void;
    const dispatch = vi.spyOn(adapter, 'click').mockImplementation(async locator => { await original(locator); await new Promise<void>(resolve => { release = resolve; }); });
    try {
      const running = rpc.call('playback', [{ ...actionScript, steps: [actionScript.steps[0]] }], 200);
      const observed = running.catch(error => error); await vi.waitFor(async () => expect((await read()).commit).toBe(1));
      expect(await observed).toMatchObject({ code: 'RPC_TIMEOUT', delivery: 'unknown' });
      const active = await observer.call<SessionSnapshot>('session.state'); expect(active).toMatchObject({ mode: 'running', run: { status: 'running' } }); expect(active.run?.result).toBeUndefined();
      await expect(observer.call('playback', [actionScript])).rejects.toThrow(/SESSION_BUSY/); expect(dispatch).toHaveBeenCalledOnce();
      release(); await vi.waitFor(async () => expect(await observer.call('session.state')).toMatchObject({ mode: 'idle', run: { status: 'passed' } }));
      expect(await read()).toMatchObject({ commit: 1, next: 0 }); expect(dispatch).toHaveBeenCalledOnce();
      evidence.cases.push({ name: 'rpc-observation-timeout', actual: await read(), outcome: 'server completed once after client timeout' });
    } finally { release?.(); dispatch.mockRestore(); }
  });

  it.runIf(enabled)('closes a delivered RPC exactly once without completing the server run or resending input', async () => {
    await reset(); const original = adapter.click.bind(adapter); let release!: () => void;
    const dispatch = vi.spyOn(adapter, 'click').mockImplementation(async locator => { await original(locator); await new Promise<void>(resolve => { release = resolve; }); });
    const client = new RpcClient(url, { createSocket: address => new WebSocket(address) as unknown as RpcSocket }); let closes = 0; client.on('transport-close', () => { closes++; });
    try {
      const observed = client.call('playback', [{ ...actionScript, steps: [actionScript.steps[0]] }]).catch(error => error);
      await vi.waitFor(async () => expect((await read()).commit).toBe(1)); client.close(); client.close();
      expect(await observed).toMatchObject({ code: 'TRANSPORT_CLOSED', delivery: 'unknown' }); expect(closes).toBe(1);
      await expect(client.call('playback', [actionScript])).rejects.toMatchObject({ delivery: 'not-sent' });
      expect(await observer.call('session.state')).toMatchObject({ mode: 'running', run: { status: 'running' } });
      release(); await vi.waitFor(async () => expect(await observer.call('session.state')).toMatchObject({ mode: 'idle', run: { status: 'passed' } }));
      expect(await read()).toMatchObject({ commit: 1, next: 0 }); expect(dispatch).toHaveBeenCalledOnce(); evidence.cases.push({ name: 'delivered-rpc-close', closeEvents: closes, actual: await read() });
    } finally { release?.(); client.close(); dispatch.mockRestore(); }
  });

  it.runIf(enabled)('keeps one actual connection through optional JSON connect values and clears identity after real browser close', async () => {
    for (const option of [undefined, null, '', []]) {
      await rpc.call('connect', [option]); const state = await observer.call<SessionSnapshot & { connectedPort?: number }>('session.state');
      expect(state).toMatchObject({ connected: true, connectedPort: evidence.port }); expect(state.targets.length).toBeGreaterThan(0);
      evidence.cases.push({ name: 'optional-connect', wire: JSON.stringify([option]), connectedPort: state.connectedPort });
    }
    let last: any; const onState = (state: unknown) => { last = state; };
    observer.on('session-state', onState);
    try {
      await context!.close(); context = undefined;
      await vi.waitFor(() => { expect(last).toMatchObject({ connected: false, targets: [] }); expect(Object.hasOwn(last, 'connectedPort')).toBe(false); });
      await expect(rpc.call('playback', [actionScript])).rejects.toThrow(/CDP_NOT_CONNECTED/);
      evidence.cases.push({ name: 'actual-browser-close', state: last });
    } finally { observer.off('session-state', onState); }
  }, 60_000);

  it.runIf(enabled).each([
    { mode: 'recording', start: 'startRecording', stop: 'stopRecording' },
    { mode: 'picking', start: 'startPick', stop: 'cancelPick' },
  ])('ends $mode resources when its real CDP connection disappears', async ({ mode, start, stop }) => {
    const phase: Array<{ name: string; at: string; extra?: unknown }> = [];
    const mark = (name: string, extra?: unknown) => { phase.push({ name, at: new Date().toISOString(), extra }); };
    evidence.cases.push({ name: 'capture-mode-progress', mode, phase });
    const owned = await freshOwnedChrome(`atg-runtime-${mode}-close-`, mark);
    mark('start-rpc');
    await rpc.call(start);
    mark('start-rpc-returned');
    expect(await observer.call('session.state')).toMatchObject({ mode, connected: true });
    try {
      mark('close-context');
      await context!.close(); context = undefined;
      mark('context-closed');
      await vi.waitFor(async () => expect(await observer.call('session.state')).toMatchObject({ connected: false, targets: [] }));
      const state = await observer.call<SessionSnapshot>('session.state'); mark('disconnected-state', { connected: state.connected, mode: state.mode }); evidence.cases.push({ name: `${mode}-cdp-close`, ...owned, state });
      expect(state.mode).toBe('idle');
    } finally {
      // A red result still explicitly releases the test's own recording lease and timer.
      await rpc.call(stop).catch(() => {});
    }
  }, 60_000);

  it.runIf(enabled)('never opens an obsolete target watcher when an older version fetch resolves after a new recording starts', async () => {
    const owned = await freshOwnedChrome('atg-runtime-late-watch-');
    const watchHttp = createServer(); const watchWs = new WebSocketServer({ server: watchHttp }); const connections: string[] = [];
    watchWs.on('connection', (_socket, request) => { connections.push(request.url ?? ''); });
    await new Promise<void>(resolve => watchHttp.listen(0, '127.0.0.1', resolve));
    const watchPort = (watchHttp.address() as AddressInfo).port; const releases: Array<(url: string) => void> = [];
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input) !== `http://127.0.0.1:${owned.port}/json/version`) return originalFetch(input, init);
      return new Promise<Response>((resolve, reject) => {
        const abort = () => reject(new Error('controlled old version fetch aborted'));
        init?.signal?.addEventListener('abort', abort, { once: true });
        releases.push(address => { init?.signal?.removeEventListener('abort', abort); resolve({ ok: true, json: async () => ({ webSocketDebuggerUrl: address }) } as Response); });
      });
    });
    try {
      await rpc.call('startRecording'); await vi.waitFor(() => expect(releases).toHaveLength(1));
      await rpc.call('stopRecording'); await rpc.call('startRecording'); await vi.waitFor(() => expect(releases).toHaveLength(2));
      releases[1](`ws://127.0.0.1:${watchPort}/new-generation`);
      await vi.waitFor(() => expect(connections.filter(value => value === '/new-generation')).toHaveLength(1));
      releases[0](`ws://127.0.0.1:${watchPort}/obsolete-generation`);
      await new Promise(resolve => setTimeout(resolve, 150));
      evidence.cases.push({ name: 'late-target-watch', connections: [...connections] });
      expect(connections.filter(value => value === '/obsolete-generation')).toHaveLength(0);
    } finally {
      for (const release of releases) release(`ws://127.0.0.1:${watchPort}/cleanup-obsolete`);
      await rpc.call('stopRecording').catch(() => {}); fetchSpy.mockRestore();
      for (const client of watchWs.clients) client.terminate(); await new Promise<void>(resolve => watchWs.close(() => watchHttp.close(() => resolve())));
    }
  }, 60_000);

  it.runIf(enabled)('does not publish a delayed old drain into a fresh recording after real disconnect and explicit reconnect', async () => {
    const old = await freshOwnedChrome('atg-runtime-old-drain-');
    // Prepare the replacement before delaying a real CDP response so browser startup cannot consume the read timeout.
    const replacement = await launchOwnedChrome('atg-runtime-new-drain-');
    const originalEvaluate = PlaywrightPageTarget.prototype.evaluate;
    let heldAt = 0, releaseOld!: () => void;
    const delayed = new Promise<void>(resolve => { releaseOld = resolve; });
    let closing: Promise<void> | undefined;
    const pushed: any[] = []; const onRecording = (value: unknown) => pushed.push(value); observer.on('recording', onRecording);
    const evaluateSpy = vi.spyOn(PlaywrightPageTarget.prototype, 'evaluate').mockImplementation(async function (this: PlaywrightPageTarget, expr: string) {
      const result = await originalEvaluate.call(this, expr);
      // Hold the actual user event regardless of the polling expression, batching mode or poll number.
      if (this.id === old.target && Array.isArray(result) && result.some(event => event?.params?.value === 'obsolete-generation-value')) {
        heldAt = Date.now();
        await delayed;
      }
      return result as never;
    });
    try {
      await rpc.call('startRecording');
      await page.waitForFunction(() => (window as any).__recActive === true && (window as any).__recInstalled === true, undefined, { timeout: 5000 });
      await page.locator('[data-testid="fresh-input"]').fill('obsolete-generation-value');
      await vi.waitFor(() => expect(heldAt).toBeGreaterThan(0), { timeout: 3000 });
      closing = context!.close();
      await vi.waitFor(async () => expect(await observer.call('session.state')).toMatchObject({ connected: false, mode: 'idle', targets: [] }));
      const fresh = await attachRecordingChrome(replacement);
      await rpc.call('startRecording');
      expect(await observer.call('session.state')).toMatchObject({ connected: true, connectedPort: fresh.port, mode: 'recording' });
      const delayMs = Date.now() - heldAt;
      releaseOld();
      await page.waitForFunction(() => (window as any).__recActive === true && (window as any).__recInstalled === true, undefined, { timeout: 5000 });
      await page.locator('[data-testid="fresh-input"]').fill('fresh-generation-value');
      await vi.waitFor(() => expect(pushed.some(event => event.target === fresh.target && event.params?.value === 'fresh-generation-value')).toBe(true), { timeout: 3000 });
      const history = await rpc.call<any[]>('stopRecording');
      evidence.cases.push({ name: 'late-old-drain', oldTarget: old.target, freshTarget: fresh.target, delayMs, pushed, history });
      expect(pushed.some(event => event.params?.value === 'obsolete-generation-value')).toBe(false);
      expect(history.some(event => event.params?.value === 'obsolete-generation-value')).toBe(false);
      expect(history.some(event => event.target === fresh.target && event.params?.value === 'fresh-generation-value')).toBe(true);
    } finally {
      releaseOld(); await rpc.call('stopRecording').catch(() => {}); observer.off('recording', onRecording); evaluateSpy.mockRestore();
      if (context !== replacement.context) await replacement.context.close();
      await closing;
    }
  }, 90_000);

  it.runIf(enabled)('retains an already delivered recording prefix after actual CDP loss and allows explicit reconnect', async () => {
    const phase: { name: string; at: string; extra?: unknown }[] = []; const mark = (name: string, extra?: unknown) => { phase.push({ name, at: new Date().toISOString(), extra }); };
    evidence.cases.push({ name: 'prefix-progress', phase }); mark('start');
    const owned = await freshOwnedChrome('atg-runtime-prefix-close-');
    mark('owned-ready', owned);
    const received: unknown[] = [], observed: unknown[] = [];
    const previews: { id: unknown; phase: string; events: unknown[] }[] = [];
    const receive = (event: unknown) => { received.push(event); };
    const observe = (event: unknown) => { observed.push(event); };
    const preview = (value: unknown) => { previews.push(value as typeof previews[number]); };
    rpc.on('recording', receive);
    observer.on('recording', observe);
    observer.on('recording-preview', preview);
    const fill = (target: string, value: string) => ({
      type: 'fill', target, locator: { testId: 'fresh-input' }, params: { value },
    });
    let recording = false;
    try {
      await rpc.call('startRecording');
      recording = true;
      mark('recording-rpc-returned');
      // This readiness check only avoids racing listener installation; the oracle is the real pushed user event.
      await page.waitForFunction(() => (window as any).__recActive === true && (window as any).__recInstalled === true, undefined, { timeout: 5000 });
      mark('listener-ready');
      await page.locator('[data-testid="fresh-input"]').fill('retained-prefix-value');
      const prefix = fill(owned.target, 'retained-prefix-value');
      await vi.waitFor(() => {
        expect(received).toMatchObject([prefix]);
        expect(observed).toEqual(received);
      }, { timeout: 3000 });
      const first = previews[0]?.id;
      expect(first).toBeDefined();
      expect(previews).toEqual([{ id: first, phase: 'live', events: [] }]);
      const acceptedPrefix = structuredClone(received);
      mark('prefix-received', acceptedPrefix);
      await context!.close(); context = undefined;
      mark('context-closed');
      await vi.waitFor(async () => expect(await observer.call('session.state')).toMatchObject({ connected: false, mode: 'idle', targets: [] }));
      recording = false;
      await expect(rpc.call('stopRecording')).rejects.toThrow(/^RECORDING_INCOMPLETE\b/);
      await observer.call('session.state');
      expect(received).toEqual(acceptedPrefix);
      expect(observed).toEqual(acceptedPrefix);
      const interrupted = [{ id: first, phase: 'live', events: [] }, { id: first, phase: 'interrupted', events: [] }];
      expect(previews).toEqual(interrupted);
      mark('interrupted', structuredClone(previews));
      const replacement = await freshOwnedChrome('atg-runtime-prefix-reconnect-', mark);
      mark('reconnected', replacement);
      const state = await observer.call('session.state'); expect(state).toMatchObject({ connected: true, connectedPort: replacement.port, mode: 'idle' });
      await rpc.call('startRecording');
      recording = true;
      await page.waitForFunction(() => (window as any).__recActive === true && (window as any).__recInstalled === true, undefined, { timeout: 5000 });
      await page.locator('[data-testid="fresh-input"]').fill('new-round-only');
      const fresh = fill(replacement.target, 'new-round-only');
      await vi.waitFor(() => expect(received).toMatchObject([...acceptedPrefix, fresh]), { timeout: 3000 });
      const history = await rpc.call<unknown[]>('stopRecording');
      recording = false;
      expect(history).toMatchObject([fresh]);
      expect(await observer.call('session.state')).toMatchObject({ connected: true, connectedPort: replacement.port, mode: 'idle' });
      expect(received).toEqual([...acceptedPrefix, ...history]);
      expect(observed).toEqual(received);
      const second = previews[2]?.id;
      expect(second).toBeDefined();
      expect(second).not.toEqual(first);
      expect(previews).toEqual([...interrupted, { id: second, phase: 'live', events: [] }, { id: second, phase: 'complete', events: history }]);
      evidence.cases.push({ name: 'retained-prefix-after-cdp-close', acceptedPrefix, history, previews, replacementPort: replacement.port, state });
    } finally {
      rpc.off('recording', receive);
      observer.off('recording', observe);
      observer.off('recording-preview', preview);
      if (recording) await rpc.call('stopRecording').catch(() => {});
    }
  }, 90_000);
});
