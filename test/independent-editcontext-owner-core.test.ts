import { spawn } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const testsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const live = process.env.EDITCONTEXT_OWNER_LIVE === '1';
const reportRoot = join(testsRoot, 'test/reports/editcontext-owner-tests-20261106', process.env.EDITCONTEXT_OWNER_RUN || 'observed');
type Host = {
  text: string; updates: Array<{ start: number; end: number; text: string; trusted: boolean }>;
  resultChanges: number; resultIds: string[]; isNativeInstance: boolean; contentEditable: boolean;
  rect: { width: number; height: number }; ownerRect: { width: number; height: number };
  ownerRole: string | null; hiddenTextareaValue: string;
};
type Observation = {
  nativeConstructor: boolean; xpathCount: number; hosts: Host[];
  chatValue: string; chatInputs: number; hiddenTextareaInputs: number;
  nativeValue: string; editableValue: string; shadowValue: string;
  ordinaryInputs: { native: number; editable: number; shadow: number };
};
type Case = { returned: boolean; error?: string; before: Observation; after: Observation };
type Report = { fatal?: string; cases: Record<string, Case>; runtime: { execArgv: string[] }; closed: { exited: boolean; portOpen: boolean } };
let report: Report;

async function runActualTsxProbe(): Promise<void> {
  mkdirSync(reportRoot, { recursive: true });
  const outputFile = join(reportRoot, 'native-observation.json');
  const runner = join(testsRoot, 'test/helpers/independent-editcontext-owner-probe.mjs');
  const result = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolveResult, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', runner], {
      cwd: testsRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, EDITCONTEXT_OWNER_OUTPUT: outputFile },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', value => { stdout += String(value); });
    child.stderr.on('data', value => { stderr += String(value); });
    child.on('error', reject);
    child.on('exit', exitCode => resolveResult({ exitCode, stdout, stderr }));
  });
  expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
  report = JSON.parse(readFileSync(outputFile, 'utf8')) as Report;
  expect(report.fatal).toBeUndefined();
  expect(report.runtime.execArgv).toEqual(['--import', 'tsx']);
  expect(report.closed).toMatchObject({ exited: true, portOpen: false });
}

function checkIsolatedSideEffects(observed: Observation): void {
  expect(observed.chatValue).toBe('Chat untouched'); expect(observed.chatInputs).toBe(0);
  expect(observed.hiddenTextareaInputs).toBe(0);
  for (const host of observed.hosts) expect(host.hiddenTextareaValue).toBe('Hidden fallback untouched');
}

function checkNativeFixture(observed: Observation, width: number): void {
  expect(observed.nativeConstructor).toBe(true); expect(observed.xpathCount).toBe(1);
  expect(observed.hosts[0]).toMatchObject({ isNativeInstance: true, contentEditable: false, rect: { width, height: 20 } });
}

describe.runIf(live)('independent rendered owner / native EditContext / actual tsx renderer path', () => {
  beforeAll(runActualTsxProbe, 90000);

  it('ECO-C01 replaces a zero-width host buffer only through its own visible role=code ancestor', () => {
    const observed = report.cases['ECO-C01'];
    checkNativeFixture(observed.before, 0);
    expect(observed.before.hosts[0]).toMatchObject({ text: 'theme', ownerRole: 'code', ownerRect: { width: 821, height: 20 }, resultIds: ['workbench.colorTheme'] });
    expect(observed.returned, observed.error).toBe(true);
    expect(observed.after.hosts[0]).toMatchObject({ text: 'font', resultChanges: 1, resultIds: ['editor.fontSize', 'editor.fontFamily'] });
    expect(observed.after.hosts[0].updates).toEqual([{ start: 0, end: 5, text: 'font', trusted: true }]);
    checkIsolatedSideEffects(observed.after);
  });

  it('ECO-C02 clears a nonempty zero-width host once and restores the actual unfiltered result list', () => {
    const observed = report.cases['ECO-C02'];
    checkNativeFixture(observed.before, 0);
    expect(observed.before.hosts[0]).toMatchObject({ text: 'font', resultIds: ['editor.fontSize', 'editor.fontFamily'] });
    expect(observed.returned, observed.error).toBe(true);
    expect(observed.after.hosts[0]).toMatchObject({ text: '', resultChanges: 1, resultIds: ['editor.fontSize', 'editor.fontFamily', 'workbench.colorTheme', 'files.autoSave'] });
    expect(observed.after.hosts[0].updates).toEqual([{ start: 0, end: 4, text: '', trusted: true }]);
    checkIsolatedSideEffects(observed.after);
  });

  it.each([
    ['ECO-N01', 'ambiguous actual hosts'], ['ECO-N02', 'no owner in the same ancestor chain'],
    ['ECO-N03', 'aria-hidden owner'], ['ECO-N04-readonly', 'readonly owner'],
    ['ECO-N04-disabled', 'disabled owner'], ['ECO-N05', 'inert ancestor'],
    ['ECO-N06', 'CSS-hidden owner'], ['ECO-N07', 'aria-hidden actual host'],
  ])('%s rejects %s before any application effect or fallback input', (id) => {
    const observed = report.cases[id];
    expect(observed.returned).toBe(false); expect(observed.error).toMatch(/FILL|visible|editable|hidden|read.?only|disabled|inert/i);
    expect(observed.after.hosts).toEqual(observed.before.hosts);
    for (const host of observed.after.hosts) { expect(host.updates).toEqual([]); expect(host.resultChanges).toBe(0); }
    checkIsolatedSideEffects(observed.after);
  });

  it('ECO-P01 preserves visible native EditContext filling without requiring a role=code owner', () => {
    const observed = report.cases['ECO-P01'];
    checkNativeFixture(observed.before, 180);
    expect(observed.before.hosts[0].ownerRole).toBeNull();
    expect(observed.returned, observed.error).toBe(true);
    expect(observed.after.hosts[0]).toMatchObject({ text: 'font', resultChanges: 1, resultIds: ['editor.fontSize', 'editor.fontFamily'] });
    expect(observed.after.hosts[0].updates).toHaveLength(1);
    checkIsolatedSideEffects(observed.after);
  });

  it('ECO-P02 preserves native input, contenteditable and Shadow input filling', () => {
    const observed = report.cases['ECO-P02'];
    expect(observed.returned, observed.error).toBe(true);
    expect(observed.after).toMatchObject({ nativeValue: 'Native new', editableValue: 'Editable new', shadowValue: 'Shadow new', ordinaryInputs: { native: 1, editable: 1, shadow: 1 } });
    expect(observed.after.hosts).toEqual(observed.before.hosts);
    checkIsolatedSideEffects(observed.after);
  });
});
