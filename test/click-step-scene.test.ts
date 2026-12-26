import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { ContextFixture, gate } from './helpers/independent-default-operation-context';

const priorImage = 'data:image/png;base64,' + readFileSync(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url)).toString('base64');
const script: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: 'Operations' }, shots: { manage: priorImage },
  steps: [{ id: 'manage', type: 'click', source: 'agent', target: 'A', locator: { testId: 'manage' } }],
};
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('a camera failure still dispatches the click once and retires the old image', async () => {
  const fixture = new ContextFixture();
  try {
    await fixture.start();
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
  const fixture = new ContextFixture();
  try {
    await fixture.start();
    const click = fixture.adapter.click.bind(fixture.adapter);
    const dispatch = vi.spyOn(fixture.adapter, 'click').mockImplementation(async locator => {
      await click(locator);
      throw new Error('lost acknowledgement');
    });
    const result = await fixture.session.playback(script);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(fixture.counts()).toEqual({ A: 1, B: 0 });
    expect(fixture.a.window.document.querySelector('#status').textContent).toBe('completed:A:1');
    expect(result).toMatchObject({ ok: false, failedStepId: 'manage', error: expect.stringContaining('lost acknowledgement') });
    const { run } = fixture.session.state;
    const captured = Buffer.from('capture:A:count=1').toString('base64');
    expect(['failed', 'unknown']).toContain(run?.status);
    expect(run).toMatchObject({
      result, steps: { manage: 'fail' }, error: expect.stringContaining('lost acknowledgement'),
      failure: { stepId: 'manage', target: 'A', pngBase64: captured },
    });
    for (const message of [result.error, run?.error, run?.failure?.error]) {
      expect(message ?? '').not.toMatch(/(?:派发|发送|按下|点击)前(?:停止|失败|拒绝|出错|[：:])|未(?:曾|能)?(?:派发|发送|按下|点击|执行)|before (?:dispatch|press|click)|pre[-_ ]dispatch|not dispatched/i);
    }
    // A failed step may omit its optional image. If present, only this failure scene is admissible.
    expect([undefined, captured, 'data:image/png;base64,' + captured]).toContain(fixture.shots().manage);
    expect(script.shots?.manage).toBe(priorImage);
  } finally { await fixture.stop(); }
});

it('a failed outline cannot turn an ordinary frame into evidence of a successful click', async () => {
  const fixture = new ContextFixture();
  try {
    await fixture.start();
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

interface OwnedChrome {
  port: number;
  profile: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  nativeTargetId(): Promise<string>;
}

it.runIf(process.env.INDEPENDENT_BROWSER_LIVE === '1')('verifies click and condition evidence on actual Chromium screenshots', async () => {
  const deadline = Date.now() + 30_000;
  const probe = fileURLToPath(new URL('./helpers/click-step-scene-probe.mjs', import.meta.url));
  const helper = './helpers/independent-editcontext-visual-owner-owned-chrome.mjs';
  const { EditContextVisualOwnerChrome }: { EditContextVisualOwnerChrome: new () => OwnedChrome } = await import(helper);
  // The process with the timeout must keep ownership of Chrome, even if the probe is forcibly stopped.
  const chrome = new EditContextVisualOwnerChrome();
  onTestFinished(() => chrome.stop());
  await chrome.start();
  const [port, path] = readFileSync(join(chrome.profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
  expect(port).toBe(String(chrome.port));
  expect(path).toMatch(/^\/devtools\/browser\/[\w-]+$/);
  const target = await chrome.nativeTargetId();
  const timeout = deadline - Date.now();
  if (timeout <= 0) throw new Error('Chrome setup exhausted the probe timeout');
  // Importing node:test directly runs the tests in the probe process, with no orphanable worker.
  await promisify(execFile)(process.execPath, ['--import', 'tsx', probe, port, path, target], { windowsHide: true, timeout })
    .catch((error: Error & { stdout?: string; stderr?: string }) => {
      throw new Error([error.message, error.stdout, error.stderr].filter(Boolean).join('\n'));
    });
}, 35_000);
