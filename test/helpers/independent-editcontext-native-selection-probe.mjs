import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EditContextOwnerChrome } from './independent-editcontext-owner-owned-chrome.mjs';
import { nativeSelectionFixture, readNativeSelectionState } from './independent-editcontext-native-selection-fixture.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const sourceRoot=resolve(process.env.EDITCONTEXT_NATIVE_SELECTION_SOURCE_ROOT||root);
const output=resolve(process.env.EDITCONTEXT_NATIVE_SELECTION_OUTPUT||join(root,'test/reports/editcontext-native-selection-20261106',`run-${Date.now()}-${process.pid}`,'native-selection-observation.json'));
const reportDir=dirname(output);mkdirSync(reportDir,{recursive:true});
const targetFile=join(sourceRoot,'src/cdp/targets.ts');
const report={at:new Date().toISOString(),sourceRoot,runtime:{node:process.version,execArgv:process.execArgv},cases:{}};
const owned=new EditContextOwnerChrome();let adapter,fillOnPage,runScript,targetId;
const xpath="//*[@role='dialog']//*[@role='textbox']";
const allResults=['editor.fontSize','editor.codeLensFontSize','editor.formatOnSave','files.autoSave'];
const resultsFor=value=>value===''?allResults:value==='font size'?['editor.fontSize','editor.codeLensFontSize']:[];
const observe=()=>owned.page.evaluate(readNativeSelectionState);

/** Every method delegates to its real Page/Locator/Handle. Only explicitly named replies can be rejected. */
function countedPage(fault){
  const trace={calls:[],afterText:false,readFaults:0},wrapped=new WeakMap(),unwrapped=new WeakMap();
  const selection=/^(?:ControlOrMeta|Control|Meta)\+(?:A|KeyA)$/i;
  const keyboard=new Proxy(owned.page.keyboard,{get(target,key){
    const method=Reflect.get(target,key,target);
    if(key==='insertText')return async text=>{trace.calls.push({kind:'text',text});await target.insertText(text);trace.afterText=true;};
    if(key==='press')return async value=>{
      trace.calls.push({kind:selection.test(value)?'selection':value==='Backspace'?'delete':'other-key',key:value});
      await target.press(value);
      if(selection.test(value)&&fault==='selection-reply')throw new Error('NS_SELECTION_KEYUP_REPLY_LOST_AFTER_NATIVE_PRESS');
      if(value==='Backspace')trace.afterText=true;
    };
    return typeof method==='function'?method.bind(target):method;
  }});
  function wrap(value){
    if(!value||typeof value!=='object'||typeof value.evaluate!=='function')return value;
    if(wrapped.has(value))return wrapped.get(value);
    const proxy=new Proxy(value,{get(target,key){
      if(target===owned.page&&key==='keyboard')return keyboard;
      const member=Reflect.get(target,key,target);
      if(typeof member!=='function')return member;
      return (...args)=>{
        const answer=member.apply(target,args.map(arg=>unwrapped.get(arg)||arg));
        const finish=result=>{
          if(trace.afterText&&fault==='identity-read-reply'&&String(key).startsWith('evaluate')){
            trace.readFaults++;throw new Error('NS_IDENTITY_READ_REPLY_LOST_AFTER_REAL_READ');
          }
          return wrap(result);
        };
        return answer&&typeof answer.then==='function'?answer.then(finish):finish(answer);
      };
    }});
    wrapped.set(value,proxy);unwrapped.set(proxy,value);return proxy;
  }
  return {page:wrap(owned.page),trace};
}

async function setup(options={},residual=false){
  await owned.page.setContent(nativeSelectionFixture(options));
  if(residual){
    await owned.page.locator('#host').focus();await owned.page.keyboard.insertText('font size');
    await owned.page.keyboard.press('ControlOrMeta+A');await owned.page.keyboard.press('Backspace');
  }
  return observe();
}

async function direct(actor,options,values,{residual=false,fault,selectionOnly=false}={}){
  const result={actor,options,before:await setup(options,residual),steps:[]};
  const counted=countedPage(actor==='adapter'?fault:undefined);
  for(const value of values){
    const step={requested:value,before:await observe(),callStart:counted.trace.calls.length};
    try{
      if(actor==='adapter')await fillOnPage(counted.page,{xpath},value);
      else{
        await counted.page.locator('#host').focus();await counted.page.keyboard.press('ControlOrMeta+A');
        if(!selectionOnly){if(value==='')await counted.page.keyboard.press('Backspace');else await counted.page.keyboard.insertText(value);}
      }
      step.returned=true;
    }catch(error){step.returned=false;step.error=error instanceof Error?error.stack:String(error);}
    step.calls=counted.trace.calls.slice(step.callStart);step.after=await observe();result.steps.push(step);
    if(!step.returned)break;
  }
  result.after=await observe();result.calls=counted.trace.calls;result.readFaults=counted.trace.readFaults;return result;
}

function condition(value){
  return `document.querySelector('#query').textContent === ${JSON.stringify(value)} && JSON.stringify([...document.querySelectorAll('#results [data-setting-id]')].map(n=>n.dataset.settingId)) === ${JSON.stringify(JSON.stringify(resultsFor(value)))}`;
}

async function scriptCase(options,values,kind='expect',name='script'){
  const result={options,before:await setup(options),progress:[]},steps=[];
  for(const [index,value] of values.entries()){
    const expectation={kind:'expr',value:condition(value)};
    steps.push({id:`fill-${index}`,type:'fill',source:'agent',target:targetId,locator:{xpath},params:{value},...(kind==='expect'?{expect:expectation}:{})});
    if(kind==='assert')steps.push({id:`business-${index}`,type:'assert',source:'agent',target:targetId,expect:expectation});
    if(kind==='waitUntil')steps.push({id:`business-${index}`,type:'waitUntil',source:'agent',target:targetId,params:{timeoutMs:40,assertion:expectation}});
    steps.push({id:`continue-${index}`,type:'click',source:'agent',target:targetId,locator:{css:'#continue'}});
  }
  const script={schema:'electron-auto-test/step/v2',app:{name:'Independent native-selection editor'},steps};
  result.scriptPath=join(reportDir,name+'.agent.json');writeFileSync(result.scriptPath,JSON.stringify(script,null,2));
  try{await runScript(adapter,script,(id,status)=>result.progress.push({id,status}));result.returned=true;}
  catch(error){result.returned=false;result.error=error instanceof Error?error.stack:String(error);result.failedStepId=error?.stepId;}
  result.after=await observe();return result;
}

try{
  ({fillOnPage}=await import(pathToFileURL(targetFile).href));
  const {PlaywrightCdpAdapter}=await import(pathToFileURL(join(sourceRoot,'src/cdp/adapter.ts')).href);
  ({runScript}=await import(pathToFileURL(join(sourceRoot,'src/executor/executor.ts')).href));
  await owned.start();report.chrome=owned.startEvidence;owned.page.setDefaultTimeout(900);
  adapter=new PlaywrightCdpAdapter();await adapter.connect({port:owned.port});targetId=await owned.nativeTargetId();adapter.selectTarget(targetId);
  for(const behavior of ['ignore','partial']){
    const id='NS03-'+behavior,options={selectionBehavior:behavior};
    report.cases[id]={native:await direct('native',options,['font size']),direct:await direct('adapter',options,['font size']),
      script:await scriptCase(options,['font size'],'assert',id)};
  }
  for(const [behavior,kind] of [['ignore','assert'],['uppercase','waitUntil']]){
    const id=behavior==='ignore'?'NS04-ignore-input':'NS04-transform-input',options={inputBehavior:behavior};
    report.cases[id]={native:await direct('native',options,['font size']),direct:await direct('adapter',options,['font size']),
      script:await scriptCase(options,['font size'],kind,id)};
  }
  for(const [id,value] of [['NS05-selected-replace','font size'],['NS05-selected-clear','']]){
    const options={initial:'theme',initialSelection:'all'};
    report.cases[id]={native:await direct('native',options,[value]),direct:await direct('adapter',options,[value])};
  }
  for(const [id,residual] of [['NS06-empty-twice',false],['NS06-native-residual-twice',true]]){
    const options={initial:''};report.cases[id]={native:await direct('native',options,['',''],{residual}),direct:await direct('adapter',options,['',''],{residual})};
  }
  const values=['a much longer query','x','font size','','',' \t ',' \t '];
  const nativeSequence=await direct('native',{},values);
  report.cases['NS07-value-sequence']={values,native:nativeSequence,script:await scriptCase({},values,'expect','NS07-value-sequence')};
  for(const fault of ['chat-focus','hidden-owner','removed-host','new-owner','new-ec','readonly-owner','selection-reply']){
    const options=fault==='selection-reply'?{}:{prepareFault:fault},id='NS08-'+fault;
    report.cases[id]={native:await direct('native',options,['font size'],{selectionOnly:true}),
      direct:await direct('adapter',options,['font size'],{fault})};
  }
  for(const fault of ['new-host','new-ec','identity-read-reply']){
    const options={initialSelection:'all',...(fault==='identity-read-reply'?{}:{postFault:fault})},id='NS09-'+fault;
    report.cases[id]={native:await direct('native',options,['font size']),direct:await direct('adapter',options,['font size'],{fault})};
  }
}catch(error){report.fatal=error instanceof Error?error.stack:String(error);process.exitCode=1;}
finally{
  try{await adapter?.disconnect();}catch(error){report.disconnectError=String(error);process.exitCode=1;}
  try{await owned.stop();}catch(error){report.closeError=String(error);process.exitCode=1;}
  report.closed=owned.stopEvidence;report.endedAt=new Date().toISOString();writeFileSync(output,JSON.stringify(report,null,2));
  console.log(JSON.stringify({output,fatal:report.fatal,cases:Object.keys(report.cases),closed:report.closed?.exited&&!report.closed?.portOpen}));
}
