import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { candidateRoot, contractReports, testRoot } from './helpers/independent-ui-contract';

describe('independent relocation around existing non-container if branches preserves executor effects', () => {
  it.each(['direct-action', 'atomic-sequence', 'while'])('preserves original %s unit and moves one action once on either side', async shape => {
    const source = `
      const {ScriptEditor}=await import(process.argv[1]); const {runScript}=await import(process.argv[2]); const shape=process.argv[3],records=[];
      for(const placement of ['before','after']){
        const original={id:shape==='while'?'inner':'branch',type:'click',source:'agent',locator:{css:'#original'}};
        const branch=shape==='while'?{id:'branch',type:'repeat',source:'agent',control:{kind:'while',loopCount:3},children:[original]}:shape==='atomic-sequence'?{...original,control:{kind:'sequence'}}:original;
        const otherwise={id:'else',type:'click',source:'agent',locator:{css:'#else'}};
        const initial={schema:'electron-auto-test/step/v1',app:{name:'Independent relocation'},steps:[{id:'if',type:'repeat',source:'agent',control:{kind:'if',condition:{kind:'exists',locator:{css:'#condition'}}},children:[branch,otherwise]},{id:'moving',type:'click',source:'agent',locator:{css:'#moving'}}]};
        const frozen=JSON.stringify(initial), edited=ScriptEditor.relocate(initial,'moving','branch',placement),effects=[];let error;
        try{await runScript({query:async()=>({visible:true}),selectTarget:()=>{},click:async locator=>effects.push(locator.css)},edited)}catch(cause){error=String(cause)}
        records.push({placement,edited,effects,error,originalUnchanged:JSON.stringify(initial)===frozen,otherwise});
      }
      console.log(JSON.stringify(records));
    `;
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const result = await promisify(execFile)(process.execPath, ['--import', loader, '--input-type=module', '--eval', source, pathToFileURL(join(candidateRoot, 'src/editor/editor.ts')).href, pathToFileURL(join(candidateRoot, 'src/executor/executor.ts')).href, shape], { cwd: testRoot, timeout: 10_000, encoding: 'utf8' });
    const records = JSON.parse(result.stdout.trim()); mkdirSync(contractReports, { recursive: true });
    writeFileSync(join(contractReports, `relocate-branch-${shape}.json`), JSON.stringify({ candidateRoot, records }, null, 2));
    expect(records).toHaveLength(2);
    for (const record of records) {
      const originals = Array(shape === 'while' ? 3 : 1).fill('#original');
      expect.soft(record.error).toBeUndefined();
      expect.soft(record.effects).toEqual(record.placement === 'before' ? ['#moving', ...originals] : [...originals, '#moving']);
      expect(record.originalUnchanged).toBe(true);
      expect(record.edited.steps).toHaveLength(1); expect(record.edited.steps[0].children).toHaveLength(2);
      expect(record.edited.steps[0].children[1]).toEqual(record.otherwise);
    }
  });
});
