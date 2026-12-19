import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EditContextOwnerChrome } from './independent-editcontext-owner-owned-chrome.mjs';

const testsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const sourceRoot = resolve(process.env.EDITCONTEXT_OWNER_SOURCE_ROOT || testsRoot);
const outputFile = resolve(process.env.EDITCONTEXT_OWNER_OUTPUT || join(testsRoot, 'test/reports/editcontext-owner-tests-20261106/rejected-fallback-observed.json'));
const adapterFile = join(sourceRoot, 'src/cdp/adapter.ts');
const report = { at: new Date().toISOString(), sourceRoot, runtime: { node: process.version, execArgv: process.execArgv }, cases: {} };
const chrome = new EditContextOwnerChrome();
let adapter;

function fixture(readonly) {
  return `<!doctype html><meta charset="utf-8"><title>Rejected local EditContext owner</title>
<style>#owner,.surface{width:821px;height:20px}#search{width:0;height:20px}#chat{margin-top:30px}</style>
<section role="dialog" id="settings"><div id="owner" role="code" ${readonly ? 'aria-readonly="true"' : ''}><div class="surface"><div id="search" role="textbox" aria-label="Search" tabindex="0"></div></div></div></section>
<ul id="results"></ul><aside aria-label="Chat"><input id="chat" role="textbox" aria-label="Search" value="Chat untouched"></aside>
<script>(()=>{
  const host=document.querySelector('#search');
  const context=new EditContext({text:'theme',selectionStart:5,selectionEnd:5});host.editContext=context;
  const state=window.rejectedOwnerOracle={host,context,updates:[],resultChanges:0,chatInputs:0};
  const catalog=[{id:'editor.fontSize',search:'font size'},{id:'workbench.colorTheme',search:'color theme'}];
  const render=()=>document.querySelector('#results').replaceChildren(...catalog.filter(item=>item.search.includes(context.text)).map(item=>{const li=document.createElement('li');li.dataset.settingId=item.id;li.textContent=item.id;return li}));
  render();
  context.addEventListener('textupdate',event=>{state.updates.push({start:event.updateRangeStart,end:event.updateRangeEnd,text:event.text,trusted:event.isTrusted});state.resultChanges++;render()});
  document.querySelector('#chat').addEventListener('input',()=>state.chatInputs++);
  document.querySelector('#chat').focus();
})()</script>`;
}
async function observe(page) {
  return page.evaluate(() => {
    const state = window.rejectedOwnerOracle, host = state.host, owner = host.parentElement.parentElement;
    const r = host.getBoundingClientRect(), o = owner.getBoundingClientRect();
    return { nativeConstructor: String(EditContext).includes('[native code]'), nativeInstance: state.context instanceof EditContext,
      xpathCount: document.evaluate("//*[@role='dialog']//*[@role='textbox']",document,null,XPathResult.ORDERED_NODE_SNAPSHOT_TYPE).snapshotLength,
      sameNameCount: document.querySelectorAll('[role="textbox"][aria-label="Search"]').length,
      ownerRole: owner.getAttribute('role'), ownerReadonly: owner.getAttribute('aria-readonly'),
      hostRect: { width:r.width,height:r.height }, ownerRect: { width:o.width,height:o.height },
      text:state.context.text,updates:state.updates,resultChanges:state.resultChanges,
      resultIds:[...document.querySelectorAll('[data-setting-id]')].map(node=>node.dataset.settingId),
      chatValue:document.querySelector('#chat').value,chatInputs:state.chatInputs };
  });
}
try {
  const { PlaywrightCdpAdapter } = await import(pathToFileURL(adapterFile).href);
  await chrome.start();report.chrome=chrome.startEvidence;
  adapter=new PlaywrightCdpAdapter();await adapter.connect({port:chrome.port});adapter.selectTarget(await chrome.nativeTargetId());
  for(const [id,readonly] of [['ECO-N08',true],['ECO-P03',false]]) {
    await chrome.page.setContent(fixture(readonly));
    const observation={before:await observe(chrome.page)};
    try {
      await adapter.fill({xpath:"//*[@role='dialog']//*[@role='textbox']",role:'textbox',name:'Search',textExact:true},'font');
      observation.returned=true;
    } catch(error) {observation.returned=false;observation.error=error instanceof Error?error.stack:String(error)}
    observation.after=await observe(chrome.page);report.cases[id]=observation;
  }
} catch(error) {report.fatal=error instanceof Error?error.stack:String(error);process.exitCode=1}
finally {
  try {await adapter?.disconnect()} catch(error) {report.disconnectError=String(error);process.exitCode=1}
  try {await chrome.stop()} catch(error) {report.closeError=String(error);process.exitCode=1}
  report.closed=chrome.stopEvidence;report.endedAt=new Date().toISOString();
  mkdirSync(dirname(outputFile),{recursive:true});writeFileSync(outputFile,JSON.stringify(report,null,2));
  console.log(JSON.stringify({outputFile,cases:Object.keys(report.cases),closed:report.closed?.exited&&!report.closed?.portOpen}));
}
