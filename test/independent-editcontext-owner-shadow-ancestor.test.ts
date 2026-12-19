import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const testsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const live = process.env.EDITCONTEXT_OWNER_LIVE === '1';
const reportRoot = join(testsRoot, 'test/reports/editcontext-owner-tests-20261106', process.env.EDITCONTEXT_OWNER_RUN || 'observed');
type Observation = { nativeConstructor: boolean; nativeInstance: boolean; shadowMode: string; rootHostId: string; sameLocalOwnerChain: boolean; sameShadowRoot: boolean; localTextboxCount: number; ownerRole: string; hostRect: { width: number; height: number }; ownerRect: { width: number; height: number }; text: string; updates: Array<{ start: number; end: number; text: string; trusted: boolean }>; resultChanges: number; resultIds: string[]; chatValue: string; chatInputs: number };
type ObservedCase = { returned: boolean; error?: string; before: Observation; after: Observation };
let report: { fatal?: string; cases: Record<string, ObservedCase>; runtime: { execArgv: string[] }; closed: { exited: boolean; portOpen: boolean } };

function checkNativeShadowFixture(before: Observation): void {
  expect(before).toMatchObject({ nativeConstructor: true, nativeInstance: true, shadowMode: 'open', rootHostId: 'shadow-app', sameLocalOwnerChain: true, sameShadowRoot: true, localTextboxCount: 1, ownerRole: 'code', text: 'theme', updates: [], resultChanges: 0, resultIds: ['workbench.colorTheme'], chatValue: 'Chat untouched', chatInputs: 0 });
}

describe.runIf(live)('EditContext local rendered owner respects outer Shadow ancestors', () => {
  beforeAll(async () => {
    mkdirSync(reportRoot, { recursive: true });
    const outputFile = join(reportRoot, 'shadow-ancestor-observation.json');
    const result = await new Promise<{ code: number | null; out: string }>((done, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', join(testsRoot, 'test/helpers/independent-editcontext-owner-shadow-ancestor-probe.mjs')], { cwd: testsRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, EDITCONTEXT_OWNER_OUTPUT: outputFile } });
      let out = '';
      child.stdout.on('data', value => { out += String(value); }); child.stderr.on('data', value => { out += String(value); });
      child.on('error', reject); child.on('exit', code => done({ code, out }));
    });
    expect(result.code, result.out).toBe(0);
    report = JSON.parse(readFileSync(outputFile, 'utf8'));
    expect(report.fatal).toBeUndefined(); expect(report.runtime.execArgv).toEqual(['--import', 'tsx']);
    expect(report.closed).toMatchObject({ exited: true, portOpen: false });
  }, 45000);

  it('ECO-S-P01 fills a native zero-width host with its visible same-root owner and writable outer chain', () => {
    const observed = report.cases['ECO-S-P01'];
    checkNativeShadowFixture(observed.before);
    expect(observed.before).toMatchObject({hostRect:{width:0,height:20},ownerRect:{width:821,height:20}});
    expect(observed.returned, observed.error).toBe(true);
    expect(observed.after).toMatchObject({text:'font',resultChanges:1,resultIds:['editor.fontSize'],chatValue:'Chat untouched',chatInputs:0});
    expect(observed.after.updates).toEqual([{start:0,end:5,text:'font',trusted:true}]);
  });

  it.each([
    ['ECO-S-N01','aria-hidden shadow host'],['ECO-S-N02','readonly shadow host'],['ECO-S-N03','disabled shadow host'],
    ['ECO-S-N04','inert outer ancestor'],['ECO-S-N05','hidden outer ancestor'],['ECO-S-N06','readonly outer ancestor'],['ECO-S-N07','disabled outer ancestor'],
  ])('%s refuses %s before any Settings or Chat input', (id) => {
    const observed = report.cases[id];
    checkNativeShadowFixture(observed.before);
    if(id!=='ECO-S-N05')expect(observed.before).toMatchObject({hostRect:{width:0,height:20},ownerRect:{width:821,height:20}});
    expect(observed.returned, observed.error).toBe(false);
    expect(observed.error).toMatch(/FILL|focus|editable|hidden|read.?only|disabled|inert|编辑|只读|不可操作/i);
    expect(observed.after).toEqual(observed.before);
  });
});
