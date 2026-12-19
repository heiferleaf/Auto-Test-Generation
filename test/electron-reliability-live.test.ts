// Real browser -> workbench WS -> owned Electron. This is deliberately opt-in and never probes ports.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { ScriptEditor } from '../src/editor/editor';
import type { Script } from '../src/types/step';
import { createRequire } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from 'node:http';
import WebSocket from 'ws';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { SessionSnapshot } from '../src/session/shared-state';

const LIVE = process.env.ELECTRON_RELIABILITY_LIVE === '1';
const live = LIVE ? describe : describe.skip;
const port = Number(process.env.RELIABILITY_CDP_PORT);
const uiUrl = process.env.RELIABILITY_UI_URL;
const reportDir = new URL('./reports/electron-reliability/', import.meta.url);
const evidence: Record<string, unknown> = {};
let electron: Browser;
let browser: Browser;
let target: Page;
let fixtureAttached = false;
let ui: Page;
let adapter: PlaywrightCdpAdapter;
let observer: RpcClient;
let setupComplete = false;

// These identities come from the launcher of the delegated processes, not from the endpoint under test.
const ownedSession = process.env.RELIABILITY_SESSION_ID;
const ownedBrowserPid = Number(process.env.RELIABILITY_BROWSER_PID);
async function requireFreshSession(connected: boolean) {
  const state = await observer.call<SessionSnapshot>('session.state');
  if (state.sessionId !== ownedSession) throw new Error('Unexpected workbench session');
  if (state.mode !== 'idle' || state.script !== undefined || state.run !== undefined) {
    throw new Error('Requires a fresh workbench with no existing draft or run');
  }
  if ((connected && !state.connected) || (state.connected && state.connectedPort !== port)) {
    throw new Error('Unexpected workbench target connection');
  }
  return state;
}

beforeAll(async () => {
  if (!LIVE) return;
  if (!Number.isInteger(port) || port <= 0 || !uiUrl) throw new Error('Provide an owned target port and workbench URL explicitly');
  if (!ownedSession || !Number.isSafeInteger(ownedBrowserPid) || ownedBrowserPid < 1) {
    throw new Error('Provide RELIABILITY_SESSION_ID and RELIABILITY_BROWSER_PID from the owned launch');
  }
  const address = new URL(uiUrl);
  if (port > 65535 || address.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname)
      || !['/', '/index.html'].includes(address.pathname) || address.username || address.password
      || address.searchParams.get('cdp') !== String(port) || address.searchParams.get('demo') === '1') {
    throw new Error('Requires a loopback workbench URL for the explicitly owned CDP port');
  }
  const ws = new URL('/kernel-ws', address); ws.protocol = 'ws:';
  observer = new RpcClient(ws.href, { createSocket: url => new WebSocket(url) as unknown as RpcSocket, connectTimeoutMs: 5000, requestTimeoutMs: 5000 });
  await requireFreshSession(false);
  electron = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const identity = await electron.newBrowserCDPSession();
  try {
    const info = await identity.send('SystemInfo.getProcessInfo');
    const pid = info.processInfo.find(process => process.type === 'browser')?.id;
    if (pid !== ownedBrowserPid) throw new Error('Unexpected target browser PID');
  } finally { await identity.detach(); }
  await mkdir(reportDir, { recursive: true });
  adapter = new PlaywrightCdpAdapter();
  await adapter.connect({ port });
  const targets = adapter.listTargets();
  evidence.targets = [];
  for (const item of targets) {
    adapter.selectTarget(item.id);
    const nodes = await adapter.snapshot();
    (evidence.targets as unknown[]).push({ ...item, snapshotNodes: nodes.length });
  }
  const main = targets.find(item => item.type === 'page');
  if (!main) throw new Error('No page target');
  adapter.selectTarget(main.id);
  evidence.mainTarget = main.id;
  const matches: Page[] = [];
  for (const context of electron.contexts()) {
    for (const page of context.pages()) {
      const identity = await context.newCDPSession(page);
      try {
        if ((await identity.send('Target.getTargetInfo')).targetInfo.targetId === main.id) matches.push(page);
      } finally { await identity.detach(); }
    }
  }
  expect(matches, 'must bind the fixture to the exact window observed by the adapter').toHaveLength(1);
  target = matches[0];
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  ui = await browser.newPage({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  evidence.browserErrors = [];
  ui.on('pageerror', error => (evidence.browserErrors as string[]).push(error.message));
  ui.on('console', message => { if (message.type() === 'warning' || message.type() === 'error') (evidence.browserErrors as string[]).push(message.text().slice(0, 500)); });
  await requireFreshSession(false);
  await ui.goto(uiUrl);
  await ui.waitForFunction(() => document.querySelector<HTMLButtonElement>('[data-action="toggle-record"]')?.disabled === false);
  const state = await requireFreshSession(true);
  expect(state.targets.some(entry => entry.id === main.id && entry.type === 'page')).toBe(true);
  expect(await ui.locator('[data-cfg-node]').count(), 'refuse to replace a workbench draft').toBe(0);
  await target.evaluate(() => {
    if (document.getElementById('atg-contract-fixture')) throw new Error('Fixture already exists');
    const fixture = document.createElement('section');
    fixture.id = 'atg-contract-fixture';
    fixture.style.cssText = 'position:fixed;top:70px;left:50px;z-index:2147483647;background:white;color:black;padding:20px;width:450px;';
    // VS Code enforces Trusted Types; use DOM construction without changing its security policy.
    const input = document.createElement('input'); input.dataset.testid = 'atg-input'; input.setAttribute('aria-label', 'Contract input');
    const button = document.createElement('button'); button.type = 'button'; button.dataset.testid = 'atg-submit'; button.textContent = 'Contract action';
    const count = document.createElement('p'); count.dataset.testid = 'atg-count'; count.dataset.count = '0'; count.textContent = 'count=0';
    const scope = document.createElement('div'); scope.dataset.testid = 'atg-scope'; scope.textContent = 'pending';
    const shadowHost = document.createElement('div'); shadowHost.id = 'atg-shadow';
    fixture.append(input, button, count, scope, shadowHost);
    const root = fixture.querySelector('#atg-shadow')!.attachShadow({ mode: 'open' });
    const shadowButton = document.createElement('button'); shadowButton.type = 'button'; shadowButton.dataset.testid = 'atg-shadow-button'; shadowButton.textContent = 'Shadow action'; root.append(shadowButton);
    fixture.querySelector('[data-testid="atg-submit"]')!.addEventListener('click', () => {
      const count = fixture.querySelector<HTMLElement>('[data-testid="atg-count"]')!;
      const n = Number(count.dataset.count) + 1;
      count.dataset.count = String(n); count.textContent = `count=${n}`;
      setTimeout(() => {
        fixture.querySelector('[data-testid="atg-scope"]')!.textContent = `complete ${n}`;
        if (!fixture.querySelector('[data-testid="atg-ready"]')) {
          const ready = document.createElement('span'); ready.dataset.testid = 'atg-ready'; ready.textContent = 'Asynchronous ready'; fixture.append(ready);
        }
      }, 300);
    });
    document.body.append(fixture);
  });
  fixtureAttached = true;
  evidence.runtime = await adapter.eval('({ userAgent: navigator.userAgent, title: document.title })');
  setupComplete = true;
}, 60_000);

afterAll(async () => {
  if (!LIVE) return;
  try {
    if (setupComplete && !ui.isClosed()) {
      evidence.finalWorkbench = await ui.evaluate(() => ({
        scene: document.querySelector('[data-stage]')?.getAttribute('data-failure-capture'),
        sceneNotice: document.querySelector('[data-scene-notice]')?.textContent,
        notice: document.querySelector('[data-run-notice]')?.textContent,
        imageLength: document.querySelector('[data-stage] img')?.getAttribute('src')?.length,
        runningDisabled: (document.querySelector('[data-action="run-all"]') as HTMLButtonElement)?.disabled,
      }));
      await ui.screenshot({ path: fileURLToPath(new URL('workbench-last.png', reportDir)), fullPage: true });
      await writeFile(new URL('evidence.json', reportDir), JSON.stringify(evidence, null, 2));
    }
  } finally {
    try {
      if (fixtureAttached) await target.evaluate(() => document.getElementById('atg-contract-fixture')?.remove());
    } finally {
      observer?.close();
      const closed = await Promise.allSettled([browser?.close(), adapter?.disconnect(), electron?.close()]);
      for (const result of closed) if (result.status === 'rejected') throw result.reason;
    }
  }
});

async function exportScript(): Promise<Script> {
  const download = ui.waitForEvent('download');
  await ui.locator('[data-action="export"]').click();
  const path = await (await download).path();
  if (!path) throw new Error('No exported script');
  return ScriptEditor.load(await readFile(path, 'utf8'));
}

async function importScript(script: Script): Promise<void> {
  await ui.locator('[data-import-file]').setInputFiles({ name: 'controlled-script.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(script)) });
  await ui.locator(`[data-cfg-node="${script.steps.at(-1)!.id}"]`).waitFor();
}

live('Electron reliability contract through real workbench controls', () => {
  let beganInEmptySession = false;
  beforeEach(async () => {
    if (beganInEmptySession) return;
    await requireFreshSession(true);
    expect(await ui.locator('[data-cfg-node]').count(), 'refuse to append to an existing draft').toBe(0);
    beganInEmptySession = true;
  });

  it('records two independent clicks, exports, replays real waits, then stops after one failed action', async () => {
    await ui.locator('[data-action="toggle-record"]').click();
    await target.waitForFunction(() => (window as any).__recActive && (window as any).__recInstalled);
    await target.getByTestId('atg-input').fill('real recorded value');
    await target.getByTestId('atg-submit').click();
    await target.getByTestId('atg-submit').click();
    await ui.waitForFunction(() => document.querySelectorAll('[data-cfg-node]').length === 3);
    await ui.locator('[data-action="toggle-record"]').click();
    await ui.locator('[data-recording="false"]').waitFor();
    const recorded = await exportScript();
    expect(recorded.steps.map(step => step.type)).toEqual(['fill', 'click', 'click']);
    expect(recorded.steps[0].params?.value).toBe('real recorded value');
    expect(recorded.steps.every(step => step.target === evidence.mainTarget)).toBe(true);
    await ui.waitForFunction(() => {
      const image = document.querySelector('[data-stage] img') as HTMLImageElement;
      return image?.complete && image.naturalWidth > 0;
    });
    expect(Object.values(recorded.shots ?? {}).some(shot => String(shot).length > 1000)).toBe(true);
    evidence.recordedTypes = recorded.steps.map(step => step.type);
    const main = String(evidence.mainTarget);
    const script: Script = { ...recorded, steps: [...recorded.steps, ...[
      { id: 'ready-element', assertion: { kind: 'exists' as const, locator: { css: '[data-testid="atg-ready"]' } } },
      { id: 'ready-page-text', assertion: { kind: 'textContains' as const, value: 'Asynchronous ready' } },
      { id: 'ready-scoped-text', assertion: { kind: 'textContains' as const, locator: { css: '[data-testid="atg-scope"]' }, value: 'complete 2' } },
    ].map(item => ({ id: item.id, type: 'waitUntil' as const, source: 'agent' as const, target: main, params: { timeoutMs: 5000, assertion: item.assertion } }))] };
    await importScript(script);
    await target.evaluate(() => {
      const count = document.querySelector<HTMLElement>('[data-testid="atg-count"]')!;
      count.dataset.count = '0'; count.textContent = 'count=0';
      document.querySelector('[data-testid="atg-scope"]')!.textContent = 'pending';
      document.querySelector('[data-testid="atg-ready"]')?.remove();
      (document.querySelector('[data-testid="atg-input"]') as HTMLInputElement).value = '';
    });
    await ui.locator('[data-action="run-all"]').click();
    expect(await ui.locator('[data-action="run-all"]').isDisabled()).toBe(true);
    await ui.locator('[data-action="run-all"]').evaluate((button: HTMLButtonElement) => button.click());
    await ui.locator('[data-cfg-node="ready-scoped-text"][data-cfg-status="pass"]').waitFor();
    expect(await target.getByTestId('atg-count').getAttribute('data-count')).toBe('2');
    expect(await target.getByTestId('atg-input').inputValue()).toBe('real recorded value');
    expect(await adapter.query({ xpath: '//*[@id="atg-deliberately-missing"]' })).toBeNull();
    expect(await adapter.query({ role: 'button', name: 'Shadow action' })).toMatchObject({ visible: true });
    await ui.screenshot({ path: fileURLToPath(new URL('workbench-pass.png', reportDir)), fullPage: true });
    evidence.replayedCount = 2;
    evidence.actualWaits = ['element', 'page-text', 'scoped-text'];

    const failed: Script = { ...script, steps: [
      { ...recorded.steps[1], id: 'fail-after-one-click', expect: { kind: 'textContains', locator: { testId: 'atg-count' }, value: 'impossible postcondition' } },
      { ...recorded.steps[2], id: 'must-not-run' },
    ] };
    await importScript(failed);
    await ui.locator('[data-action="run-all"]').click();
    await ui.locator('[data-cfg-node="fail-after-one-click"][data-cfg-status="fail"]').waitFor();
    await ui.locator('[data-stage][data-failure-capture="ready"]').waitFor();
    await ui.locator('[data-highlight-step="fail-after-one-click"].is-fail').waitFor();
    await ui.waitForFunction(() => {
      const image = document.querySelector('[data-stage] img') as HTMLImageElement;
      return image?.complete && image.naturalWidth > 0;
    });
    expect(await target.getByTestId('atg-count').getAttribute('data-count')).toBe('3');
    expect(await ui.locator('[data-cfg-node="must-not-run"]').getAttribute('data-cfg-status')).toBe('pending');
    expect(await ui.locator('[data-run-notice]').textContent()).toContain('运行中断');
    evidence.failedActionIncrement = 1;
    evidence.failureScene = 'fresh screenshot and red frame';
    evidence.duplicateRunClick = 'disabled; actual action count remains two';
    await ui.screenshot({ path: fileURLToPath(new URL('workbench-fail.png', reportDir)), fullPage: true });
    await writeFile(new URL('script.json', reportDir), JSON.stringify(script, null, 2));
  }, 60_000);

  it('invalid late steps cause no clicks, and a failed explicit connection preserves the real target', async () => {
    const before = await target.getByTestId('atg-count').getAttribute('data-count');
    await importScript({ schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps: [
      { id: 'would-submit', type: 'click', source: 'agent', target: String(evidence.mainTarget), locator: { testId: 'atg-submit' } },
      { id: 'unfinished-wait', type: 'waitUntil', source: 'manual', params: { timeoutMs: 0 } },
    ] });
    await ui.locator('[data-action="run-all"]').click();
    await ui.waitForFunction(() => document.querySelector('[data-run-notice]')?.textContent?.includes('assertion'));
    expect(await target.getByTestId('atg-count').getAttribute('data-count')).toBe(before);
    expect(await ui.locator('[data-action="run-all"]').isDisabled()).toBe(false);
    const unavailable = createServer((_req, res) => { res.statusCode = 404; res.end('not a CDP endpoint'); });
    await new Promise<void>(resolve => unavailable.listen(0, '127.0.0.1', resolve));
    try {
      const wrongPort = (unavailable.address() as { port: number }).port;
      await expect(adapter.connect({ port: wrongPort })).rejects.toMatchObject({ code: 'CDP_CONNECT_FAILED' });
      expect((await adapter.query({ testId: 'atg-count' }) as { text: string }).text).toBe(`count=${before}`);
      expect(adapter.listTargets().some(t => t.id === evidence.mainTarget)).toBe(true);
    } finally { await new Promise<void>(resolve => unavailable.close(() => resolve())); }
    evidence.entryPreflight = { noDispatchForInvalidLateStep: true, failedExplicitConnectionPreservedOriginal: true };
    await ui.screenshot({ path: fileURLToPath(new URL('workbench-invalid.png', reportDir)), fullPage: true });
  }, 30_000);

  it('a separate stdio MCP process drives the same workbench and a refreshed browser recovers without repeating actions', async () => {
    const require = createRequire(import.meta.url);
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', pathToFileURL(require.resolve('tsx')).href, fileURLToPath(new URL('../src/mcp/main.ts', import.meta.url))], cwd: fileURLToPath(new URL('../', import.meta.url)), stderr: 'pipe' });
    let diagnostics = '';
    transport.stderr?.on('data', chunk => { diagnostics = (diagnostics + String(chunk)).slice(-4096); });
    const client = new Client({ name: 'reliability-live', version: '1' });
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const block = (result.content as Array<{ type: string; text?: string }>).find(item => item.type === 'text');
      if (result.isError) throw new Error(block?.text ?? `${name} failed`);
      return JSON.parse(block?.text ?? 'null');
    };
    try {
      await client.connect(transport);
      const uiPort = Number(new URL(uiUrl!).port);
      const started = await call('workbench.start', { port: uiPort, cdpPort: port });
      expect(new URL(started.url).port).toBe(String(uiPort));
      await call('app.connect', { port });
      const before = Number(await target.getByTestId('atg-count').getAttribute('data-count'));
      const shared: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'shared-stdio' }, steps: [
        { id: 'mcp-pause', type: 'wait', source: 'agent', params: { durationMs: 500 } },
        { id: 'mcp-submit', type: 'click', source: 'agent', target: String(evidence.mainTarget), locator: { testId: 'atg-submit' } },
        { id: 'mcp-result', type: 'waitUntil', source: 'agent', target: String(evidence.mainTarget), params: { timeoutMs: 5000, assertion: { kind: 'textContains', locator: { testId: 'atg-scope' }, value: `complete ${before + 1}` } } },
      ] };
      await call('script.open', { script: shared });
      await ui.locator('[data-cfg-node="mcp-submit"]').waitFor();
      const executing = call('actions.execute_steps', { script: shared });
      await ui.waitForFunction(() => (document.querySelector('[data-action="run-all"]') as HTMLButtonElement).disabled);
      expect(await executing).toMatchObject({ ok: true });
      await ui.locator('[data-cfg-node="mcp-result"][data-cfg-status="pass"]').waitFor();
      const refreshed = await browser.newPage(); await refreshed.goto(uiUrl!);
      await refreshed.locator('[data-cfg-node="mcp-result"][data-cfg-status="pass"]').waitFor();
      await refreshed.locator('[data-cfg-node="mcp-submit"]').click();
      await refreshed.waitForFunction(() => { const image = document.querySelector('[data-stage] img') as HTMLImageElement; return image?.complete && image.naturalWidth > 0; });
      expect(await target.getByTestId('atg-count').getAttribute('data-count')).toBe(String(before + 1));
      await refreshed.screenshot({ path: fileURLToPath(new URL('workbench-mcp.png', reportDir)), fullPage: true });
      await refreshed.close();
      evidence.stdioMcp = { sharedWorkbench: true, actualIncrement: 1, refreshRepeatedActions: 0, hydratedStepImage: true };
      const lifecyclePort = Number(process.env.RELIABILITY_LIFECYCLE_PORT ?? 5190);
      const owned = await call('workbench.start', { port: lifecyclePort });
      expect(owned.reused).toBe(false);
      const healthUrl = new URL('/health', String(owned.url).replace('localhost', '127.0.0.1')).href;
      expect(await (await fetch(healthUrl)).json()).toMatchObject({ service: 'electron-auto-test', protocol: 1 });
      expect(await call('app.list_targets', {})).toEqual([]);
      expect(await call('workbench.stop', {})).toMatchObject({ stopped: true });
      let closed = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        try { await fetch(healthUrl, { signal: AbortSignal.timeout(300) }); }
        catch { closed = true; break; }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect(closed).toBe(true);
      expect(await (await fetch(new URL('/health', uiUrl!).href)).json()).toMatchObject({ service: 'electron-auto-test' });
      evidence.ownedWorkbenchLifecycle = { started: true, stopped: true, endpointClosed: closed, reusedWorkbenchStillAlive: true };
    } finally { await client.close(); evidence.stdioDiagnostics = diagnostics; }
  }, 60_000);

  it('demo runs in a real browser without Node Buffer and displays a valid image', async () => {
    const demo = await browser.newPage();
    const errors: string[] = []; demo.on('pageerror', error => errors.push(error.message));
    await demo.goto(`${uiUrl!.split('?')[0]}?demo=1`);
    await demo.waitForFunction(() => !(document.querySelector('[data-action="toggle-record"]') as HTMLButtonElement)?.disabled);
    await demo.locator('[data-action="toggle-record"]').click();
    await demo.locator('[data-recording-banner]').waitFor();
    await demo.locator('[data-action="toggle-record"]').click();
    await demo.waitForFunction(() => {
      const image = document.querySelector('[data-stage] img') as HTMLImageElement;
      return image?.complete && image.naturalWidth > 0;
    });
    expect(errors).toEqual([]);
    evidence.demoBrowserErrors = errors;
    await demo.close();
  }, 30_000);

  it('production MCP launches and stops only its own Electron while the borrowed target stays alive', async () => {
    const require = createRequire(import.meta.url);
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', pathToFileURL(require.resolve('tsx')).href, fileURLToPath(new URL('../src/mcp/main.ts', import.meta.url))], cwd: fileURLToPath(new URL('../', import.meta.url)), stderr: 'pipe', env: process.env.ATG_LAUNCH_DEBUG ? { ATG_LAUNCH_DEBUG: process.env.ATG_LAUNCH_DEBUG } : undefined });
    const client = new Client({ name: 'launch-ownership-live', version: '1' });
    let diagnostics = ''; transport.stderr?.on('data', chunk => { diagnostics = (diagnostics + String(chunk)).slice(-8192); });
    let launchedPort: number | undefined;
    let stopped = false;
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
      const block = (response.content as Array<{ type: string; text?: string }>).find(item => item.type === 'text');
      if (response.isError) throw new Error(block?.text ?? `${name} failed`);
      return JSON.parse(block?.text ?? '{}');
    };
    try {
      await client.connect(transport);
      const unowned = await client.callTool({ name: 'target.stop', arguments: { port } });
      expect(unowned.isError).toBe(true);
      expect((await fetch(`http://127.0.0.1:${port}/json/version`)).ok).toBe(true);
      const start = Date.now();
      const launched = await call('launch-target', { name: 'vscode' });
      launchedPort = launched.port;
      expect(Number.isInteger(launchedPort)).toBe(true);
      expect(launchedPort).not.toBe(port);
      expect((await fetch(launched.jsonUrl)).ok).toBe(true);
      const launchElapsedMs = Date.now() - start;
      expect(await call('target.stop', { port: launchedPort })).toMatchObject({ stopped: true, port: launchedPort });
      stopped = true;
      let endpointClosed = false;
      try { await fetch(`http://127.0.0.1:${launchedPort}/json/version`, { signal: AbortSignal.timeout(500) }); } catch { endpointClosed = true; }
      expect(endpointClosed).toBe(true);
      expect((await fetch(`http://127.0.0.1:${port}/json/version`)).ok).toBe(true);
      evidence.targetLifecycle = { launchElapsedMs, launchedPort, endpointClosed, refusedUnownedStop: true, borrowedTargetStillAlive: true };
    } finally {
      if (launchedPort && !stopped) await call('target.stop', { port: launchedPort }).catch(() => {});
      await client.close(); evidence.launchDiagnostics = diagnostics;
    }
  }, 90_000);
});
