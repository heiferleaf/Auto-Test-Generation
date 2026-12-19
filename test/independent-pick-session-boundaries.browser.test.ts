import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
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
  const reports = join(testRoot, 'test/reports/independent-pick-session-boundaries');
  await promisify(execFile)(process.execPath, ['--import', loader, join(testRoot, 'test/helpers/independent-pick-session-boundary-probe.mjs'), candidateRoot, reports], { cwd: testRoot, timeout: 40_000, encoding: 'utf8' });
  report = JSON.parse(readFileSync(join(reports, 'probe.json'), 'utf8'));
}, 45_000);

(browserLive ? describe : describe.skip)('independent real delayed picking operations and public lease ownership', () => {
  it.each(['late-inject', 'late-drain'])('finishes held real %s before releasing its lease, then preserves the next actual pick', variant => {
    const result = report.results[variant]; expect(result.error).toBeUndefined();
    expect(result.entered).toBe(true); expect(result.completed).toBe(true); expect(result.callbacksAtHold).toBe(0);
    expect.soft(result.prematureStart.code).toBe('SESSION_BUSY');
    expect.soft(result.cleanupCompleted).toBe(true); expect.soft(result.afterCleanupCounts).toEqual({ A: 0, B: 0 });
    expect.soft(result.businessAfterCleanup).toEqual({ A: 1, B: 1 });
    expect(result.oldCallbacks).toEqual([]); expect(result.prematureCallbacks).toEqual([]);
    expect(result.freshStarted).toBe(true); expect(result.freshCallbacks).toHaveLength(1);
    expect(result.freshCallbacks[0].targetId).toBe(report.targets.B);
    expect(result.queried).toMatchObject({ tag: 'p', testId: 'condition-B', text: 'Observed B', visible: true });
    if (variant === 'late-drain') expect(result.oldRealResult).toMatchObject({ testId: 'condition-A' });
    expect(report.urls.A).not.toBe(report.urls.B);
  });
});
