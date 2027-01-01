import { expect, vi } from 'vitest';
import { ScriptEditor } from '../../src/editor/editor';
import type { InteractionEvent } from '../../src/recorder/recorder';
import type { Locator, Script } from '../../src/types/step';
import type { TargetInfo, VisualRect } from '../../src/cdp/adapter';

type FixtureSurfaces = {
  targets: TargetInfo[];
  screenshot: (target: string) => string;
  locate: (target: string, locator: Locator) => VisualRect;
};

function validPickScope(args: unknown): boolean {
  if (!Array.isArray(args) || args.length !== 1) return false;
  const [scope] = args;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return false;
  const keys = Object.keys(scope);
  return keys.length > 0 && keys.every(key => {
    if (key === 'action') return ['click', 'fill', 'select', 'selectFile', 'hover'].includes(scope.action);
    return key === 'frameText' && typeof scope.frameText === 'string' &&
      /\S/.test(scope.frameText) && !/[\r\n\u2028\u2029]/.test(scope.frameText);
  });
}

/** A protocol fixture for the real app.ts -> WsKernel -> DOM path; it does not replace UiShell. */
export async function bootAppFixture(surfaces?: FixtureSurfaces) {
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
  window.history.replaceState({}, '', '/');
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const requests: Array<{ id: number; method: string; args: unknown[] }> = [];
  const sockets: FixtureSocket[] = [];
  let recordingGate: Promise<void> | undefined;
  const state = {
    observedTarget: surfaces?.targets[0]?.id ?? 'main',
    stopEvents: [] as InteractionEvent[], screenshotGate: undefined as Promise<void> | undefined,
    playbackGate: undefined as Promise<void> | undefined,
    pickGate: undefined as Promise<void | string> | undefined,
    scopedPickSupported: true,
    playbackResult: { ok: true } as { ok: boolean; failedStepId?: string; error?: string },
    screenshotBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1sAAAAASUVORK5CYII=',
  };
  class FixtureSocket {
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    constructor() { sockets.push(this); queueMicrotask(() => this.onopen?.()); }
    send(raw: string) {
      const request = JSON.parse(raw);
      requests.push(request);
      let result: unknown;
      let error: string | undefined;
      const photo = request.method === 'screenshot' || request.method === 'captureStepShot';
      const highlight = request.method === 'captureStepShot' ? request.args?.[0]?.highlight : request.args?.[0];
      if (['captureStepShot', 'locateHighlight'].includes(request.method) &&
          (request.args?.length !== 1 || !highlight || typeof highlight !== 'object' || Array.isArray(highlight) || !Object.keys(highlight).length)) {
        error = `Missing highlight locator for ${request.method}`;
      }
      else if (request.method === 'listTargets') result = surfaces?.targets ?? [{ id: 'main', type: 'page', title: 'Controlled' }];
      else if (request.method === 'script.capabilities') {
        if (!Array.isArray(request.args) || request.args.length) error = 'script.capabilities expects no arguments';
        else result = ['groupExpectation', 'readExpression', 'snapshotRegion'];
      }
      else if (request.method === 'selectTarget') state.observedTarget = request.args[0];
      else if (request.method === 'stopRecording') result = state.stopEvents;
      else if (photo) result = {
        __base64: surfaces?.screenshot(request.args[0]?.target ?? state.observedTarget) ?? state.screenshotBase64,
      };
      else if (request.method === 'playback') result = state.playbackResult;
      else if (request.method === 'locateVisual' || request.method === 'locateHighlight') result = surfaces?.locate(state.observedTarget, request.args[0]) ??
        { x: 10, y: 20, width: 80, height: 30, visible: true, inViewport: true, viewportWidth: 800, viewportHeight: 600 };
      else if (request.method === 'startPick') {
        if (!Array.isArray(request.args) || request.args.length) error = 'startPick expects no arguments';
      }
      else if (request.method === 'startScopedPick') {
        if (!state.scopedPickSupported) error = '未知方法 startScopedPick';
        else if (!validPickScope(request.args)) error = 'Invalid startScopedPick scope';
      }
      else if (!['connect', 'startRecording', 'cancelPick'].includes(request.method)) {
        error = `FixtureSocket does not implement ${request.method}`;
      }
      const response = error ? { id: request.id, ok: false, error } : { id: request.id, ok: true, result };
      const respond = () => this.onmessage?.({ data: JSON.stringify(response) });
      if (request.method === 'startRecording' && recordingGate) void recordingGate.then(respond);
      else if (photo && state.screenshotGate) void state.screenshotGate.then(respond);
      else if (request.method === 'playback' && state.playbackGate) void state.playbackGate.then(respond);
      else if (!error && ['startPick', 'startScopedPick'].includes(request.method) && state.pickGate) void state.pickGate.then(error => {
        if (error) this.onmessage?.({ data: JSON.stringify({ id: request.id, ok: false, error }) });
        else respond();
      });
      else queueMicrotask(respond);
    }
    close() {}
  }
  vi.stubGlobal('WebSocket', FixtureSocket);
  const { CfgView } = await import('../../src/ui/cfg-view');
  await import('../../src/ui/app');
  await vi.waitFor(() => {
    const button = document.querySelector('[data-action="toggle-record"]') as HTMLButtonElement;
    if (!button || button.disabled) throw new Error('real app has not reached its connected state');
  });
  const emit = (event: string, data: unknown) => sockets.forEach(socket => socket.onmessage?.({ data: JSON.stringify({ type: 'event', event, data }) }));
  const click = (action: string) => {
    const button = document.querySelector(`[data-action="${action}"]`) as HTMLButtonElement | null;
    if (!button || button.disabled) throw new Error(`user cannot click ${action}`);
    button.click();
  };
  const recordButton = () => document.querySelector<HTMLButtonElement>('[data-action="toggle-record"]')!;
  const recordingCalls = () => requests.map(r => r.method).filter(method => ['startRecording', 'stopRecording'].includes(method));
  return {
    state, requests, click,
    async startRecording(duringPreparation?: () => void) {
      const previous = recordingCalls();
      let release!: () => void;
      recordingGate = new Promise<void>(resolve => { release = resolve; });
      try {
        click('toggle-record');
        await vi.waitFor(() => expect(recordingCalls()).toEqual([...previous, 'startRecording']));
        expect(recordButton().disabled).toBe(true);
        expect(recordButton().dataset.recording).not.toBe('true');
        expect(document.body.textContent).toMatch(/准备|启动中|正在启动/);
        recordButton().click();
        duringPreparation?.();
        expect(recordingCalls()).toEqual([...previous, 'startRecording']);
      } finally {
        release();
        recordingGate = undefined;
      }
      await vi.waitFor(() => {
        expect(recordButton().dataset.recording).toBe('true');
        expect(recordButton().disabled).toBe(false);
        expect(recordButton().textContent).toMatch(/停|结束/);
      });
      expect(recordingCalls()).toEqual([...previous, 'startRecording']);
    },
    async stopRecording(events: InteractionEvent[]) {
      state.stopEvents = events;
      const previous = recordingCalls();
      click('toggle-record');
      await vi.waitFor(() => {
        expect(recordingCalls()).toEqual([...previous, 'stopRecording']);
        expect(recordButton().dataset.recording).toBe('false');
        expect(recordButton().disabled).toBe(false);
      });
    },
    recording(event: InteractionEvent) { emit('recording', event); },
    session(snapshot: unknown) { emit('session-state', snapshot); },
    progress(event: unknown) { emit('step-progress', event); },
    pick(event: unknown) { emit('pick', event); },
    disconnectTransport() { sockets.forEach(socket => socket.onclose?.({ code: 1006 })); },
    async load(script: Script) {
      // CFG labels abbreviate parameters. Observe the whole draft passed to the real renderer
      // without running it or waiting for unrelated screenshot backfills to finish.
      const update = vi.spyOn(CfgView.prototype, 'update');
      const stepIds = new Set(ScriptEditor.flatten(script).map(step => step.id));
      try {
        emit('load-script', script);
        await vi.waitFor(() => {
          expect(update).toHaveBeenLastCalledWith(script);
          const roots = document.querySelectorAll('#app [data-cfg-top][data-cfg-node]');
          expect(Array.from(roots, node => node.getAttribute('data-cfg-node'))).toEqual(script.steps.map(step => step.id));
          const visible = Array.from(document.querySelectorAll<HTMLElement>('#app [data-cfg-node]'), node => node.dataset.cfgNode!);
          expect(visible.filter(id => !stepIds.has(id))).toEqual([]);
          expect(document.querySelector('#app [data-cfg-empty]') !== null).toBe(script.steps.length === 0);
        });
      } finally {
        update.mockRestore();
      }
    },
    async runPayload(): Promise<Script> {
      const start = requests.length;
      const submitted = () => requests.slice(start).filter(r => r.method === 'playback');
      click('run-all');
      await vi.waitFor(() => {
        expect(submitted()).toHaveLength(1);
        // 部分用例故意暂扣回执，须在提交后就能观察稿件。正常运行则等按钮恢复再核对次数。
        if (!state.playbackGate) expect(document.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(false);
      });
      const runs = submitted();
      expect(runs).toHaveLength(1);
      return runs[0].args[0] as Script;
    },
  };
}
