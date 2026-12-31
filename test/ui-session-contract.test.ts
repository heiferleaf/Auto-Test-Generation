// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PNG } from 'pngjs';
import { bootAppFixture } from './helpers/boot-app-fixture';
import type { Script } from '../src/types/step';

const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps: [
  { id: 'action', type: 'click', source: 'agent', target: 'main', locator: { testId: 'submit' } },
] };
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('real app boot session boundaries', () => {
  it('rapid native run clicks dispatch once and editing/recording stay disabled until completion', async () => {
    const app = await bootAppFixture(); await app.load(script);
    let release!: () => void;
    app.state.playbackGate = new Promise<void>(resolve => { release = resolve; });
    app.click('run-all');
    (document.querySelector('[data-action="run-all"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(app.requests.some(request => request.method === 'playback')).toBe(true));
    const locked = ['run-all', 'toggle-record', 'insert', 'import', 'clear'].map(action => (document.querySelector(`[data-action="${action}"]`) as HTMLButtonElement).disabled);
    const dispatched = app.requests.filter(request => request.method === 'playback').length;
    release();
    await vi.waitFor(() => expect((document.querySelector('[data-action="run-all"]') as HTMLButtonElement).disabled).toBe(false));
    expect(dispatched).toBe(1);
    expect(locked).toEqual([true, true, true, true, true]);
  });

  it('recording disables replay rather than recording the replayed actions again', async () => {
    const app = await bootAppFixture(); await app.load(script);
    const tryRun = () => {
      const run = document.querySelector<HTMLButtonElement>('[data-action="run-all"]')!;
      expect(run.disabled).toBe(true);
      run.click();
    };
    await app.startRecording(tryRun);
    tryRun();
    await app.stopRecording([]);
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
    expect((await app.runPayload()).steps).toEqual(script.steps);
  });

  it('Run all shows the new scene and scaled red frame for the failing detail window while the host is observed and an imported image is cached', async () => {
    const host = { x: 4, y: 5, width: 12, height: 6 };
    const detail = { x: 30, y: 22, width: 24, height: 10 };
    const imageFor = (color: number, region: typeof host) => {
      const png = new PNG({ width: 80, height: 60 });
      png.data.fill(255);
      for (let y = region.y; y < region.y + region.height; y++) {
        for (let x = region.x; x < region.x + region.width; x++) png.data.writeUInt32BE(color, 4 * (y * png.width + x));
      }
      return PNG.sync.write(png).toString('base64');
    };
    const oldImage = imageFor(0x888888ff, host);
    const hostImage = imageFor(0x2233bbff, host);
    const detailImage = imageFor(0x228844ff, detail);
    let failed = false;
    const app = await bootAppFixture({
      targets: [{ id: 'main', type: 'page', title: 'Host', isMain: true }, { id: 'detail', type: 'page', title: 'Ticket detail' }],
      screenshot: target => failed && target === 'detail' ? detailImage : target === 'main' ? hostImage : oldImage,
      locate: (target, locator) => ({
        ...(target === 'detail' && locator.testId === 'submit' ? detail : host),
        visible: true, inViewport: true, viewportWidth: 80, viewportHeight: 60,
      }),
    });
    const step = { ...script.steps[0], id: 'submit-ticket', target: 'detail' };
    await app.load({ ...script, steps: [script.steps[0], step], shots: {
      action: 'data:image/png;base64,' + hostImage, 'submit-ticket': 'data:image/png;base64,' + oldImage,
    } });
    (document.querySelector('[data-cfg-node="submit-ticket"]') as HTMLElement).click();
    const displayed = () => document.querySelector<HTMLImageElement>('[data-stage] img')?.getAttribute('src');
    await vi.waitFor(() => expect(displayed()).toBe('data:image/png;base64,' + oldImage));
    (document.querySelector('[data-cfg-node="action"]') as HTMLElement).click();
    await vi.waitFor(() => expect(displayed()).toBe('data:image/png;base64,' + hostImage));
    let finishPlayback!: () => void;
    app.state.playbackGate = new Promise(resolve => { finishPlayback = resolve; });
    app.state.playbackResult = { ok: false, failedStepId: step.id };
    app.click('run-all');
    await vi.waitFor(() => expect(app.requests.some(r => r.method === 'playback')).toBe(true));
    // The observer remains on the host while the other renderer enters its failure state.
    app.state.observedTarget = 'main';
    failed = true;
    finishPlayback();
    await vi.waitFor(() => expect(displayed()).toBe('data:image/png;base64,' + detailImage));
    expect(document.querySelector('[data-cfg-node="submit-ticket"]')?.getAttribute('data-cfg-status')).toBe('fail');
    expect(document.querySelector('[data-stage]')?.getAttribute('data-preview-step')).toBe(step.id);
    const image = document.querySelector('[data-stage] img') as HTMLImageElement;
    Object.defineProperties(image, { naturalWidth: { value: 80 }, naturalHeight: { value: 60 },
      clientWidth: { value: 40 }, clientHeight: { value: 30 } });
    image.dispatchEvent(new Event('load'));
    const frame = document.querySelector<HTMLElement>('[data-highlight-step="submit-ticket"].is-fail');
    expect(frame).toBeTruthy();
    expect([frame!.style.left, frame!.style.top, frame!.style.width, frame!.style.height]).toEqual(['15px', '11px', '12px', '5px']);
  });

  it('loading a replacement script clears the previous failure and selection', async () => {
    const app = await bootAppFixture(); await app.load(script);
    app.state.playbackResult = { ok: false, failedStepId: 'action' };
    app.click('run-all');
    await vi.waitFor(() => expect(document.querySelector('[data-run-notice]')).toBeTruthy());
    await vi.waitFor(() => expect((document.querySelector('[data-action="run-all"]') as HTMLButtonElement).disabled).toBe(false));
    await app.load({ ...script, steps: [{ ...script.steps[0], id: 'new-action' }] });
    expect(document.querySelector('[data-run-notice]')).toBeNull();
    expect(document.querySelector('[data-cfg-node="new-action"]')?.getAttribute('data-cfg-status')).toBe('pending');
    expect(document.querySelector('[data-highlight].is-fail')).toBeNull();
  });

  it('a late image from the old script cannot overwrite a reused step id after import', async () => {
    const app = await bootAppFixture();
    const png = (color: string) => readFileSync(`test/fixtures/independent-png/${color}-2x1-stored.png`).toString('base64');
    app.state.screenshotBase64 = png('red');
    const imported = 'data:image/png;base64,' + png('blue');
    const displayed = () => document.querySelector('[data-stage][data-preview-step="action"] img')?.getAttribute('src');
    let release!: () => void;
    app.state.screenshotGate = new Promise<void>(resolve => { release = resolve; });
    try {
      await app.load(script);
      await vi.waitFor(() => expect(app.requests.filter(r => r.method === 'captureStepShot').map(r => r.args))
        .toEqual([[{ target: 'main', highlight: { testId: 'submit' } }]]));
      app.state.screenshotGate = undefined;
      await app.load({ ...script, shots: { action: imported } });
      (document.querySelector('[data-cfg-node="action"]') as HTMLElement).click();
      await vi.waitFor(() => expect(displayed()).toBe(imported));
    } finally { release(); }
    await setImmediate();
    expect(displayed()).toBe(imported);
    expect(app.requests.filter(r => r.method === 'screenshot')).toEqual([]);
    expect(app.requests.filter(r => r.method === 'captureStepShot')).toHaveLength(1);
    // The selected image could stay cached even if the draft was overwritten by the late response.
    const files: Blob[] = [];
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL(blob: Blob) { files.push(blob); return 'blob:session'; }
      static revokeObjectURL() {}
    });
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    app.click('export');
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
    expect(files).toHaveLength(1);
    const reader = new FileReader();
    const json = await new Promise<string>((resolve, reject) => {
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(files[0]);
    });
    const saved: Script = JSON.parse(json);
    expect(saved.steps).toEqual(script.steps);
    expect(saved.shots).toEqual({ action: imported });
  });

  it('a valid step id containing CSS punctuation still receives its real failure scene', async () => {
    const app = await bootAppFixture();
    const id = 'action"\\]';
    await app.load({ ...script, steps: [{ ...script.steps[0], id }] });
    app.state.playbackResult = { ok: false, failedStepId: id };
    app.click('run-all');
    await vi.waitFor(() => expect(document.querySelector('[data-stage]')?.getAttribute('data-preview-step')).toBe(id));
    expect(document.querySelector('[data-highlight]')?.getAttribute('data-highlight-step')).toBe(id);
    expect(document.querySelector('[data-run-notice]')?.textContent).not.toContain('SyntaxError');
  });
});
