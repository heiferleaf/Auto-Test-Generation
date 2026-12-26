import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { browserLive } from './helpers/independent-ui-browser';
import { candidateRoot, testRoot } from './helpers/independent-ui-contract';

let report: any;
beforeAll(async () => {
  if (!browserLive) return;
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const reports = mkdtempSync(join(tmpdir(), 'pick-session-boundaries-'));
  const owned = lstatSync(reports, { bigint: true });
  try {
    await promisify(execFile)(process.execPath, ['--import', loader, join(testRoot, 'test/helpers/independent-pick-session-boundary-probe.mjs'), candidateRoot, reports], { cwd: testRoot, timeout: 40_000, encoding: 'utf8' });
    report = JSON.parse(readFileSync(join(reports, 'probe.json'), 'utf8'));
  } finally {
    const current = lstatSync(reports, { bigint: true });
    if (!current.isDirectory() || current.ino !== owned.ino || current.dev !== owned.dev) throw new Error('Replaced probe folder: ' + reports);
    rmSync(reports, { recursive: true, maxRetries: 3 });
  }
}, 45_000);

(browserLive ? describe : describe.skip)('independent real delayed picking operations and public lease ownership', () => {
  it.each(['late-inject', 'late-drain'])('finishes held real %s before releasing its lease, then preserves the next actual pick', variant => {
    const result = report.results[variant]; expect(result.error, result.error).toBeUndefined();
    expect(result.lateFailure, result.lateFailure).toBeUndefined();
    expect(result.entered).toBe(true); expect(result.completed).toBe(true); expect(result.callbacksAtHold).toBe(0);
    expect.soft(result.prematureStart.code).toBe('SESSION_BUSY');
    expect.soft(result.cleanupCompleted).toBe(true); expect.soft(result.afterCleanupCounts).toEqual({ A: 0, B: 0 });
    expect.soft(result.businessAfterCleanup).toEqual({ A: 1, B: 1 });
    const untouched = { pointerdown: 0, mousedown: 0, click: 0, untrusted: 0 };
    const pressed = { pointerdown: 1, mousedown: 1, click: 1, untrusted: 0 };
    expect(result.beforeOrdinaryA).toEqual({ A: untouched, B: untouched });
    expect(result.afterOrdinaryA).toEqual({ A: pressed, B: untouched });
    expect(result.beforeOrdinaryB).toEqual({ A: pressed, B: untouched });
    expect(result.afterOrdinaryB).toEqual({ A: pressed, B: pressed });
    expect(result.oldCallbacks).toEqual([]); expect(result.prematureCallbacks).toEqual([]);
    expect(result.freshStarted).toBe(true); expect(result.freshCallbacks).toHaveLength(1);
    expect(result.freshCallbacks[0].targetId).toBe(report.targets.B);
    expect(result.queried).toMatchObject({ tag: 'p', testId: 'condition-B', text: 'Observed B', visible: true });
    if (variant === 'late-drain') expect(result.oldRealResult).toMatchObject({ testId: 'condition-A' });
    expect(report.urls.A).not.toBe(report.urls.B);
  });
  it.each(['after-disconnect', 'after-reconnect'])('executes the queued old installation %s without stealing any clicks', variant => {
    const result = report.results[variant];
    expect(result.error, result.error).toBeUndefined();
    expect(result.lateFailure, result.lateFailure).toBeUndefined();
    expect(result.entered).toBe(true);
    expect(result.completed).toBe(true);
    expect(result.atHold.A).toBeGreaterThan(0);
    expect(result.atHold.B).toBe(0);
    expect(result.callbacksAtHold).toBe(0);
    expect(result.detached.connected).toBe(false);
    expect(result.whileDetached).toEqual({ A: 0, B: 0 });
    expect(result.businessWhileDetached).toEqual({ A: 1, B: 1 });
    expect(result.reconnected).toEqual(expect.arrayContaining([report.targets.A, report.targets.B]));
    if (variant === 'after-disconnect') expect(result.beforeLate).toEqual({ A: 0, B: 0 });
    else {
      expect(result.beforeLate.A).toBeGreaterThan(0);
      expect(result.beforeLate.B).toBeGreaterThan(0);
    }
    expect(result.afterLate).toEqual(result.beforeLate);
    expect(result.oldCallbacks).toEqual([]);
    expect(result.freshCallbacks).toMatchObject([{ targetId: report.targets.B, locator: { testId: 'business-B' } }]);
    expect(result.businessDuringPick).toEqual({ A: 1, B: 1 });
    expect(result.businessAfterCleanup).toEqual({ A: 2, B: 2 });
  });
});
