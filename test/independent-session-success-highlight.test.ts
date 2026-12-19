import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { candidateRoot, contractReports, testRoot } from './helpers/independent-ui-contract';

describe('independent real Node successful-step screenshot evidence boundary', () => {
  it.each(['action', 'expect-priority', 'no-locator'])('keeps screenshot context and missing-region meaning: %s', async variant => {
    mkdirSync(contractReports, { recursive: true });
    const source = `
      import {readFileSync} from 'node:fs'; const {KernelSession}=await import(process.argv[1]); const variant=process.argv[3],calls=[];
      const action={css:'#action'}, condition={css:'#condition'};
      const adapter={getConnectionState:()=>({connected:true,connectedPort:9123}),listTargets:()=>[{id:'nested',type:'page'}],
        playback:async(script,progress)=>{await progress('completed','running');await progress('completed','pass');return {ok:true}},
        selectTarget:async id=>calls.push({method:'selectTarget',id}),
        locateVisual:async locator=>{calls.push({method:'locateVisual',locator});return {x:10,y:20,width:80,height:40,visible:true,inViewport:true,viewportWidth:320,viewportHeight:200}},
        screenshot:async options=>{calls.push({method:'screenshot',options});return readFileSync(process.argv[2])}};
      const step={id:'completed',source:'agent',target:'nested',...(variant==='no-locator'?{type:'assert',expect:{kind:'titleIs',value:'Owned'}}:variant==='expect-priority'?{type:'assert',locator:action,expect:{kind:'visible',locator:condition}}:{type:'click',locator:action})};
      const session=new KernelSession(adapter,()=>{});const result=await session.playback({schema:'electron-auto-test/step/v1',app:{name:'Owned'},steps:[step]});
      console.log(JSON.stringify({result,calls,run:session.state.run,shots:session.state.script.shots,mode:session.state.mode}));session.dispose();
    `;
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const result = await promisify(execFile)(process.execPath, ['--import', loader, '--input-type=module', '--eval', source, pathToFileURL(join(candidateRoot, 'src/session/kernel-session.ts')).href, join(testRoot, 'test/fixtures/independent-png/red-2x1-stored.png'), variant], { cwd: testRoot, timeout: 10_000, encoding: 'utf8' });
    const observed = JSON.parse(result.stdout.trim()); writeFileSync(join(contractReports, `successful-shot-${variant}.json`), JSON.stringify(observed, null, 2));
    expect(observed.result).toEqual({ ok: true }); expect(observed.mode).toBe('idle');
    if (variant === 'action') {
      // This legacy adapter can supply generic images but cannot confirm an outlined pre-click scene.
      expect(observed.shots.completed).toBeUndefined();
      return;
    }
    expect(observed.calls.filter((call: any) => call.method === 'screenshot')).toHaveLength(1);
    expect(observed.shots.completed).toMatch(/^data:image\/png;base64,/);
    const capture = observed.calls.find((call: any) => call.method === 'screenshot');
    if (variant === 'no-locator') { expect(capture.options).toEqual({ target: 'nested' }); expect(observed.run.error).toBeUndefined(); }
    else expect(capture.options).toEqual({ target: 'nested', highlight: { css: variant === 'action' ? '#action' : '#condition' } });
  });
});
