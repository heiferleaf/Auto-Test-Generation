import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { ContextFixture, gate } from './helpers/independent-default-operation-context';

const priorImage = 'data:image/png;base64,' + readFileSync(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url)).toString('base64');
const script: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: 'Operations' }, shots: { manage: priorImage },
  steps: [{ id: 'manage', type: 'click', source: 'agent', target: 'A', locator: { testId: 'manage' } }],
};
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('a camera failure still dispatches the click once and retires the old image', async () => {
  const fixture = await new ContextFixture().start();
  try {
    fixture.captureGate = { ...gate(), async wait() { throw new Error('camera unavailable'); } };
    expect(await fixture.session.playback(script)).toMatchObject({ ok: true });
    expect(fixture.counts()).toEqual({ A: 1, B: 0 });
    expect(fixture.captureGate).toBeUndefined();
    expect(fixture.shots().manage).toBeUndefined();
    const notice = fixture.session.state.run?.error;
    expect(notice).toContain('manage');
    expect(notice).toMatch(/截图|配图/);
    expect(script.shots?.manage).toBe(priorImage);
  } finally { await fixture.stop(); }
});

it('an action that fails after dispatch records the actual failure scene, without a second click', async () => {
  const fixture = await new ContextFixture().start();
  try {
    const click = fixture.adapter.click.bind(fixture.adapter);
    vi.spyOn(fixture.adapter, 'click').mockImplementation(async locator => {
      await click(locator);
      throw new Error('lost acknowledgement');
    });
    expect(await fixture.session.playback(script)).toMatchObject({ ok: false, failedStepId: 'manage' });
    expect(fixture.counts()).toEqual({ A: 1, B: 0 });
    expect(fixture.session.state.run?.failure?.pngBase64).toBe(Buffer.from('capture:A:count=1').toString('base64'));
    expect(fixture.shots().manage).not.toBe(priorImage);
    expect(fixture.shots().manage).not.toBe('data:image/png;base64,' + Buffer.from('capture:A:count=0').toString('base64'));
  } finally { await fixture.stop(); }
});

it('a failed outline cannot turn an ordinary frame into evidence of a successful click', async () => {
  const fixture = await new ContextFixture().start();
  try {
    // The camera and the control work. Only the target renderer's attempted insertion of an outline fails.
    expect(await fixture.adapter.screenshot({ target: 'A' })).toEqual(Buffer.from('capture:A:count=0'));
    const insertion = vi.spyOn(fixture.a.window.document.documentElement, 'appendChild').mockImplementation(() => {
      throw new Error('overlay insertion refused');
    });
    expect(await fixture.session.playback(script)).toMatchObject({ ok: true });
    expect(insertion).toHaveBeenCalled();
    expect(fixture.counts()).toEqual({ A: 1, B: 0 });
    expect(fixture.shots().manage).toBeUndefined();
  } finally { await fixture.stop(); }
});

it.runIf(process.env.INDEPENDENT_BROWSER_LIVE === '1')('verifies click and condition evidence on actual Chromium screenshots', async () => {
  const probe = fileURLToPath(new URL('./helpers/click-step-scene-probe.mjs', import.meta.url));
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--test', probe], { windowsHide: true, timeout: 30_000 })
    .catch((error: Error & { stdout?: string; stderr?: string }) => {
      throw new Error([error.message, error.stdout, error.stderr].filter(Boolean).join('\n'));
    });
}, 35_000);
