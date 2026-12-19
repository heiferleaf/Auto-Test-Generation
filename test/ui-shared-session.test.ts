// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bootAppFixture } from './helpers/boot-app-fixture';
import type { Script } from '../src/types/step';
import type { SessionSnapshot } from '../src/session/shared-state';

const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'shared' }, steps: [
  { id: 'submit', type: 'click', source: 'agent', target: 'main', locator: { testId: 'submit' } },
] };
const running = (): SessionSnapshot => ({ sessionId: 'session', revision: 1, connected: true, targets: [{ id: 'main', type: 'page', title: 'Controlled' }], mode: 'running', script, run: { id: 'run-1', kind: 'script', status: 'running', steps: {} } });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('real app boot follows the server-owned run', () => {
  it.each([
    { status: 'unknown', cause: 'locator.click: Timeout 4000ms exceeded.' },
    { status: 'failed', cause: 'CLICK: 未找到元素' },
  ] as const)('describes a stopped shared step with a $status outcome when selected', async ({ status, cause }) => {
    const app = await bootAppFixture();
    const state = running();
    state.script = { ...script, steps: [
      { id: 'inspect', type: 'snapshot', source: 'agent' }, ...script.steps,
    ] };
    app.session(state);
    app.session({ ...state, revision: 2, mode: 'idle', run: {
      ...state.run!, status, error: cause, steps: { inspect: 'pass', submit: 'fail' },
      result: { ok: false, failedStepId: 'submit', error: cause },
    } });
    document.querySelector<HTMLElement>('[data-cfg-node="submit"]')!.click();
    const notice = document.querySelector('[data-run-notice]')?.textContent;
    expect(notice).toMatch(/第\s*2\s*步/);
    expect(notice).toContain('submit');
    expect(notice).toContain(cause);
    if (status === 'unknown') {
      expect(notice).toMatch(/结果未确认|结果不确定/);
      expect(notice).not.toMatch(/第\s*2\s*步(?:\s*「[^」]+」)?\s*(?:执行)?失败/);
    } else {
      expect(notice).toMatch(/失败/);
      expect(notice).not.toMatch(/结果未确认|结果不确定/);
    }
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
  });

  it('clearing the local draft also clears its old failure notice and preview', async () => {
    const app = await bootAppFixture(); const state = running(); state.mode = 'idle';
    Object.assign(state.run!, { status: 'failed', result: { ok: false, failedStepId: 'submit' }, steps: { submit: 'fail' } });
    app.session(state); vi.spyOn(window, 'confirm').mockReturnValue(true);
    app.click('clear');
    expect(document.querySelectorAll('[data-cfg-node]')).toHaveLength(0);
    expect(document.querySelector('[data-run-notice]')).toBeNull();
    expect(document.querySelector('[data-stage] img')).toBeNull();
  });
  it('an observation timeout keeps the active server run locked and never resends it', async () => {
    const app = await bootAppFixture(); await app.load(script);
    app.state.playbackGate = new Promise<void>(() => {});
    vi.useFakeTimers(); app.click('run-all');
    await Promise.resolve(); await Promise.resolve();
    app.session(running());
    await vi.advanceTimersByTimeAsync(900_001);
    expect(document.querySelector('[data-run-notice]')?.textContent).toContain('未确认');
    expect((document.querySelector('[data-action="run-all"]') as HTMLButtonElement).disabled).toBe(true);
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(1);
    const done = running(); done.revision = 2; done.mode = 'idle';
    Object.assign(done.run!, { status: 'passed', result: { ok: true }, steps: { submit: 'pass' } });
    app.session(done);
    expect((document.querySelector('[data-action="run-all"]') as HTMLButtonElement).disabled).toBe(false);
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(1);
  });
  it('a pick from a nested target commits both locator and target only after explicit save', async () => {
    const app = await bootAppFixture();
    const original: Script = { ...script, steps: [{ id: 'observe', type: 'assert', source: 'manual', params: { assertion: { kind: 'visible' } } }] };
    await app.load(original);
    const blobs: Blob[] = [];
    const OriginalURL = URL;
    vi.stubGlobal('URL', class extends OriginalURL {
      static createObjectURL(blob: Blob) { blobs.push(blob); return 'blob:pick-draft'; }
      static revokeObjectURL() {}
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    (document.querySelector('[data-cfg-node="observe"]') as HTMLElement).click();
    app.click('edit'); app.click('pick');
    app.pick({ locator: { testId: 'inside-webview' }, targetId: 'nested' });
    expect(document.querySelector('[data-detail]')?.textContent).toContain('inside-webview');
    app.click('export');
    await vi.waitFor(() => expect(blobs).toHaveLength(1));
    const json = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = reject; reader.readAsText(blobs[0]);
    });
    expect(JSON.parse(json).steps).toEqual(original.steps);
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
    app.click('save-edit');
    const saved = await app.runPayload();
    expect(saved.steps[0]).toMatchObject({ target: 'nested', params: { assertion: { locator: { testId: 'inside-webview' } } } });
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(1);
  });
  it('external run loads its script, locks controls, ignores old progress, and displays server failure evidence', async () => {
    const app = await bootAppFixture(); app.session(running());
    expect(document.querySelector('[data-cfg-node="submit"]')).toBeTruthy();
    expect((document.querySelector('[data-action="run-all"]') as HTMLButtonElement).disabled).toBe(true);
    app.progress({ runId: 'older-run', stepId: 'submit', status: 'pass' });
    expect(document.querySelector('[data-cfg-node="submit"]')?.getAttribute('data-cfg-status')).toBe('pending');
    app.progress({ runId: 'run-1', stepId: 'submit', status: 'running' });
    expect(document.querySelector('[data-cfg-node="submit"]')?.getAttribute('data-cfg-status')).toBe('running');
    const end = running(); end.revision = 2; end.mode = 'idle';
    Object.assign(end.run!, { status: 'failed', result: { ok: false, failedStepId: 'submit' }, steps: { submit: 'fail' }, failure: { stepId: 'submit', pngBase64: 'SERVER_FAILURE_SCENE', rect: { x: 1, y: 2, width: 30, height: 20, visible: true, inViewport: true } } });
    app.session(end);
    expect(document.querySelector('[data-stage] img')?.getAttribute('src')).toContain('SERVER_FAILURE_SCENE');
    expect(document.querySelector('[data-highlight-step="submit"].is-fail')).toBeTruthy();
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
    expect((document.querySelector('[data-action="run-all"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it('renders a delivered completed run without requesting playback', async () => {
    const app = await bootAppFixture(); const snapshot = running(); snapshot.mode = 'idle';
    Object.assign(snapshot.run!, { status: 'passed', result: { ok: true }, steps: { submit: 'pass' } });
    app.session(snapshot);
    expect(document.querySelector('[data-cfg-node="submit"]')?.getAttribute('data-cfg-status')).toBe('pass');
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
  });

  it('transport close clears connected state and reports the unresolved run', async () => {
    const app = await bootAppFixture(); app.state.playbackGate = new Promise<void>(() => {});
    await app.load(script); app.click('run-all'); await Promise.resolve();
    app.disconnectTransport();
    await vi.waitFor(() => expect((document.querySelector('[data-action="toggle-record"]') as HTMLButtonElement).disabled).toBe(true));
    expect(document.querySelector('[data-run-notice]')?.textContent).toContain('未确认');
  });
});
