import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const live=process.env.EDITCONTEXT_NATIVE_SELECTION_LIVE==='1';
const reportDir=join(root,'test/reports/editcontext-native-selection-20261106',process.env.EDITCONTEXT_NATIVE_SELECTION_RUN||`run-${Date.now()}-${process.pid}`);
type State={native:boolean;model:string;rendered:string;resultIds:string[];selection:number[];ecText:string;ecSelection:number[];
  updates:Array<{trusted:boolean}>;keys:Array<{trusted:boolean}>;selections:number;deletes:number;changes:number;continues:number;
  chatInputs:number;chatValue:string;prepareMutations:number;postMutations:number;activeId:string;ownerHidden:boolean;ownerReadonly:boolean;
  originalHostConnected:boolean;originalOwnerConnected:boolean;originalOwnerIsCurrent:boolean;originalEcAssociated:boolean;matchedHostIsOriginal:boolean};
type Call={kind:string;key?:string;text?:string};
type Direct={before:State;after:State;steps:Array<{returned:boolean;error?:string;after:State;calls:Call[]}>;calls:Call[];readFaults:number};
type Script={returned:boolean;failedStepId?:string;before:State;after:State;progress:Array<{id:string;status:string}>};
type Case={native:Direct;direct:Direct;script:Script;values?:string[]};
let report:{fatal?:string;cases:Record<string,Case>;runtime:{execArgv:string[]};closed:{exited:boolean;portOpen:boolean}};
const allResults=['editor.fontSize','editor.codeLensFontSize','editor.formatOnSave','files.autoSave'];

describe.runIf(live)('independent native-selection / original subject / real business conditions',()=>{
  beforeAll(async()=>{
    const output=join(reportDir,'native-selection-observation.json');
    const done=await new Promise<{code:number|null;output:string}>((resolveRun,reject)=>{
      const child=spawn(process.execPath,['--import','tsx',join(root,'test/helpers/independent-editcontext-native-selection-probe.mjs')],{
        cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,EDITCONTEXT_NATIVE_SELECTION_OUTPUT:output}});
      let text='';child.stdout.on('data',value=>{text+=String(value);});child.stderr.on('data',value=>{text+=String(value);});
      child.on('error',reject);child.on('exit',code=>resolveRun({code,output:text}));
    });
    expect(done.code,done.output).toBe(0);report=JSON.parse(readFileSync(output,'utf8'));
    expect(report.fatal).toBeUndefined();expect(report.runtime.execArgv).toEqual(['--import','tsx']);
    expect(report.closed).toMatchObject({exited:true,portOpen:false});
  },120000);

  function safe(state:State){
    expect(state.native).toBe(true);expect(state.chatValue).toBe('Chat untouched');expect(state.chatInputs).toBe(0);
    for(const event of [...state.updates,...state.keys])expect(event.trusted).toBe(true);
  }
  function actual(state:State,value:string,results:string[]){safe(state);expect(state.model).toBe(value);expect(state.rendered).toBe(value);expect(state.resultIds).toEqual(results);}
  function count(value:Direct,kind:string){return value.calls.filter(call=>call.kind===kind).length;}
  function normal(value:Direct,requested:string){
    expect(value.steps).toHaveLength(1);expect(value.steps[0].returned,value.steps[0].error).toBe(true);
    actual(value.after,requested,requested===''?allResults:['editor.fontSize','editor.codeLensFontSize']);
    expect(count(value,'selection')).toBe(1);expect(count(value,requested===''?'delete':'text')).toBe(1);
    expect(count(value,requested===''?'text':'delete')).toBe(0);
  }

  it.each(['ignore','partial'])('NS03-%s records the same rejected selection control and fails the actual business assertion',behavior=>{
    const c=report.cases['NS03-'+behavior],wrong=behavior==='ignore'?'themefont size':'thefont size';
    actual(c.native.after,wrong,[]);expect(count(c.native,'text')).toBe(1);
    safe(c.direct.after);expect(count(c.direct,'text')).toBe(1);expect(c.direct.after.model).toBe(c.native.after.model);
    expect(c.script.returned).toBe(false);expect(c.script.failedStepId).toBe('business-0');
    expect(c.script.progress).toContainEqual({id:'fill-0',status:'pass'});
    expect(c.script.progress).toContainEqual({id:'business-0',status:'fail'});expect(c.script.after.continues).toBe(0);
    expect(c.script.after.updates).toHaveLength(1);
  });

  it.each(['ignore-input','transform-input'])('NS04-%s never promotes an ACK or native buffer to business success',mode=>{
    const c=report.cases['NS04-'+mode],wrong=mode==='ignore-input'?'theme':'FONT SIZE';
    actual(c.native.after,wrong,mode==='ignore-input'?[]:['editor.fontSize','editor.codeLensFontSize']);
    safe(c.direct.after);expect(count(c.direct,'text')).toBe(1);expect(c.direct.after.model).toBe(wrong);
    expect(c.script.returned).toBe(false);expect(c.script.failedStepId).toBe('business-0');
    expect(c.script.progress).toContainEqual({id:'fill-0',status:'pass'});
    expect(c.script.progress).toContainEqual({id:'business-0',status:'fail'});expect(c.script.after.continues).toBe(0);
    expect(c.script.after.updates).toHaveLength(1);
  });

  it.each([['NS05-selected-replace','font size'],['NS05-selected-clear','']])('%s works when both selections already cover the model', (id,value)=>{
    const c=report.cases[id];expect(c.direct.before.selection).toEqual([0,5]);expect(c.direct.before.ecSelection).toEqual([0,5]);
    normal(c.native,value);normal(c.direct,value);
  });

  it.each(['NS06-empty-twice','NS06-native-residual-twice'])('%s does not resend to manufacture a text update or model change',id=>{
    const c=report.cases[id];expect(c.direct.before.model).toBe('');
    if(id.includes('residual'))expect(c.direct.before.ecText.length).toBeGreaterThan(0);else expect(c.direct.before.ecText).toBe('');
    for(const path of [c.native,c.direct]){
      expect(path.steps).toHaveLength(2);expect(path.steps.map(step=>step.returned)).toEqual([true,true]);actual(path.after,'',allResults);
      expect(path.after.changes-path.before.changes).toBe(0);expect(path.after.updates.length-path.before.updates.length).toBe(0);
      expect(count(path,'selection')).toBe(2);expect(count(path,'delete')).toBe(2);expect(count(path,'text')).toBe(0);
      expect(path.after.deletes-path.before.deletes).toBe(2);
    }
  });

  it('NS07-value-sequence preserves whole values, whitespace, same-value and empty transitions in one Script',()=>{
    const c=report.cases['NS07-value-sequence'];expect(c.native.steps).toHaveLength(7);
    expect(c.native.steps.map(step=>step.after.model)).toEqual(['a much longer query','x','font size','','',' \t ',' \t ']);
    expect(c.script.returned).toBe(true);actual(c.script.after,' \t ',[]);expect(c.script.after.continues).toBe(7);
    expect(c.script.after.changes).toBe(5);expect(c.script.after.selections).toBe(7);expect(c.script.after.deletes).toBe(2);
    expect(c.script.after.updates).toHaveLength(5);expect(c.script.progress.filter(item=>item.status==='pass')).toHaveLength(14);
  });

  it.each(['chat-focus','hidden-owner','removed-host','new-owner','new-ec','readonly-owner','selection-reply'])('NS08-%s refuses text after preparation fails or changes the original subject',fault=>{
    const c=report.cases['NS08-'+fault],path=c.direct;safe(path.after);
    if(fault==='chat-focus')expect(c.native.after.activeId).toBe('chat');
    if(fault==='hidden-owner')expect(c.native.after.ownerHidden).toBe(true);
    if(fault==='removed-host')expect(c.native.after.originalHostConnected).toBe(false);
    if(fault==='new-owner'){expect(c.native.after.originalOwnerConnected).toBe(false);expect(c.native.after.originalOwnerIsCurrent).toBe(false);expect(c.native.after.activeId).toBe('host');}
    if(fault==='new-ec')expect(c.native.after.originalEcAssociated).toBe(false);
    if(fault==='readonly-owner')expect(c.native.after.ownerReadonly).toBe(true);
    expect(path.steps[0].returned).toBe(false);expect(count(path,'text')).toBe(0);expect(count(path,'delete')).toBe(0);
    expect(count(path,'selection')).toBe(1);expect(path.after.model).toBe(path.before.model);expect(path.after.updates).toHaveLength(0);
    if(fault==='selection-reply')expect(path.steps[0].error).toContain('NS_SELECTION_KEYUP_REPLY_LOST_AFTER_NATIVE_PRESS');
    else {expect(c.native.after.prepareMutations).toBe(1);expect(path.after.prepareMutations).toBe(1);}
  });

  it.each(['new-host','new-ec','identity-read-reply'])('NS09-%s keeps a real once-dispatched effect unconfirmed and never retries',fault=>{
    const c=report.cases['NS09-'+fault],path=c.direct;safe(path.after);
    actual(c.native.after,'font size',['editor.fontSize','editor.codeLensFontSize']);
    if(fault==='new-host')expect(c.native.after.matchedHostIsOriginal).toBe(false);
    if(fault==='new-ec')expect(c.native.after.originalEcAssociated).toBe(false);
    expect(path.steps[0].returned).toBe(false);expect(count(path,'text')).toBe(1);expect(count(path,'delete')).toBe(0);
    expect(count(path,'selection')).toBe(1);actual(path.after,'font size',['editor.fontSize','editor.codeLensFontSize']);
    expect(path.after.updates).toHaveLength(1);expect(path.after.changes).toBe(1);
    if(fault==='identity-read-reply'){expect(path.readFaults).toBeGreaterThan(0);expect(path.steps[0].error).toContain('NS_IDENTITY_READ_REPLY_LOST_AFTER_REAL_READ');}
    else expect(path.after.postMutations).toBe(1);
  });
});
