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
const noEffects = { pointerdown: 0, mousedown: 0, pointerup: 0, mouseup: 0, click: 0, submit: 0 };
const oneActivation = { pointerdown: 1, mousedown: 1, pointerup: 1, mouseup: 1, click: 1, submit: 1 };
beforeAll(async () => {
  if (!browserLive) return;
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const reports = join(testRoot, 'test/reports/independent-multitarget-pick');
  await promisify(execFile)(process.execPath, ['--import', loader, join(testRoot, 'test/helpers/independent-multitarget-pick-probe.mjs'), candidateRoot, reports], { cwd: testRoot, timeout: 30_000, encoding: 'utf8' });
  report = JSON.parse(readFileSync(join(reports, 'probe.json'), 'utf8'));
}, 35_000);

(browserLive ? describe : describe.skip)('independent real multi-target picking session ownership', () => {
  it('cleans every target before delivering one real hit, so another target next business click runs normally', () => {
    const result = report.results['hit-releases-all']; expect(result.error).toBeUndefined();
    expect(result.armedCounts.A).toBeGreaterThan(0); expect(result.armedCounts.B).toBeGreaterThan(0);
    expect.soft(result.atCallbackCounts).toEqual({ A: 0, B: 0 });
    expect.soft(result.effects).toEqual({ A: noEffects, B: oneActivation });
    expect(result.picked).toHaveLength(1); expect(result.picked[0].targetId).toBe(report.targets.A);
    expect(result.queried).toMatchObject({ tag: 'p', testId: 'condition-A', text: 'Read-only condition A', visible: true });
    expect(report.urls.A).not.toBe(report.urls.B);
  });

  it('rejects a duplicate active start without replacing its owner and eventually restores all targets after cancellation', () => {
    const result = report.results['cancel-releases-all']; expect(result.error).toBeUndefined();
    expect(result.duplicateStart.code).toBe('SESSION_BUSY');
    expect(result.afterCancelCounts).toEqual({ A: 0, B: 0 });
    expect(result.picked).toEqual([]); expect(result.duplicatePicked).toEqual([]);
    expect(result.effects).toEqual({ A: oneActivation, B: oneActivation });
  });
});
