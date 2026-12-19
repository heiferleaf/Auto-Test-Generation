import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { browserLive } from './helpers/independent-ui-browser';
import { candidateRoot, testRoot } from './helpers/independent-ui-contract';

const reports = join(testRoot, 'test/reports/independent-native-condition-pick');
const noEffects = { pointerdown: 0, mousedown: 0, pointerup: 0, mouseup: 0, click: 0, submit: 0 };
const oneActivation = { pointerdown: 1, mousedown: 1, pointerup: 1, mouseup: 1, click: 1, submit: 1 };
let observed: any;
beforeAll(async () => {
  if (!browserLive) return;
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  await promisify(execFile)(process.execPath, ['--import', loader, join(testRoot, 'test/helpers/independent-native-pick-probe.mjs'), candidateRoot, reports], { cwd: testRoot, timeout: 40_000, encoding: 'utf8' });
  observed = JSON.parse(readFileSync(join(reports, 'probe.json'), 'utf8'));
}, 45_000);

function exactObject(result: any, testId: string, text: string, tag: string) {
  expect.soft(result.error).toBeUndefined();
  expect.soft(result.picked && Object.values(result.picked).some(value => value !== undefined && value !== '')).toBe(true);
  expect.soft(result.queried.error, 'production adapter.query must resolve the drained locator').toBeUndefined();
  expect.soft(result.queried.value).toMatchObject({ testId, text, tag, visible: true });
  expect(result.expectedRect, 'The fixture click must refer to a rendered object').toBeTruthy();
  expect.soft(result.queried.value?.rect).toEqual(result.expectedRect);
}

(browserLive ? describe : describe.skip)('independent native condition picking without business activation', () => {
  it.each([
    ['readonly-light', 'light-status', 'Ready for acceptance'],
    ['readonly-shadow', 'shadow-status', 'Shadow ready for acceptance'],
  ])('picks actual read-only text %s through mouse, drain and production query', (name, testId, text) => {
    const result = observed.results[name]; exactObject(result, testId, text, 'p');
    expect(result.recording).toEqual([]); expect(result.nextDrain).toBeNull(); expect(result.effects).toEqual(noEffects);
  });

  it('picks the exact icon and read-only span inside a button without activating business pointer/mouse/submit handlers', () => {
    const result = observed.results['exact-inline-conditions']; expect(result.error).toBeUndefined();
    expect(result.items).toHaveLength(2);
    for (const [index, testId, text, tag] of [[0, 'commit-icon', '✓', 'i'], [1, 'button-status', 'Idle status', 'span']] as const) {
      const item = result.items[index]; exactObject(item, testId, text, tag);
      expect.soft(item.effects).toEqual(noEffects); expect.soft(item.recording).toEqual([]); expect.soft(item.nextDrain).toBeNull();
    }
  });

  it('preserves ordinary recording of the button ancestor and ignores noninteractive read-only clicks', () => {
    const result = observed.results['recording-compatible']; expect(result.error).toBeUndefined();
    expect(result.afterButton).toHaveLength(1);
    expect(result.afterButton[0]).toMatchObject({ type: 'click', locator: { testId: 'commit', name: 'Commit operation' } });
    expect(result.afterReadonly).toEqual([]); expect(result.effects).toEqual(oneActivation);
  });

  it('releases document capture listeners on cancel and hit, with idempotent repeated start/stop', () => {
    const result = observed.results['cancel-repeat-release']; expect(result.error).toBeUndefined();
    const [initial, started, repeated, stopped, stoppedAgain, restarted, hit] = result.counts;
    expect.soft(initial).toBe(0); expect.soft(started).toBeGreaterThan(0); expect.soft(repeated).toBe(started);
    expect.soft(stopped).toBe(0); expect.soft(stoppedAgain).toBe(0); expect.soft(restarted).toBe(started); expect.soft(hit).toBe(0);
    expect(result.canceledDrain).toBeNull(); expect(result.nextDrain).toBeNull();
    expect.soft(result.queried.value).toMatchObject({ testId: 'commit-icon', tag: 'i' });
    expect(result.afterCancelEffects).toEqual(oneActivation); expect.soft(result.finalEffects).toEqual(result.afterCancelEffects);
  });
});
