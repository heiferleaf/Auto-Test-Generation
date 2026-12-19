import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const testsRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const live=process.env.EDITCONTEXT_VISUAL_OWNER_LIVE==='1';
const reportRoot=join(testsRoot,'test/reports/editcontext-visual-owner-tests-20261106',process.env.EDITCONTEXT_VISUAL_OWNER_RUN||`run-${Date.now()}-${process.pid}`);
type Rect={x:number;y:number;width:number;height:number};
type Host={hostRect:Rect;ownerRect:Rect;hostId:string;ownerId:string;nativeInstance:boolean;hostContextSame:boolean;documentSame:boolean;ownerContains:boolean;sameRoot:boolean;text:string;tag:string;role:string;name:string;testId:string;ecText:string|null;selection:number[]|null;hiddenValue:string};
type Observation={nativeConstructor:boolean;dpr:number;viewport:{width:number;height:number};activeId:string;events:Record<string,number>;overlayCount:number;chatValue:string;hosts:Host[]};
type Attempt<T>={returned:boolean;value?:T;error?:string};
type Query={rect:Rect;visible:boolean;role:string;name:string;text:string;tag:string;testId:string};
type Visual=Rect&{visible:boolean;inViewport:boolean;devicePixelRatio:number};
type Png={signature:string;width:number;height:number;blueCounts:Record<string,number>};
type Case={spec:{id:string;outcome:string;inViewport?:boolean;noPixels?:boolean};index:number;before:Observation;afterObservation:Observation;afterFill?:Observation;query:Attempt<Query>;visual:Attempt<Visual>;visibleAssertion:Attempt<{passed:boolean}>;viewportAssertion:Attempt<{passed:boolean}>;hostTextAssertion:Attempt<{passed:boolean}>;pageTextAssertion:Attempt<{passed:boolean}>;screenshot:{returned:boolean;error?:string;png?:Png};fill?:Attempt<unknown>;literalQueries?:Array<{reference:{id:string;rect:Rect;tag:string;text:string;name:string;testId:string};query:Attempt<Query>;visual:Attempt<Visual>}>;captureBoundary?:{before:{dpr:number;width:number;height:number};after:{dpr:number;width:number;height:number}}};
type Report={fatal?:string;runtime:{execArgv:string[]};closed:{exited:boolean;portOpen:boolean};cases:Record<string,Case>};
let report:Report;

describe.runIf(live)('independent EC0 visual owner / native bbox and pixels / actual tsx',()=>{
  beforeAll(async()=>{
    const selected=process.env.EDITCONTEXT_VISUAL_OWNER_CASES?.split(',');
    const scales=selected?.every(id=>id==='VOP09-DPR2')?[2]:selected&&!selected.includes('VOP09-DPR2')?[1]:[1,2];
    const reports:Report[]=[];
    for(const scale of scales){
      const directory=join(reportRoot,`boot-dpr-${scale}`);mkdirSync(directory,{recursive:true});const output=join(directory,'native-observation.json');
      const execution=await new Promise<{code:number|null;stdout:string;stderr:string}>((done,fail)=>{
        const child=spawn(process.execPath,['--import','tsx',join(testsRoot,'test/helpers/independent-editcontext-visual-owner-probe.mjs')],{cwd:testsRoot,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,EDITCONTEXT_VISUAL_OWNER_OUTPUT:output,EDITCONTEXT_VISUAL_OWNER_BOOT_DPR:String(scale)}});
        let stdout='',stderr='';child.stdout.on('data',v=>stdout+=String(v));child.stderr.on('data',v=>stderr+=String(v));child.on('error',fail);child.on('exit',code=>done({code,stdout,stderr}));
      });
      writeFileSync(join(directory,'subprocess.json'),JSON.stringify(execution,null,2));
      expect(execution.code,execution.stdout+'\n'+execution.stderr).toBe(0);
      const part=JSON.parse(readFileSync(output,'utf8')) as Report;
      expect(part.fatal).toBeUndefined();expect(part.closed).toMatchObject({exited:true,portOpen:false});reports.push(part);
    }
    report={...reports[0],cases:Object.assign({},...reports.map(part=>part.cases))};
    expect(report.fatal).toBeUndefined();expect(report.runtime.execArgv).toEqual(['--import','tsx']);
    expect(report.closed).toMatchObject({exited:true,portOpen:false});
  },180000);

  function noObservationEffects(c:Case){
    expect(c.before.nativeConstructor).toBe(true);expect(c.before.activeId).toBe('chat');
    expect(c.afterObservation).toEqual(c.before);expect(c.afterObservation.overlayCount).toBe(0);
    expect(c.afterObservation.chatValue).toBe('Chat untouched');
    expect(Object.values(c.afterObservation.events)).toEqual(Object.values(c.afterObservation.events).map(()=>0));
    for(const h of c.afterObservation.hosts){expect(h.documentSame).toBe(true);expect(h.hostContextSame).toBe(true);expect(h.hiddenValue).toBe('Hidden fallback untouched');}
  }
  function nativeIdentity(c:Case){
    const h=c.before.hosts[c.index];expect(h.nativeInstance).toBe(true);expect(h.hostRect.width).toBe(0);expect(h.hostRect.height).toBe(20);
    expect(h.ownerContains).toBe(true);expect(h.sameRoot).toBe(true);expect(h.ownerRect.width).toBe(420);expect(h.ownerRect.height).toBe(60);
    expect(c.query.returned,c.query.error).toBe(true);expect(c.query.value).toMatchObject({tag:h.tag,role:h.role,name:h.name,text:h.text,testId:h.testId});
  }
  function correctPng(c:Case,which:'owner'|'host'|'none'){
    expect(c.screenshot.returned,c.screenshot.error).toBe(true);const png=c.screenshot.png!;
    expect(png.signature).toBe('89504e470d0a1a0a');expect(png.width).toBe(1200*c.before.dpr);expect(png.height).toBe(800*c.before.dpr);
    expect(png.blueCounts.chat).toBe(0);expect(png.blueCounts.ordinary).toBe(0);
    if(which==='none'){
      expect(png.blueCounts.owner).toBe(0);
      if(c.before.hosts.length>1)expect(png.blueCounts.otherOwner).toBe(0);
      return;
    }
    expect(png.blueCounts[which]).toBeGreaterThanOrEqual(c.spec.inViewport===false?5:10);
    if(which==='owner'&&png.blueCounts.otherOwner!==undefined)expect(png.blueCounts.otherOwner).toBe(0);
  }

  const ownerCases=['VOP01-native-EC0','VOP04-owner-A','VOP04-owner-B','VOP08-shadow','VOP09-partial','VOP09-offscreen','VOP09-DPR2'];
  it.each(ownerCases)('%s projects the explicitly referenced local owner while retaining original host identity',id=>{
    const c=report.cases[id];noObservationEffects(c);nativeIdentity(c);const box=c.before.hosts[c.index].ownerRect;
    expect(c.query.value!.rect).toEqual(box);expect(c.query.value!.visible).toBe(true);
    expect(c.visual.returned,c.visual.error).toBe(true);expect(c.visual.value).toMatchObject({...box,visible:true,inViewport:c.spec.inViewport!==false,devicePixelRatio:c.before.dpr});
    expect(c.visibleAssertion.value).toEqual({passed:true});expect(c.viewportAssertion.value).toEqual({passed:c.spec.inViewport!==false});
    correctPng(c,c.spec.noPixels?'none':'owner');
  });

  for(const at of ['host','owner','outer','shadowOuter'])for(const attr of ['readonly','disabled','aria-readonly','aria-disabled'])it(`VOP02 ${at} ${attr}: visible editor remains visible, fill is rejected before any effect`,()=>{
    const c=report.cases[`VOP02-${at}-${attr}`];noObservationEffects(c);nativeIdentity(c);
    expect(c.fill?.returned,c.fill?.error).toBe(false);expect(c.fill?.error).toMatch(/FILL|editable|read.?only|disabled|不可操作/i);expect(c.afterFill).toEqual(c.before);
    expect(c.query.value).toMatchObject({rect:c.before.hosts[0].ownerRect,visible:true});expect(c.visual.value).toMatchObject({...c.before.hosts[0].ownerRect,visible:true,inViewport:true});
    expect(c.visibleAssertion.value).toEqual({passed:true});expect(c.viewportAssertion.value).toEqual({passed:true});correctPng(c,'owner');
  });

  it('VOP03 nonzero EC keeps its own literal box instead of widening to the owner',()=>{
    const c=report.cases['VOP03-nonzero-EC'];noObservationEffects(c);expect(c.before.hosts[0].hostRect.width).toBe(160);
    expect(c.query.value).toMatchObject({rect:c.before.hosts[0].hostRect,visible:true});expect(c.visual.value).toMatchObject({...c.before.hosts[0].hostRect,visible:true});correctPng(c,'host');
  });
  it('VOP03 literal ordinary objects retain their own native bbox and host text inside code or shadow trees',()=>{
    const c=report.cases['VOP03-literal-objects'];noObservationEffects(c);
    expect(c.literalQueries?.map(item=>item.reference.id)).toEqual(['literalInput','literalEditable','literalP','literalI','literalSpan','literalDisabled','literalShadow']);
    for(const {reference,query,visual}of c.literalQueries!){
      expect(reference.rect.width).toBeGreaterThan(0);expect(reference.rect.height).toBeGreaterThan(0);
      expect(query.returned,query.error).toBe(true);expect(query.value).toMatchObject({rect:reference.rect,visible:true,tag:reference.tag,name:reference.name,text:reference.text,testId:reference.testId});
      expect(visual.returned,visual.error).toBe(true);expect(visual.value).toMatchObject({...reference.rect,visible:true,inViewport:true});
    }
  });
  it('VOP09 launch-level DPR2 remains native DPR2 at capture entry, return and PNG dimensions',()=>{
    const c=report.cases['VOP09-DPR2'];expect(c.before.dpr).toBe(2);expect(c.afterObservation.dpr).toBe(2);
    expect(c.captureBoundary).toMatchObject({before:{dpr:2,width:1200,height:800},after:{dpr:2,width:1200,height:800}});
    expect(c.screenshot.png).toMatchObject({width:2400,height:1600});
  });
  it.each(['VOP03-zero-noEC','VOP06-no-owner','VOP08-outside-shadow'])('%s cannot borrow another visible box',id=>{
    const c=report.cases[id];noObservationEffects(c);expect(c.query.value?.visible).toBe(false);expect(c.query.value?.rect.width).toBe(0);expect(c.visual.value?.visible).toBe(false);
    expect(c.visibleAssertion.value).toEqual({passed:false});expect(c.viewportAssertion.value).toEqual({passed:false});correctPng(c,'none');
  });
  for(const at of ['host','owner','outer','shadowOuter'])for(let restriction=0;restriction<8;restriction++)it(`VOP07 ${at} restriction ${restriction} rejects projection without observation effects`,()=>{
    const c=report.cases[`VOP07-${at}-${restriction}`];noObservationEffects(c);expect(c.query.value?.visible).toBe(false);expect(c.visual.value?.visible).toBe(false);
    expect(c.visibleAssertion.value).toEqual({passed:false});expect(c.viewportAssertion.value).toEqual({passed:false});correctPng(c,'none');
  });
  for(const owner of ['same-owner','separate-owner'])for(const kind of ['css','xpath','semantic'])it(`VOP05 ${owner} ${kind}: two distinct hosts cannot be merged into a unique visual certificate`,()=>{
    const c=report.cases[`VOP05-${owner}-${kind}`];noObservationEffects(c);expect(c.before.hosts.map(h=>h.hostId)).toEqual(['hostA','hostB']);
    if(c.query.returned){expect(c.query.value?.visible).toBe(false);expect(c.query.value?.rect.width??0).toBe(0);}
    if(c.visual.returned){expect(c.visual.value?.visible).toBe(false);expect(c.visual.value?.width??0).toBe(0);}
    correctPng(c,'none');
  });
  it('VOP10 host-scoped text never borrows the owner label or private EditContext buffer',()=>{
    const c=report.cases['VOP01-native-EC0'];expect(c.before.hosts[0]).toMatchObject({text:'',ecText:'native buffer remains private'});
    expect(c.query.value?.text).toBe('');expect(c.hostTextAssertion.value).toEqual({passed:false});expect(c.pageTextAssertion.value).toEqual({passed:true});
  });
});
