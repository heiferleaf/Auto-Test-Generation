import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EditContextOwnerChrome } from './independent-editcontext-owner-owned-chrome.mjs';

const testsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const sourceRoot = resolve(process.env.EDITCONTEXT_OWNER_SOURCE_ROOT || testsRoot);
const outputFile = resolve(process.env.EDITCONTEXT_OWNER_OUTPUT || join(testsRoot, 'test/reports/editcontext-owner-tests-20261106/resolution-removal-observed.json'));
const targetFile = join(sourceRoot, 'src/cdp/targets.ts');
const report = { at: new Date().toISOString(), sourceRoot, runtime: { node: process.version, execArgv: process.execArgv }, cases: {} };
const chrome = new EditContextOwnerChrome();

const fixture = `<!doctype html><meta charset="utf-8"><title>Resolution removal boundary</title>
<style>#owner,.surface{width:821px;height:20px}#search{display:block;width:0;height:20px}#unmount-editor,#chat{margin-top:30px}</style>
<section role="dialog"><div id="owner" role="code"><div class="surface"><div id="search" role="textbox" aria-label="Search" tabindex="0"></div></div></div></section>
<ul id="results"></ul><button id="unmount-editor">Close editor</button><aside aria-label="Chat"><input id="chat" role="textbox" aria-label="Search" value="Chat untouched"></aside>
<script>(()=>{
  const host=document.querySelector('#search'),context=new EditContext({text:'theme',selectionStart:5,selectionEnd:5});host.editContext=context;
  const state=window.removalOracle={host,context,updates:[],resultChanges:0,chatInputs:0,unmountClicks:0};
  const catalog=[{id:'editor.fontSize',search:'font size'},{id:'workbench.colorTheme',search:'color theme'}];
  const render=()=>document.querySelector('#results').replaceChildren(...catalog.filter(item=>item.search.includes(context.text)).map(item=>{const li=document.createElement('li');li.dataset.settingId=item.id;li.textContent=item.id;return li}));
  render();context.addEventListener('textupdate',event=>{state.updates.push({start:event.updateRangeStart,end:event.updateRangeEnd,text:event.text,trusted:event.isTrusted});state.resultChanges++;render()});
  document.querySelector('#unmount-editor').addEventListener('click',()=>{state.unmountClicks++;document.querySelector('#owner')?.remove()});
  document.querySelector('#chat').addEventListener('input',()=>state.chatInputs++);document.querySelector('#chat').focus();
})()</script>`;
async function observe(page) {
  return page.evaluate(() => {
    const state=window.removalOracle;
    return {nativeConstructor:String(EditContext).includes('[native code]'),nativeInstance:state.context instanceof EditContext,
      hostConnected:state.host.isConnected,unmountClicks:state.unmountClicks,text:state.context.text,updates:state.updates,resultChanges:state.resultChanges,
      resultIds:[...document.querySelectorAll('[data-setting-id]')].map(node=>node.dataset.settingId),chatValue:document.querySelector('#chat').value,chatInputs:state.chatInputs};
  });
}

function schedulePage(page, removeAfterRealVisibility, schedule) {
  const wrap = (locator, structural) => new Proxy(locator, {
    get(target,key) {
      if(key==='nth')return index=>wrap(target.nth(index),structural);
      if(key==='locator')return (...args)=>wrap(target.locator(...args),structural);
      if(key==='isVisible')return async (...args)=>{
        const actual=await target.isVisible(...args);
        if(structural&&!schedule.gateReached){
          schedule.gateReached=true;schedule.actualVisibility=actual;
          schedule.hostAtGate=await target.evaluate(node=>({id:node.id,native:node.editContext instanceof EditContext,width:node.getBoundingClientRect().width}));
          if(removeAfterRealVisibility){await page.locator('#unmount-editor').click();schedule.unmountedByRealClick=true}
        }
        return actual;
      };
      if(key==='evaluate')return async (...args)=>{
        try{return await target.evaluate(...args)}catch(error){schedule.realEvaluateErrors.push(error instanceof Error?error.stack:String(error));throw error}
      };
      const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
    },
  });
  return new Proxy(page, {
    get(target,key) {
      if(key==='locator')return selector=>wrap(target.locator(selector),selector.startsWith('xpath='));
      if(key==='getByRole')return (...args)=>wrap(target.getByRole(...args),false);
      const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
    },
  });
}
try {
  const {fillOnPage}=await import(pathToFileURL(targetFile).href);
  await chrome.start();report.chrome=chrome.startEvidence;chrome.page.setDefaultTimeout(1200);
  for(const [id,removeAfterRealVisibility] of [['ECO-R-N01',true],['ECO-R-P01',false]]) {
    await chrome.page.setContent(fixture);
    const schedule={gateReached:false,realEvaluateErrors:[]};
    const observation={schedule,before:await observe(chrome.page)};
    try {
      await fillOnPage(schedulePage(chrome.page,removeAfterRealVisibility,schedule),{xpath:"//*[@role='dialog']//*[@role='textbox']",role:'textbox',name:'Search',textExact:true},'font');
      observation.returned=true;
    }catch(error){observation.returned=false;observation.error=error instanceof Error?error.stack:String(error)}
    observation.after=await observe(chrome.page);report.cases[id]=observation;
  }
}catch(error){report.fatal=error instanceof Error?error.stack:String(error);process.exitCode=1}
finally{
  try{await chrome.stop()}catch(error){report.closeError=String(error);process.exitCode=1}
  report.closed=chrome.stopEvidence;report.endedAt=new Date().toISOString();
  mkdirSync(dirname(outputFile),{recursive:true});writeFileSync(outputFile,JSON.stringify(report,null,2));
  console.log(JSON.stringify({outputFile,cases:Object.keys(report.cases),closed:report.closed?.exited&&!report.closed?.portOpen}));
}
