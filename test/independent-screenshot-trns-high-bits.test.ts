import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const ownRoot = fileURLToPath(new URL('../', import.meta.url));
const candidateRoot = resolve(process.env.INDEPENDENT_PNG_ROOT ?? ownRoot);
const fixtures = join(ownRoot, 'test/fixtures/independent-png-trns-high-bits');
const temporary: string[] = [];
afterEach(() => { for (const directory of temporary.splice(0)) { if (!directory.startsWith(join(tmpdir(), 'atg-trns-mask-'))) throw new Error('Unsafe test cleanup'); rmSync(directory, { recursive: true, force: true }); } });

describe('independent PNG tRNS unused high key bits, actual Node/tsx public entry', () => {
  it.each([
    { label: 'gray8', transparent: 'gray8-key0101-pixel01.png', explicit: 'rgba8-gray1-alpha0.png' },
    { label: 'rgb8', transparent: 'rgb8-key0101-0100-0100.png', explicit: 'rgba8-red1-alpha0.png' },
  ])('masks unused high bits and accepts both equivalent $label representations in either direction', async item => {
    const cwd = mkdtempSync(join(tmpdir(), 'atg-trns-mask-')); temporary.push(cwd);
    const moduleUrl = pathToFileURL(join(candidateRoot, 'src/executor/assert.ts')).href;
    const loaderUrl = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const source = `
      import {mkdirSync,readFileSync,writeFileSync,readdirSync} from 'node:fs';
      const {runAssertion}=await import(process.argv[1]);
      const directory=process.argv[2], names=JSON.parse(process.argv[3]);
      mkdirSync('scripts/baselines/owned',{recursive:true}); const records=[];
      for(const pair of [names,[...names].reverse()]){
        const baseline=readFileSync(directory+'/'+pair[0]), actual=readFileSync(directory+'/'+pair[1]);
        writeFileSync('scripts/baselines/owned/approved.png',baseline);let captures=0,result,error;
        try{result=await runAssertion({screenshot:async()=>{captures++;return actual}},{kind:'screenshotMatches',value:'owned/approved'})}catch(cause){error=String(cause)}
        records.push({pair,result,error,captures,unchanged:readFileSync('scripts/baselines/owned/approved.png').equals(baseline),files:readdirSync('scripts/baselines/owned')});
      }
      console.log(JSON.stringify(records));
    `;
    const executed = await promisify(execFile)(process.execPath, ['--import', loaderUrl, '--input-type=module', '--eval', source, moduleUrl, fixtures, JSON.stringify([item.explicit, item.transparent])], { cwd, timeout: 10_000, encoding: 'utf8' });
    const records = JSON.parse(executed.stdout.trim());
    mkdirSync(join(ownRoot, 'test/reports'), { recursive: true });
    writeFileSync(join(ownRoot, `test/reports/independent-a24-trns-high-bits-${item.label}.json`), JSON.stringify({ candidateRoot, records }, null, 2));
    expect(records).toHaveLength(2);
    for (const record of records) {
      expect.soft(record.result).toEqual({ passed: true }); expect.soft(record.error).toBeUndefined();
      expect.soft(record.captures).toBe(1); expect(record.unchanged).toBe(true); expect(record.files).toEqual(['approved.png']);
    }
  }, 15_000);
});
