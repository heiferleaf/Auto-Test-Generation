import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const reports = join(root, 'test/reports/editcontext-readback-model-regression-20261106', process.env.EDITCONTEXT_READBACK_RUN || `run-${Date.now()}-${process.pid}`);
const live = process.env.EDITCONTEXT_READBACK_LIVE === '1';
type Observed = {
  nativeInstance: boolean; nativeConstructor: boolean; hostWidth: number; ownerWidth: number;
  model: string; modelSelection: number[]; rendered: string; resultIds: string[];
  ecText: string; ecSelection: number[]; changes: number; deletes: number;
  updates: Array<{ trusted: boolean }>; keys: Array<{ key: string; trusted: boolean }>;
  chatInputs: number; chatValue: string; continues: number;
};
type Action = { returned: boolean; error?: string; before: Observed; after: Observed };
type Report = { fatal?: string; runtime: { execArgv: string[] };
  closed: { exited: boolean; portOpen: boolean }; cases: Record<string, unknown> };
let report: Report;

describe.runIf(live)('independent native EditContext application model / readback boundary', () => {
  beforeAll(async () => {
    const runner = join(root, 'test/helpers/independent-editcontext-readback-model-probe.mjs');
    const output = join(reports, 'native-model-observation.json');
    const result = await new Promise<{ code: number | null; output: string }>((done, fail) => {
      const child = spawn(process.execPath, ['--import', 'tsx', runner], {
        cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, EDITCONTEXT_READBACK_OUTPUT: output },
      });
      let text = '';
      child.stdout.on('data', value => { text += String(value); });
      child.stderr.on('data', value => { text += String(value); });
      child.on('error', fail); child.on('exit', code => done({ code, output: text }));
    });
    expect(result.code, result.output).toBe(0);
    report = JSON.parse(readFileSync(output, 'utf8')) as Report;
    expect(report.fatal).toBeUndefined();
    expect(report.runtime.execArgv).toEqual(['--import', 'tsx']);
    expect(report.closed).toMatchObject({ exited: true, portOpen: false });
  }, 90000);

  function verifyFixture(observed: Observed): void {
    expect(observed).toMatchObject({ nativeInstance: true, nativeConstructor: true, hostWidth: 0, ownerWidth: 821,
      chatValue: 'Chat untouched', chatInputs: 0 });
    for (const event of [...observed.updates, ...observed.keys]) expect(event.trusted).toBe(true);
  }

  function expectActualClear(observed: Observed, expectedChanges: number): void {
    verifyFixture(observed);
    // Application-visible query and actual result IDs are the business oracle; the native buffer is separate evidence.
    expect(observed.model, `native EC was ${JSON.stringify(observed.ecText)}`).toBe('');
    expect(observed.rendered).toBe('');
    expect(observed.resultIds).toEqual(['editor.fontSize', 'editor.codeLensFontSize', 'editor.formatOnSave', 'files.autoSave']);
    expect(observed.changes).toBe(expectedChanges);
    expect(observed.deletes).toBe(1);
  }

  it('ECM-C01 clears a healthy nonempty application input through one fill request', () => {
    const action = report.cases['ECM-C01'] as Action;
    verifyFixture(action.before);
    expect(action.before).toMatchObject({ model: 'font size', rendered: 'font size', ecText: 'font size', modelSelection: [9, 9], ecSelection: [9, 9] });
    expectActualClear(action.after, 1);
    expect(action.returned, action.error).toBe(true);
  });

  it('ECM-C02 explicitly clears the actual query after a single initial fill, without replaying it', () => {
    const sequence = report.cases['ECM-C02'] as { initial: Action; clear: Action };
    verifyFixture(sequence.initial.after);
    expect(sequence.initial.after).toMatchObject({ model: 'font size', rendered: 'font size', changes: 1, deletes: 0 });
    expect(sequence.initial.after.updates).toHaveLength(1);
    expectActualClear(sequence.clear.after, 2);
    expect(sequence.clear.after.updates).toHaveLength(1);
    expect(sequence.clear.returned, sequence.clear.error).toBe(true);
  });

  it('ECM-P01 the native user select-all and Backspace path actually clears the same application', () => {
    const reference = report.cases['ECM-P01'] as { before: Observed; after: Observed };
    verifyFixture(reference.before);
    expectActualClear(reference.after, 1);
    expect(reference.after.updates).toHaveLength(0);
    expect(reference.after.keys.map(event => event.key.toLowerCase())).toEqual(['control', 'a', 'backspace']);
  });

  it.each(['ECM-C03', 'ECM-C04'])('%s nonempty fill succeeds in the real Script executor and continues once', id => {
    const action = report.cases[id] as Action & { progress: Array<{ stepId: string; status: string }> };
    verifyFixture(action.after);
    expect(action.after).toMatchObject({ model: 'font size', rendered: 'font size', changes: 1, deletes: 0 });
    expect(action.after.resultIds).toEqual(['editor.fontSize', 'editor.codeLensFontSize']);
    expect(action.after.updates).toHaveLength(1);
    expect(action.returned, action.error).toBe(true);
    expect(action.progress).toEqual([
      { stepId: 'replace-query', status: 'running' }, { stepId: 'replace-query', status: 'pass' },
      { stepId: 'query-results-confirmed', status: 'running' }, { stepId: 'query-results-confirmed', status: 'pass' },
      { stepId: 'continue-once', status: 'running' }, { stepId: 'continue-once', status: 'pass' },
    ]);
    expect(action.after.continues).toBe(1);
  });
});
