import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromium, type Browser, type Page } from 'playwright';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// This suite may only attach to the explicitly delegated isolated Electron and UI.
const live = process.env.INDEPENDENT_ELECTRON_LIVE === '1';
const delegatedPort = Number(process.env.INDEPENDENT_CDP_PORT);
const delegatedUrl = process.env.INDEPENDENT_UI_URL ?? '';
const reportDir = new URL('./reports/', import.meta.url);
const prefix = `independent-recording-${randomUUID()}`;
let browser: Browser | undefined;
let electron: Browser | undefined;
let target: Page | undefined;
let ui: Page | undefined;
let socket: WebSocket | undefined;
let nextId = 1;
const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();

async function rpc(method: string, ...args: unknown[]): Promise<any> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Read-only ${method} observation timed out`)); }, 10_000);
    pending.set(id, { resolve, reject, timer });
    socket!.send(JSON.stringify({ id, method, args }));
  });
}

beforeAll(async () => {
  if (!live) return;
  const executablePath = process.env.INDEPENDENT_CHROME_EXE;
  if (!executablePath || !existsSync(executablePath)) throw new Error('Set INDEPENDENT_CHROME_EXE explicitly');
  if (!Number.isInteger(delegatedPort) || delegatedPort < 1 || delegatedPort > 65535 || !delegatedUrl) throw new Error('Set the explicitly delegated CDP port and UI URL');
  const manifestPath = process.env.INDEPENDENT_OWNED_MANIFEST;
  if (!manifestPath) throw new Error('Set INDEPENDENT_OWNED_MANIFEST from the delegated owned-process record');
  const owned = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (owned.port !== delegatedPort || !Number.isInteger(owned.codePid) || !Number.isInteger(owned.ownerPid) || !owned.profile || !owned.url) throw new Error('Delegated owned-process record is incomplete or identifies another port');
  const address = new URL(delegatedUrl); const ownedAddress = new URL(owned.url);
  const normalizedOrigin = (url: URL) => `${url.protocol}//${url.hostname === 'localhost' ? '127.0.0.1' : url.hostname}:${url.port || '80'}`;
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname) || address.protocol !== 'http:' || normalizedOrigin(address) !== normalizedOrigin(ownedAddress) || address.pathname !== ownedAddress.pathname || address.searchParams.get('cdp') !== String(owned.port) || address.searchParams.get('live') !== '1') throw new Error('Delegated UI URL does not match the owned-process record and port');
  await mkdir(reportDir, { recursive: true });
  const bridgeAddress = new URL('/kernel-ws', delegatedUrl); bridgeAddress.protocol = 'ws:';
  socket = new WebSocket(bridgeAddress);
  socket.on('message', message => {
    const data = JSON.parse(message.toString());
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id); clearTimeout(request.timer);
    data.ok ? request.resolve(data.result) : request.reject(new Error(data.error));
  });
  await new Promise<void>((resolve, reject) => { socket!.once('open', resolve); socket!.once('error', reject); });
  // Check the bridge before opening the UI. Its normal boot connects to the port in its URL.
  const before = await rpc('session.state');
  if (before.mode !== 'idle' || (before.connected && before.connectedPort !== delegatedPort)) {
    throw new Error('Delegated workbench is busy or connected to another port');
  }
  electron = await chromium.connectOverCDP(`http://127.0.0.1:${delegatedPort}`);
  const browserSession = await electron.newBrowserCDPSession();
  let actualBrowserPid: number | undefined;
  try {
    const processes = await browserSession.send('SystemInfo.getProcessInfo');
    actualBrowserPid = processes.processInfo.find(entry => entry.type === 'browser')?.id;
    expect(actualBrowserPid).toBe(owned.codePid);
  } finally {
    await browserSession.detach();
  }
  browser = await chromium.launch({ executablePath, headless: true });
  ui = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  await ui.goto(delegatedUrl);
  await ui.locator('[data-action="toggle-record"]').waitFor();
  await vi.waitFor(async () => expect((await rpc('session.state')).connected).toBe(true), { timeout: 15_000 });
  const state = await rpc('session.state');
  expect(state.connectedPort).toBe(delegatedPort);
  expect(state.mode).toBe('idle');
  expect(state.sessionId).toBe(before.sessionId);
  await writeFile(new URL('recording-acceptance-owned-target.json', reportDir), JSON.stringify({ delegatedPort, delegatedUrl, owned, actualBrowserPid }, null, 2));
  const targets = await rpc('listTargets');
  const observations: unknown[] = [];
  for (const entry of targets) {
    await rpc('selectTarget', entry.id);
    observations.push({ target: entry, nodes: await rpc('snapshot') });
  }
  await writeFile(new URL('recording-acceptance-preflight.json', reportDir), JSON.stringify({ state, observations }, null, 2));
  // Keep the borrowed Electron alive. Closing the owned Chrome does not close this connection's application.
  for (const candidate of electron.contexts().flatMap(context => context.pages())) {
    const session = await candidate.context().newCDPSession(candidate);
    const targetId = await session.send('Target.getTargetInfo')
      .then(reply => reply.targetInfo.targetId).finally(() => session.detach());
    if (targets.some((entry: any) => entry.type === 'page' && entry.id === targetId)) {
      target = candidate;
      // Enumeration inspected every context; restore the known fixture page before observing it.
      await rpc('selectTarget', targetId);
      const selector = ui.locator('[data-target-select]');
      if (await selector.count()) await selector.selectOption(targetId);
      break;
    }
  }
  if (!target) throw new Error('Delegated page target not found');
}, 40_000);

afterAll(async () => {
  // Closing this test's UI socket releases a recording only when the bridge still names it as owner.
  try {
    await browser?.close();
    if (target) await target.evaluate(id => document.getElementById(id)?.remove(), prefix).catch(() => {});
  } finally {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('Acceptance client closed')); }
    pending.clear(); socket?.close();
    // For a connectOverCDP handle, Playwright closes only this client's connection.
    await electron?.close();
  }
});

describe('independent delegated Electron recording acceptance', () => {
  it.runIf(live)('reports the actual delegated CDP port', async () => {
    expect((await rpc('session.state')).connectedPort).toBe(delegatedPort);
  });

  it.runIf(live)('records exact text/select/submission, edits through UI, exports/imports and replays one activation', async () => {
    const t = target!; const workbench = ui!;
    await t.evaluate(id => {
      const fixture = document.createElement('section'); fixture.id = id;
      fixture.style.cssText = 'position:fixed;left:20px;top:80px;width:720px;padding:18px;background:white;color:black;z-index:2147483000;font:16px sans-serif';
      // Build nodes with DOM APIs because VS Code enforces Trusted Types for innerHTML.
      const form = document.createElement('form'); form.id = `${id}-form`; fixture.append(form);
      const heading = document.createElement('h2'); heading.textContent = 'Independent recording acceptance'; form.append(heading);
      const add = (tag: string, name: string, testId: string) => {
        const element = document.createElement(tag); element.setAttribute('aria-label', name); element.setAttribute('data-testid', `${id}-${testId}`); form.append(element); return element;
      };
      (add('input', 'Acceptance clear', 'clear') as HTMLInputElement).value = 'x'.repeat(100); form.append(document.createElement('br'));
      (add('input', 'Acceptance spaces', 'spaces') as HTMLInputElement).value = 'seed'; form.append(document.createElement('br'));
      const rich = add('div', 'Acceptance rich', 'rich'); rich.setAttribute('role', 'textbox'); rich.contentEditable = 'true'; rich.textContent = 'rich seed';
      const select = add('select', 'Acceptance plan', 'plan');
      for (const [value, label] of [['', 'Choose plan'], ['premium-id', 'Premium label'], ['Premium label', 'Collision label']]) {
        const option = document.createElement('option'); option.value = value; option.textContent = label; select.append(option);
      }
      const save = add('button', 'Acceptance save', 'submit') as HTMLButtonElement; save.type = 'submit'; save.textContent = 'Acceptance save';
      const output = document.createElement('output'); output.id = `${id}-result`; output.textContent = '0'; form.append(output);
      document.body.append(fixture);
      const counts = { input: 0, change: 0, submit: 0 };
      (fixture as any).counts = counts;
      fixture.querySelector('select')!.addEventListener('input', () => counts.input++);
      fixture.querySelector('select')!.addEventListener('change', () => counts.change++);
      fixture.querySelector('form')!.addEventListener('submit', event => { event.preventDefault(); counts.submit++; fixture.querySelector('output')!.textContent = String(counts.submit); });
    }, prefix);
    const observed = await rpc('snapshot');
    await writeFile(new URL('recording-acceptance-fixture-snapshot.json', reportDir), JSON.stringify(observed, null, 2));
    expect(JSON.stringify(observed)).toContain('Acceptance save');
    const empty = { schema: 'electron-auto-test/step/v1', app: { name: 'Independent controlled Code' }, steps: [] };
    await workbench.locator('[data-import-file]').setInputFiles({ name: 'controlled-empty.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(empty)) });
    await vi.waitFor(async () => expect(await workbench.locator('[data-cfg-node]').count()).toBe(0));
    await workbench.locator('[data-action="toggle-record"]').click();
    await vi.waitFor(async () => expect((await rpc('session.state')).mode).toBe('recording'));
    await t.getByTestId(`${prefix}-clear`).fill('');
    await t.getByTestId(`${prefix}-spaces`).fill(' \t  ');
    await t.getByTestId(`${prefix}-rich`).fill('  富文本保留  ');
    // Chromium contenteditable converts edge spaces to NBSP. Preserve the user's actual final DOM text.
    const richFinal = await t.getByTestId(`${prefix}-rich`).textContent();
    await t.getByTestId(`${prefix}-plan`).selectOption('premium-id');
    await t.getByTestId(`${prefix}-submit`).click();
    await workbench.locator('[data-action="toggle-record"]').click();
    await vi.waitFor(async () => expect((await rpc('session.state')).mode).toBe('idle'));
    const recordedDownload = workbench.waitForEvent('download');
    await workbench.locator('[data-action="export"]').click();
    const recordedPath = new URL('recording-acceptance-recorded.json', reportDir);
    await (await recordedDownload).saveAs(recordedPath.pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    const recorded = JSON.parse(await readFile(recordedPath, 'utf8'));
    const stepFor = (testId: string) => recorded.steps.find((step: any) => step.locator?.testId === `${prefix}-${testId}`);
    expect.soft(stepFor('clear')).toMatchObject({ type: 'fill', params: { value: '' } });
    expect.soft(stepFor('spaces')).toMatchObject({ type: 'fill', params: { value: ' \t  ' } });
    expect.soft(stepFor('rich')).toMatchObject({ type: 'fill', params: { value: richFinal } });
    expect.soft(recorded.steps.filter((step: any) => step.type === 'select')).toHaveLength(1);
    expect.soft(stepFor('plan')).toMatchObject({ type: 'select', params: { value: 'premium-id' } });
    expect.soft(recorded.steps.filter((step: any) => step.type === 'click' && step.locator?.testId === `${prefix}-submit`)).toHaveLength(1);
    const choose = stepFor('plan');
    expect(choose, 'native select recording must be editable').toBeDefined();
    await workbench.locator(`[data-cfg-node="${choose.id}"]`).click();
    await workbench.locator('[data-action="edit"]').click();
    await workbench.locator('[data-edit-field="params.value"]').fill('');
    await workbench.locator('[data-action="save-edit"]').click();
    const editedDownload = workbench.waitForEvent('download');
    await workbench.locator('[data-action="export"]').click();
    const editedPath = new URL('recording-acceptance-edited.json', reportDir);
    await (await editedDownload).saveAs(editedPath.pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    const edited = JSON.parse(await readFile(editedPath, 'utf8'));
    expect.soft(edited.steps.find((step: any) => step.id === choose.id).params).toEqual({ value: '' });
    await workbench.locator('[data-import-file]').setInputFiles({ name: 'controlled-edited.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(edited)) });
    await vi.waitFor(async () => expect(await workbench.locator('[data-cfg-node]').count()).toBe(edited.steps.length));
    await t.evaluate(id => {
      const fixture = document.getElementById(id)!;
      const inputs = fixture.querySelectorAll('input'); inputs[0].value = 'reset-clear'; inputs[1].value = 'reset-spaces';
      fixture.querySelector('[contenteditable]')!.textContent = 'reset-rich';
      fixture.querySelector('select')!.value = 'Premium label';
      Object.assign((fixture as any).counts, { input: 0, change: 0, submit: 0 }); fixture.querySelector('output')!.textContent = '0';
    }, prefix);
    const previousRunId = (await rpc('session.state')).run?.id;
    await workbench.locator('[data-action="run-all"]').click();
    await vi.waitFor(async () => {
      const run = (await rpc('session.state')).run;
      expect(run?.id).not.toBe(previousRunId);
      expect(run?.status).toMatch(/passed|failed|unknown/);
    }, { timeout: 30_000 });
    const state = await rpc('session.state');
    const actual = await t.evaluate(id => {
      const fixture = document.getElementById(id)!;
      return { clear: fixture.querySelectorAll('input')[0].value, spaces: fixture.querySelectorAll('input')[1].value, rich: fixture.querySelector('[contenteditable]')!.textContent, selected: fixture.querySelector('select')!.value, counts: (fixture as any).counts };
    }, prefix);
    await writeFile(new URL('recording-acceptance-live-result.json', reportDir), JSON.stringify({ run: state.run, expectedRich: richFinal, actual }, null, 2));
    await workbench.screenshot({ path: new URL('recording-acceptance-workbench.png', reportDir).pathname.replace(/^\/([A-Za-z]:)/, '$1') });
    expect.soft(state.run?.status).toBe('passed');
    expect.soft(actual).toEqual({ clear: '', spaces: ' \t  ', rich: richFinal, selected: '', counts: { input: 1, change: 1, submit: 1 } });
  }, 90_000);
});
