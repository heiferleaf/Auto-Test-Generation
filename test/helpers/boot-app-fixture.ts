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

/** A protocol fixture for the real app.ts -> WsKernel -> DOM path; it does not replace UiShell. */
export async function bootAppFixture(surfaces?: FixtureSurfaces) {
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
  window.history.replaceState({}, '', '/');
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const requests: Array<{ id: number; method: string; args: unknown[] }> = [];
  const sockets: FixtureSocket[] = [];
  const state = {
    observedTarget: surfaces?.targets[0]?.id ?? 'main',
    stopEvents: [] as InteractionEvent[], screenshotGate: undefined as Promise<void> | undefined,
    playbackGate: undefined as Promise<void> | undefined,
    pickGate: undefined as Promise<void | string> | undefined,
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
      if (request.method === 'listTargets') result = surfaces?.targets ?? [{ id: 'main', type: 'page', title: 'Controlled' }];
      else if (request.method === 'selectTarget') state.observedTarget = request.args[0];
      else if (request.method === 'stopRecording') result = state.stopEvents;
      else if (request.method === 'screenshot') result = {
        __base64: surfaces?.screenshot(request.args[0]?.target ?? state.observedTarget) ?? state.screenshotBase64,
      };
      else if (request.method === 'playback') result = state.playbackResult;
      else if (request.method === 'locateVisual') result = surfaces?.locate(state.observedTarget, request.args[0]) ??
        { x: 10, y: 20, width: 80, height: 30, visible: true, inViewport: true, viewportWidth: 800, viewportHeight: 600 };
      else if (!['connect', 'startRecording', 'startPick', 'cancelPick'].includes(request.method)) {
        error = `FixtureSocket does not implement ${request.method}`;
      }
      const response = error ? { id: request.id, ok: false, error } : { id: request.id, ok: true, result };
      const respond = () => this.onmessage?.({ data: JSON.stringify(response) });
      if (request.method === 'screenshot' && state.screenshotGate) void state.screenshotGate.then(respond);
      else if (request.method === 'playback' && state.playbackGate) void state.playbackGate.then(respond);
      else if (request.method === 'startPick' && state.pickGate) void state.pickGate.then(error => {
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
  return {
    state, requests, click,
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
      const previous = requests.filter(r => r.method === 'playback').length;
      click('run-all');
      await vi.waitFor(() => { if (requests.filter(r => r.method === 'playback').length <= previous) throw new Error('run not dispatched'); });
      return requests.filter(r => r.method === 'playback').at(-1)!.args[0] as Script;
    },
  };
}
