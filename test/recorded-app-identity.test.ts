import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { main } from '../src/cli-main';
import type { InteractionEvent } from '../src/recorder/recorder';
import type { Script } from '../src/types/step';
import { sourceRoot } from './helpers/independent-rd0305-source';

describe('identity of the application used for recording', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([false, true])('exports recorded interactions and the known identity (explicit executable=%s)', async explicit => {
    const folder = await mkdtemp(join(tmpdir(), 'cli-recording-'));
    const output = join(folder, 'nested', 'session.json');
    const executable = join(folder, 'Lab.Sample Viewer.exe');
    const events: InteractionEvent[] = [
      { type: 'fill', target: 'intake', locator: { testId: 'shipment' }, params: { value: 'P-710' } },
      { type: 'click', target: 'intake', locator: { testId: 'save-shipment' } },
    ];
    const adapter = PlaywrightCdpAdapter.prototype;
    const connect = vi.spyOn(adapter, 'connect').mockResolvedValue();
    vi.spyOn(adapter, 'startRecording').mockImplementation(() => {});
    vi.spyOn(adapter, 'stopRecording').mockResolvedValue(events);
    vi.spyOn(adapter, 'disconnect').mockResolvedValue();
    try {
      const args = ['record', '--out', output, '--port', '34781', '--wait-ms', '0'];
      if (explicit) args.push('--app', executable);
      expect(await main(args)).toBe(0);
      expect(connect).toHaveBeenCalledWith({ port: 34781, appPath: explicit ? executable : undefined });
      const script: Script = JSON.parse(await readFile(output, 'utf8'));
      expect(script.steps).toHaveLength(events.length);
      expect(script.steps).toMatchObject(events.map(event => ({ ...event, source: 'recorded' })));
      if (explicit) expect.soft(script.app.name).toBe('Lab.Sample Viewer');
      else {
        expect.soft(script.app.name.trim()).not.toBe('');
        expect.soft(script.app.name).not.toMatch(/codebuddy|workbuddy|visual studio|vs\s?code/i);
      }
      expect(script.app).not.toHaveProperty('version');
    } finally { await rm(folder, { recursive: true, force: true }); }
  });

  it('announces the configured target debugging port without assigning it to an application', async () => {
    const debuggingPort = '34782';
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/ui/serve.ts'], {
      cwd: sourceRoot, env: { ...process.env, UI_PORT: '0', CDP_PORT: debuggingPort }, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    let output = '';
    child.stdout.on('data', data => { output += data.toString(); });
    child.stderr.on('data', data => { output += data.toString(); });
    try {
      await vi.waitFor(() => expect(output).toContain(debuggingPort), { timeout: 10_000 });
      const line = output.split(/\r?\n/).find(line => line.includes(debuggingPort))!;
      expect(line).toMatch(/调试|debug|cdp/i);
      expect(line).not.toMatch(/codebuddy|workbuddy|visual studio|vs\s?code/i);
    } finally {
      child.kill();
      await closed;
    }
  }, 15_000);

  it.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('keeps an explicit launch off a debugging port owned by the existing application', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'recording-owned-port-'));
    const profile = join(folder, 'profile');
    const context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.INDEPENDENT_CHROME_EXE, headless: true, args: ['--remote-debugging-port=0'],
    });
    try {
      const port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0].trim();
      const page = context.pages()[0];
      for (const explicit of [false, true]) {
        await page.setContent('<title>Local specimen intake</title><output></output>');
        await page.evaluate(() => {
          document.oninput = event => {
            if (event.isTrusted && event.target instanceof HTMLInputElement) document.querySelector('output')!.append('filled ');
          };
          document.onclick = event => {
            if (event.isTrusted && event.target instanceof HTMLButtonElement) document.querySelector('output')!.append('saved ');
          };
        });
        const output = join(folder, explicit ? 'explicit.json' : 'attached.json');
        const args = ['--import', 'tsx', 'src/cli-main.ts', 'record', '--port', port, '--out', output, '--auto'];
        // Node exits on an unsupported Chromium switch and cannot own this already-listening browser endpoint.
        if (explicit) args.push('--app', process.execPath);
        const status = await promisify(execFile)(process.execPath, args, { cwd: sourceRoot, timeout: 18_000, windowsHide: true })
          .then(() => 0, (error: Error & { code: number }) => error.code);
        const exists = await access(output).then(() => true, () => false);
        const writes = await page.locator('output').textContent();
        if (explicit) {
          expect.soft(status).toBeGreaterThan(0);
          expect.soft(writes).toBe('');
          expect.soft(await page.locator('#rec-btn, #rec-test').count()).toBe(0);
          expect(exists).toBe(false);
        } else {
          expect(status).toBe(0);
          expect(writes).toBe('filled saved ');
          expect(exists).toBe(true);
        }
      }
    } finally {
      try { await context.close(); }
      finally { await rm(folder, { recursive: true, force: true, maxRetries: 4 }); }
    }
  }, 45_000);
});
