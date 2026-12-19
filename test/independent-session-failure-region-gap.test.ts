import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { candidateRoot, contractReports, testRoot } from './helpers/independent-ui-contract';

describe('independent shared failure PNG with explicitly unavailable element-region evidence', () => {
  it.each(['whole-page', 'invisible'])('retains real PNG and explains %s region absence without fabricating a rect', async variant => {
    mkdirSync(contractReports, { recursive: true });
    const source = `
      import {readFileSync} from 'node:fs';const {KernelSession}=await import(process.argv[1]);const calls=[],variant=process.argv[3];
      const adapter={getConnectionState:()=>({connected:true,connectedPort:9123}),listTargets:()=>[{id:'nested',type:'page'}],
        playback:async(script,progress)=>{await progress('failed','fail');return {ok:false,failedStepId:'failed',error:'owned condition failed'}},
        selectTarget:async id=>calls.push({method:'selectTarget',id}),screenshot:async options=>{calls.push({method:'screenshot',options});return readFileSync(process.argv[2])},
        locateVisual:async locator=>{calls.push({method:'locateVisual',locator});return {x:0,y:0,width:0,height:0,visible:false,inViewport:false}}};
      const assertion=variant==='whole-page'?{kind:'textContains',value:'尚未出现'}:{kind:'visible',locator:{css:'#gone'}};
      const session=new KernelSession(adapter,()=>{});const result=await session.playback({schema:'electron-auto-test/step/v1',app:{name:'Owned'},steps:[{id:'failed',type:'waitUntil',source:'agent',target:'nested',params:{assertion,timeoutMs:1}}]});
      console.log(JSON.stringify({result,calls,failure:session.state.run.failure,mode:session.state.mode}));session.dispose();
    `;
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const result = await promisify(execFile)(process.execPath, ['--import', loader, '--input-type=module', '--eval', source, pathToFileURL(join(candidateRoot, 'src/session/kernel-session.ts')).href, join(testRoot, 'test/fixtures/independent-png/red-2x1-stored.png'), variant], { cwd: testRoot, timeout: 10_000, encoding: 'utf8' });
    const observed = JSON.parse(result.stdout.trim()); writeFileSync(join(contractReports, `failure-region-gap-${variant}.json`), JSON.stringify(observed, null, 2));
    expect(observed.result).toMatchObject({ ok: false, failedStepId: 'failed' }); expect(observed.mode).toBe('idle');
    expect(observed.failure.pngBase64).toBeTruthy(); expect(observed.failure.rect).toBeUndefined();
    expect(observed.failure.error).toMatch(/整页|目标|高亮|定位|不可见|不可用|unavailable|visible|locator/i);
    expect(observed.calls.filter((call: any) => call.method === 'screenshot')).toHaveLength(1);
    expect(observed.calls.filter((call: any) => call.method === 'locateVisual')).toHaveLength(variant === 'invisible' ? 1 : 0);
  });
});
