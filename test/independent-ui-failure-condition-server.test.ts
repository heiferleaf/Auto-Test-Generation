import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { candidateRoot, contractReports, fullLocator, testRoot } from './helpers/independent-ui-contract';

describe('independent real Node shared failure-scene condition locator boundary', () => {
  it.each(['waitUntil', 'assert-expect'])('captures and locates the actual failed %s condition target before releasing the session', async variant => {
    mkdirSync(contractReports, { recursive: true });
    const source = `
      import {readFileSync} from 'node:fs';
      const {KernelSession}=await import(process.argv[1]);const locator=JSON.parse(process.argv[3]);const calls=[];
      let entered,release,selected;
      const collecting=new Promise(resolve=>{entered=resolve});
      const cameraReady=new Promise(resolve=>{release=resolve});
      const shipments=[];
      const adapter={getConnectionState:()=>({connected:true,connectedPort:9123}),listTargets:()=>[{id:'nested',type:'page'}],
        playback:async(script,progress)=>{
          if(script.steps[0].id==='ship'){shipments.push('parcel-42');return {ok:true}}
          await progress('condition-failed','fail');return {ok:false,failedStepId:'condition-failed',error:'owned condition failed'}
        },
        selectTarget:async id=>{selected=id},screenshot:async options=>{
          calls.push({method:'screenshot',target:options?.target??selected,highlight:options?.highlight});
          entered();await cameraReady;
          const bytes=readFileSync(process.argv[2]);calls.push({method:'captured'});return bytes
        },
        locateVisual:async (value,purpose)=>{calls.push({method:'locateVisual',locator:value,purpose});return {x:30,y:30,width:80,height:40,visible:true,inViewport:true,viewportWidth:320,viewportHeight:200}}};
      const condition={kind:'visible',locator};const step={id:'condition-failed',type:process.argv[4]==='waitUntil'?'waitUntil':'assert',target:'nested',source:'agent',...(process.argv[4]==='waitUntil'?{params:{assertion:condition,timeoutMs:1}}:{expect:condition})};
      const session=new KernelSession(adapter,()=>{});
      const script={schema:'electron-auto-test/step/v1',app:{name:'Owned'},steps:[step]};
      const ship={...script,steps:[{id:'ship',type:'click',source:'agent',target:'nested',locator:{testId:'ship'}}]};
      try {
        const first=session.playback(script);
        await collecting;
        // An independent client reaches the session on a later turn while the camera is still blocked.
        await new Promise(resolve=>setImmediate(resolve));
        const contest=await session.playback(ship).then(result=>({result}),error=>({code:error.code,message:error.message}));
        const during={mode:session.state.mode,shipments:[...shipments],contest,calls:[...calls]};
        release();
        const result=await first;
        const failure=session.state.run.failure;
        const mode=session.state.mode;
        const after=await session.playback(ship);
        console.log(JSON.stringify({result,calls,failure,mode,during,after,shipments}));
      } finally {release();session.dispose()}
    `;
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const scene = join(testRoot, 'test/fixtures/independent-png', variant === 'waitUntil' ? 'red-2x1-stored.png' : 'blue-2x1-stored.png');
    const executed = await promisify(execFile)(process.execPath, ['--import', loader, '--input-type=module', '--eval', source, pathToFileURL(join(candidateRoot, 'src/session/kernel-session.ts')).href, scene, JSON.stringify(fullLocator), variant], { cwd: testRoot, timeout: 10_000, encoding: 'utf8' });
    const observed = JSON.parse(executed.stdout.trim());
    writeFileSync(join(contractReports, `failure-server-${variant}.json`), JSON.stringify(observed, null, 2));
    expect(observed.result).toMatchObject({ ok: false, failedStepId: 'condition-failed' });
    expect(observed.during).toMatchObject({ mode: 'running', shipments: [], contest: { code: 'SESSION_BUSY' } });
    const locate = { method: 'locateVisual', locator: fullLocator, purpose: 'highlight' };
    const screenshot = { method: 'screenshot', target: 'nested' };
    expect(observed.during.calls).toEqual([locate, screenshot]);
    expect(observed.calls).toEqual([locate, screenshot, { method: 'captured' }, locate]);
    expect(observed.failure).toMatchObject({
      stepId: 'condition-failed', target: 'nested', pngBase64: readFileSync(scene).toString('base64'),
      rect: { x: 30, y: 30, width: 80, height: 40 },
    });
    expect(observed.mode).toBe('idle');
    expect(observed.after).toMatchObject({ ok: true });
    expect(observed.shipments).toEqual(['parcel-42']);
  });
});
