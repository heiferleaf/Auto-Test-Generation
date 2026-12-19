import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const testsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const live = process.env.EDITCONTEXT_OWNER_LIVE === '1';
const reportRoot = join(testsRoot, 'test/reports/editcontext-owner-tests-20261106', process.env.EDITCONTEXT_OWNER_RUN || 'observed');
type Observation = { nativeConstructor: boolean; nativeInstance: boolean; xpathCount: number; sameNameCount: number; ownerRole: string; ownerReadonly: string | null; hostRect: { width: number; height: number }; ownerRect: { width: number; height: number }; text: string; updates: Array<{ start: number; end: number; text: string; trusted: boolean }>; resultChanges: number; resultIds: string[]; chatValue: string; chatInputs: number };
type ObservedCase = { returned: boolean; error?: string; before: Observation; after: Observation };
let report: { fatal?: string; cases: Record<string, ObservedCase>; runtime: { execArgv: string[] }; closed: { exited: boolean; portOpen: boolean } };

function checkFixture(before: Observation): void {
  expect(before).toMatchObject({ nativeConstructor: true, nativeInstance: true, xpathCount: 1, sameNameCount: 2, ownerRole: 'code', hostRect: { width: 0, height: 20 }, ownerRect: { width: 821, height: 20 }, text: 'theme', updates: [], resultChanges: 0, resultIds: ['workbench.colorTheme'], chatValue: 'Chat untouched', chatInputs: 0 });
}

describe.runIf(live)('local owner refusal preserves the structurally located editing subject', () => {
  beforeAll(async () => {
    mkdirSync(reportRoot, { recursive: true });
    const outputFile = join(reportRoot, 'rejected-fallback-observation.json');
    const result = await new Promise<{ code: number | null; out: string }>((done, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', join(testsRoot, 'test/helpers/independent-editcontext-owner-rejected-fallback-probe.mjs')], { cwd: testsRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, EDITCONTEXT_OWNER_OUTPUT: outputFile } });
      let out = '';
      child.stdout.on('data', value => { out += String(value); }); child.stderr.on('data', value => { out += String(value); });
      child.on('error', reject); child.on('exit', code => done({ code, out }));
    });
    expect(result.code, result.out).toBe(0);
    report = JSON.parse(readFileSync(outputFile, 'utf8'));
    expect(report.fatal).toBeUndefined(); expect(report.runtime.execArgv).toEqual(['--import', 'tsx']);
    expect(report.closed).toMatchObject({ exited: true, portOpen: false });
  }, 45000);

  it('ECO-N08 rejects a readonly local owner before any Settings or same-name Chat input', () => {
    const observed = report.cases['ECO-N08'];
    checkFixture(observed.before); expect(observed.before.ownerReadonly).toBe('true');
    expect(observed.returned, 'The exact structural EditContext was refused; a global semantic candidate must not receive its input').toBe(false);
    expect(observed.error).toMatch(/FILL|read.?only|readonly|编辑|只读/i);
    expect(observed.after).toEqual(observed.before);
  });

  it('ECO-P03 fills the legal local owner once while an independent Chat has the same generic role and name', () => {
    const observed = report.cases['ECO-P03'];
    checkFixture(observed.before); expect(observed.before.ownerReadonly).toBeNull();
    expect(observed.returned, observed.error).toBe(true);
    expect(observed.after).toMatchObject({ text: 'font', resultChanges: 1, resultIds: ['editor.fontSize'], chatValue: 'Chat untouched', chatInputs: 0 });
    expect(observed.after.updates).toEqual([{ start: 0, end: 5, text: 'font', trusted: true }]);
  });
});
