import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const testsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const live = process.env.EDITCONTEXT_OWNER_LIVE === '1';
const reportRoot = join(testsRoot, 'test/reports/editcontext-owner-tests-20261106', process.env.EDITCONTEXT_OWNER_RUN || 'observed');
type Observation = { text: string; nativeInstance: boolean; associated: boolean; updates: Array<{ start: number; end: number; text: string; trusted: boolean }>; resultChanges: number; resultIds: string[]; chatValue: string; chatInputs: number };
type BoundaryCase = { returned: boolean; error?: string; actuatorCalls: number; before: Observation; after: Observation };
let report: { fatal?: string; cases: Record<string, BoundaryCase>; runtime: { execArgv: string[] }; closed: { exited: boolean; portOpen: boolean } };

describe.runIf(live)('native EditContext post-dispatch failure boundaries', () => {
  beforeAll(async () => {
    mkdirSync(reportRoot, { recursive: true });
    const outputFile = join(reportRoot, 'boundary-observation.json');
    const result = await new Promise<{ code: number | null; out: string }>((done, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', join(testsRoot, 'test/helpers/independent-editcontext-owner-boundary-probe.mjs')], {
        cwd: testsRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, EDITCONTEXT_OWNER_OUTPUT: outputFile },
      });
      let out = '';
      child.stdout.on('data', value => { out += String(value); }); child.stderr.on('data', value => { out += String(value); });
      child.on('error', reject); child.on('exit', code => done({ code, out }));
    });
    expect(result.code, result.out).toBe(0);
    report = JSON.parse(readFileSync(outputFile, 'utf8'));
    expect(report.fatal).toBeUndefined(); expect(report.runtime.execArgv).toEqual(['--import', 'tsx']);
    expect(report.closed).toMatchObject({ exited: true, portOpen: false });
  }, 45000);

  it.each([
    ['ECO-B01', /INDEPENDENT_TRANSPORT_REPLY_LOST_AFTER_REAL_INSERT/, true],
    ['ECO-B02', /FILL.*(?:未完整替换|未确认|结果)/, false],
  ] as const)('%s surfaces a failure after exactly one real dispatch and never retries Chat', (id, errorPattern, associated) => {
    const observed = report.cases[id];
    expect(observed.before).toMatchObject({ nativeInstance: true, text: 'theme', resultIds: ['workbench.colorTheme'], updates: [], resultChanges: 0 });
    expect(observed.returned).toBe(false); expect(observed.error).toMatch(errorPattern);
    expect(observed.actuatorCalls).toBe(1);
    expect(observed.after).toMatchObject({ nativeInstance: true, text: 'font', associated, resultChanges: 1, resultIds: ['editor.fontSize'], chatValue: 'Chat untouched', chatInputs: 0 });
    expect(observed.after.updates).toEqual([{ start: 0, end: 5, text: 'font', trusted: true }]);
  });
});
