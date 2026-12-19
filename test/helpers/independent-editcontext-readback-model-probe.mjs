import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EditContextOwnerChrome } from './independent-editcontext-owner-owned-chrome.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const sourceRoot = resolve(process.env.EDITCONTEXT_READBACK_SOURCE_ROOT || repoRoot);
const targetFile = join(sourceRoot, 'src/cdp/targets.ts');
const outputFile = resolve(process.env.EDITCONTEXT_READBACK_OUTPUT || join(repoRoot, 'test/reports/editcontext-readback-model-regression-20261106', `run-${Date.now()}-${process.pid}`, 'native-model-observation.json'));
const reportRoot = dirname(outputFile);
mkdirSync(reportRoot, { recursive: true });
const report = { at: new Date().toISOString(), runtime: { node: process.version, execArgv: process.execArgv },
  sourceRoot, cases: {} };
const owned = new EditContextOwnerChrome();
let adapter;

function fixture(initial) {
  return `<!doctype html><meta charset="utf-8"><title>Independent application-model EditContext</title>
<style>#owner{width:821px;height:20px;position:relative}#host{display:block;width:0;height:20px;outline:none}#query{position:absolute;top:0;left:0;white-space:pre}#results{margin-top:25px}#chat{margin-top:30px}</style>
<section role="dialog"><div id="owner" role="code"><div><div id="host" tabindex="0" role="textbox" aria-label="Settings search"></div></div><span id="query"></span></div><ul id="results"></ul></section>
<input id="chat" value="Chat untouched"><button id="continue">Continue</button>
<script>
(() => {
  const initial = ${JSON.stringify(initial)};
  const host = document.querySelector('#host');
  const ec = new EditContext({text: initial, selectionStart: initial.length, selectionEnd: initial.length});
  host.editContext = ec;
  const app = window.modelOracle = {
    model: initial, start: initial.length, end: initial.length,
    cachedText: initial, cachedStart: initial.length, cachedEnd: initial.length,
    changes: 0, deletes: 0, chatInputs: 0, continues:0, updates: [], keys: [], timeline: [],
  };
  const capture = label => app.timeline.push({label, model: app.model, modelSelection: [app.start,app.end],
    ecText: ec.text, ecSelection: [ec.selectionStart,ec.selectionEnd], cachedText: app.cachedText,
    cachedSelection: [app.cachedStart,app.cachedEnd]});
  const catalog = [
    {id:'editor.fontSize', words:'font size'}, {id:'editor.codeLensFontSize',words:'code lens font size'},
    {id:'editor.formatOnSave',words:'format on save'}, {id:'files.autoSave',words:'auto save'}
  ];
  const render = () => {
    document.querySelector('#query').textContent = app.model;
    const matched = catalog.filter(item => item.words.includes(app.model.toLowerCase()));
    document.querySelector('#results').replaceChildren(...matched.map(item => {
      const li=document.createElement('li'); li.dataset.settingId=item.id; li.textContent=item.id; return li;
    }));
  };
  // This application owns model selection. EC receives the selected line's text and selection.
  // Keeping an old model-text length for replacement mirrors the confirmed application sync structure.
  const synchronize = () => {
    capture('before-model-to-ec');
    if (app.model !== app.cachedText) {
      ec.updateText(0,app.cachedText.length,app.model);
      app.cachedText=app.model;
    }
    if (app.start !== app.cachedStart || app.end !== app.cachedEnd) ec.updateSelection(app.start,app.end);
    app.cachedStart=app.start; app.cachedEnd=app.end;
    render(); capture('after-model-to-ec');
  };
  const apply = (start,end,text,delta=0) => {
    const from=Math.max(0,Math.min(start,app.model.length));
    const to=Math.max(from,Math.min(end,app.model.length));
    const next=app.model.slice(0,from)+text+app.model.slice(to);
    if(next!==app.model) app.changes++;
    app.model=next; app.start=app.end=Math.max(0,Math.min(next.length,from+text.length+delta));
    synchronize();
  };
  ec.addEventListener('textupdate', event => {
    capture('native-textupdate-entry');
    app.updates.push({text:event.text,start:event.updateRangeStart,end:event.updateRangeEnd,
      selection:[event.selectionStart,event.selectionEnd],trusted:event.isTrusted,ecTextAtEntry:ec.text});
    const oldStart=app.cachedStart, oldEnd=app.cachedEnd;
    app.cachedStart=event.selectionStart; app.cachedEnd=event.selectionEnd;
    const preceding=Math.max(0,oldStart-event.updateRangeStart);
    const following=Math.max(0,event.updateRangeEnd-oldEnd);
    const prefix=oldStart<event.updateRangeStart?ec.text.slice(oldStart,event.updateRangeStart):'';
    const suffix=oldEnd>event.updateRangeEnd?ec.text.slice(event.updateRangeEnd,oldEnd):'';
    const delta=oldStart===oldEnd && event.selectionStart===event.selectionEnd
      ?event.selectionStart-event.updateRangeStart-event.text.length:0;
    apply(app.start-preceding,app.end+following,prefix+event.text+suffix,delta);
  });
  host.addEventListener('keydown', event => {
    app.keys.push({key:event.key,ctrl:event.ctrlKey,trusted:event.isTrusted,modelSelection:[app.start,app.end],
      ecSelection:[ec.selectionStart,ec.selectionEnd]});
    if(event.ctrlKey && event.key.toLowerCase()==='a') {
      event.preventDefault(); app.start=0; app.end=app.model.length; synchronize();
    } else if(event.key==='Backspace') {
      event.preventDefault(); app.deletes++;
      const from=Math.min(app.start,app.end), to=Math.max(app.start,app.end);
      apply(from===to?Math.max(0,from-1):from,to,'');
    }
  });
  document.querySelector('#chat').addEventListener('input',()=>app.chatInputs++);
  document.querySelector('#continue').addEventListener('click',()=>app.continues++);
  render(); capture('initialized'); document.querySelector('#chat').focus();
})();
</script>`;
}

async function observe() {
  return owned.page.evaluate(() => {
    const app=window.modelOracle, host=document.querySelector('#host'), ec=host.editContext;
    return { nativeInstance: ec instanceof EditContext, nativeConstructor:String(EditContext).includes('[native code]'),
      hostWidth:host.getBoundingClientRect().width, ownerWidth:document.querySelector('#owner').getBoundingClientRect().width,
      model:app.model, modelSelection:[app.start,app.end], rendered:document.querySelector('#query').textContent,
      resultIds:[...document.querySelectorAll('#results [data-setting-id]')].map(node=>node.dataset.settingId),
      ecText:ec.text, ecSelection:[ec.selectionStart,ec.selectionEnd], changes:app.changes,deletes:app.deletes,
      updates:app.updates,keys:app.keys,timeline:app.timeline,chatInputs:app.chatInputs,chatValue:document.querySelector('#chat').value,
      continues:app.continues };
  });
}

async function call(fillOnPage,value) {
  const result={requested:value,before:await observe()};
  try { await fillOnPage(owned.page,{xpath:"//*[@role='dialog']//*[@role='textbox']"},value); result.returned=true; }
  catch(error) { result.returned=false; result.error=error instanceof Error?error.stack:String(error); }
  result.after=await observe(); return result;
}

try {
  const {fillOnPage}=await import(pathToFileURL(targetFile).href);
  const {PlaywrightCdpAdapter}=await import(pathToFileURL(join(sourceRoot,'src/cdp/adapter.ts')).href);
  const {runScript}=await import(pathToFileURL(join(sourceRoot,'src/executor/executor.ts')).href);
  await owned.start(); report.chrome=owned.startEvidence;
  adapter=new PlaywrightCdpAdapter(); await adapter.connect({port:owned.port});
  const targetId=await owned.nativeTargetId(); adapter.selectTarget(targetId);
  await owned.page.setContent(fixture('font size'));
  report.cases['ECM-C01']=await call(fillOnPage,'');
  await owned.page.setContent(fixture(''));
  const initial=await call(fillOnPage,'font size');
  report.cases['ECM-C02']={initial,clear:await call(fillOnPage,'')};
  await owned.page.setContent(fixture('font size'));
  const reference={before:await observe()};
  await owned.page.locator('#host').focus();
  await owned.page.keyboard.press('Control+A');
  await owned.page.keyboard.press('Backspace');
  reference.after=await observe(); report.cases['ECM-P01']=reference;
  await owned.page.setContent(fixture(''));
  const diagnosis=await call(fillOnPage,'font size');
  diagnosis.samples=[{offsetMs:0,data:await observe()}];
  const started=Date.now();
  for(const offsetMs of [200,1000]) {
    await new Promise(done=>setTimeout(done,Math.max(0,offsetMs-(Date.now()-started))));
    diagnosis.samples.push({offsetMs,actualElapsedMs:Date.now()-started,data:await observe()});
  }
  report.cases['ECM-D01']=diagnosis;
  for(const [id,initial] of [['ECM-C03',''],['ECM-C04','theme']]) {
    await owned.page.setContent(fixture(initial));
    const result={before:await observe(),progress:[]};
    const script={schema:'electron-auto-test/step/v2',app:{name:'Independent native application-model fixture'},steps:[
      {id:'replace-query',type:'fill',source:'agent',target:targetId,
        locator:{xpath:"//*[@role='dialog']//*[@role='textbox']"},params:{value:'font size'}},
      {id:'query-results-confirmed',type:'assert',source:'agent',target:targetId,
        expect:{kind:'expr',value:"document.querySelector('#query').textContent === 'font size' && document.querySelectorAll('#results [data-setting-id]').length === 2 && !document.querySelector('#results [data-setting-id=\"editor.formatOnSave\"]')"}},
      {id:'continue-once',type:'click',source:'agent',target:targetId,locator:{css:'#continue'}}
    ]};
    result.scriptFile=join(reportRoot,id.toLowerCase()+'.agent.json');
    writeFileSync(result.scriptFile,JSON.stringify(script,null,2));
    try { await runScript(adapter,script,(stepId,status)=>result.progress.push({stepId,status}));result.returned=true; }
    catch(error) { result.returned=false;result.error=error instanceof Error?error.stack:String(error);result.failedStepId=error?.stepId; }
    result.after=await observe(); report.cases[id]=result;
  }
  await owned.page.setContent(fixture(''));
  const typed={before:await observe()};
  await owned.page.locator('#host').focus(); await owned.page.keyboard.type('font size');
  typed.after=await observe();report.cases['ECM-D02']=typed;
} catch(error) { report.fatal=error instanceof Error?error.stack:String(error); process.exitCode=1; }
finally {
  try { await adapter?.disconnect(); } catch(error) { report.disconnectError=String(error);process.exitCode=1; }
  try { await owned.stop(); } catch(error) { report.closeError=String(error);process.exitCode=1; }
  report.closed=owned.stopEvidence; report.endedAt=new Date().toISOString();
  mkdirSync(dirname(outputFile),{recursive:true});writeFileSync(outputFile,JSON.stringify(report,null,2));
  console.log(JSON.stringify({outputFile,fatal:report.fatal,closed:report.closed?.exited&&!report.closed?.portOpen}));
}
