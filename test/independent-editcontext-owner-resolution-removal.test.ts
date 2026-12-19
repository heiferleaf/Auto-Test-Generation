import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const testsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const live = process.env.EDITCONTEXT_OWNER_LIVE === '1';
const reportRoot = join(testsRoot, 'test/reports/editcontext-owner-tests-20261106', process.env.EDITCONTEXT_OWNER_RUN || 'observed');
type Observation={nativeConstructor:boolean;nativeInstance:boolean;hostConnected:boolean;unmountClicks:number;text:string;updates:Array<{start:number;end:number;text:string;trusted:boolean}>;resultChanges:number;resultIds:string[];chatValue:string;chatInputs:number};
type ObservedCase={returned:boolean;error?:string;before:Observation;after:Observation;schedule:{gateReached:boolean;actualVisibility:boolean;hostAtGate:{id:string;native:boolean;width:number};unmountedByRealClick?:boolean;realEvaluateErrors:string[]}};
let report:{fatal?:string;cases:Record<string,ObservedCase>;runtime:{execArgv:string[]};closed:{exited:boolean;portOpen:boolean}};

describe.runIf(live)('native EditContext resolution subject survives application unmount failure semantics',()=>{
  beforeAll(async()=>{
    mkdirSync(reportRoot,{recursive:true});const outputFile=join(reportRoot,'resolution-removal-observation.json');
    const result=await new Promise<{code:number|null;out:string}>((done,reject)=>{
      const child=spawn(process.execPath,['--import','tsx',join(testsRoot,'test/helpers/independent-editcontext-owner-resolution-removal-probe.mjs')],{cwd:testsRoot,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,EDITCONTEXT_OWNER_OUTPUT:outputFile}});
      let out='';child.stdout.on('data',value=>{out+=String(value)});child.stderr.on('data',value=>{out+=String(value)});child.on('error',reject);child.on('exit',code=>done({code,out}));
    });
    expect(result.code,result.out).toBe(0);report=JSON.parse(readFileSync(outputFile,'utf8'));expect(report.fatal).toBeUndefined();expect(report.runtime.execArgv).toEqual(['--import','tsx']);expect(report.closed).toMatchObject({exited:true,portOpen:false});
  },45000);

  it('ECO-R-N01 fails closed after the application removes the resolved native host and real owner evaluation times out',()=>{
    const observed=report.cases['ECO-R-N01'];
    expect(observed.before).toMatchObject({nativeConstructor:true,nativeInstance:true,hostConnected:true,text:'theme',updates:[],resultIds:['workbench.colorTheme'],chatValue:'Chat untouched',chatInputs:0,unmountClicks:0});
    expect(observed.schedule).toMatchObject({gateReached:true,actualVisibility:false,hostAtGate:{id:'search',native:true,width:0},unmountedByRealClick:true});
    expect(observed.schedule.realEvaluateErrors).toHaveLength(1);expect(observed.schedule.realEvaluateErrors[0]).toMatch(/Timeout.*1200ms|1200ms.*exceeded/s);
    expect(observed.returned,'An owner read failure after identifying this native subject must not redirect into Chat').toBe(false);
    expect(observed.error).toMatch(/FILL|Timeout|不可操作|目标|编辑/i);
    expect(observed.after).toMatchObject({hostConnected:false,unmountClicks:1,text:'theme',updates:[],resultChanges:0,resultIds:['workbench.colorTheme'],chatValue:'Chat untouched',chatInputs:0});
  });

  it('ECO-R-P01 preserves the same native owner fill when the transparent scheduler leaves the application mounted',()=>{
    const observed=report.cases['ECO-R-P01'];
    expect(observed.schedule).toMatchObject({gateReached:true,actualVisibility:false,hostAtGate:{id:'search',native:true,width:0},realEvaluateErrors:[]});
    expect(observed.returned,observed.error).toBe(true);
    expect(observed.after).toMatchObject({nativeInstance:true,hostConnected:true,unmountClicks:0,text:'font',resultChanges:1,resultIds:['editor.fontSize'],chatValue:'Chat untouched',chatInputs:0});
    expect(observed.after.updates).toEqual([{start:0,end:5,text:'font',trusted:true}]);
  });
});
