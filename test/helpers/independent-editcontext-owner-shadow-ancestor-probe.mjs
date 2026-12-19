import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EditContextOwnerChrome } from './independent-editcontext-owner-owned-chrome.mjs';

const testsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const sourceRoot = resolve(process.env.EDITCONTEXT_OWNER_SOURCE_ROOT || testsRoot);
const outputFile = resolve(process.env.EDITCONTEXT_OWNER_OUTPUT || join(testsRoot, 'test/reports/editcontext-owner-tests-20261106/shadow-ancestor-observed.json'));
const adapterFile = join(sourceRoot, 'src/cdp/adapter.ts');
const report = { at: new Date().toISOString(), sourceRoot, runtime: { node: process.version, execArgv: process.execArgv }, cases: {} };
const chrome = new EditContextOwnerChrome();
let adapter;

function fixture(mode) {
  return `<!doctype html><meta charset="utf-8"><title>Shadow ancestor EditContext owner</title>
<style>#outer,#shadow-app{display:block;width:900px;min-height:60px}#outer[hidden]{display:none}#chat{margin-top:40px}</style>
<section id="outer"><div id="shadow-app"></div></section>
<aside aria-label="Chat"><input id="chat" role="textbox" aria-label="Search" value="Chat untouched"></aside>
<script>(()=>{
  const mode=${JSON.stringify(mode)};
  const shell=document.querySelector('#shadow-app'),outer=document.querySelector('#outer');
  if(mode==='host-aria-hidden')shell.setAttribute('aria-hidden','true');
  if(mode==='host-aria-readonly')shell.setAttribute('aria-readonly','true');
  if(mode==='host-aria-disabled')shell.setAttribute('aria-disabled','true');
  if(mode==='ancestor-inert')outer.setAttribute('inert','');
  if(mode==='ancestor-hidden')outer.setAttribute('hidden','');
  if(mode==='ancestor-aria-readonly')outer.setAttribute('aria-readonly','true');
  if(mode==='ancestor-aria-disabled')outer.setAttribute('aria-disabled','true');
  const root=shell.attachShadow({mode:'open'});
  root.innerHTML='<style>#owner,.surface{width:821px;height:20px}#search-host{display:block;width:0;height:20px}</style><section role="dialog" id="settings"><div id="owner" role="code"><div class="surface"><div id="search-host" role="textbox" aria-label="Search" tabindex="0"></div></div></div><ul id="results"></ul></section>';
  const host=root.querySelector('#search-host'),owner=root.querySelector('#owner');
  const context=new EditContext({text:'theme',selectionStart:5,selectionEnd:5});host.editContext=context;
  const state=window.shadowAncestorOracle={root,shell,outer,host,owner,context,updates:[],resultChanges:0,chatInputs:0};
  const catalog=[{id:'editor.fontSize',search:'font size'},{id:'workbench.colorTheme',search:'color theme'}];
  const render=()=>root.querySelector('#results').replaceChildren(...catalog.filter(item=>item.search.includes(context.text)).map(item=>{const li=document.createElement('li');li.dataset.settingId=item.id;li.textContent=item.id;return li}));
  render();
  context.addEventListener('textupdate',event=>{state.updates.push({start:event.updateRangeStart,end:event.updateRangeEnd,text:event.text,trusted:event.isTrusted});state.resultChanges++;render()});
  document.querySelector('#chat').addEventListener('input',()=>state.chatInputs++);
  document.querySelector('#chat').focus();
})()</script>`;
}
async function observe(page) {
  return page.evaluate(() => {
    const state = window.shadowAncestorOracle, r = state.host.getBoundingClientRect(), o = state.owner.getBoundingClientRect();
    return { nativeConstructor: String(EditContext).includes('[native code]'), nativeInstance: state.context instanceof EditContext,
      shadowMode: state.root.mode, rootHostId: state.root.host.id, sameLocalOwnerChain: state.host.parentElement.parentElement === state.owner,
      sameShadowRoot: state.host.getRootNode() === state.owner.getRootNode() && state.host.getRootNode() === state.root,
      localTextboxCount: state.root.querySelectorAll('#settings [role="textbox"]').length,
      ownerRole: state.owner.getAttribute('role'), hostRect: {width:r.width,height:r.height}, ownerRect: {width:o.width,height:o.height},
      shellAriaHidden:state.shell.getAttribute('aria-hidden'),shellAriaReadonly:state.shell.getAttribute('aria-readonly'),shellAriaDisabled:state.shell.getAttribute('aria-disabled'),
      outerInert:state.outer.hasAttribute('inert'),outerHidden:state.outer.hasAttribute('hidden'),outerAriaReadonly:state.outer.getAttribute('aria-readonly'),outerAriaDisabled:state.outer.getAttribute('aria-disabled'),
      text:state.context.text,updates:state.updates,resultChanges:state.resultChanges,
      resultIds:[...state.root.querySelectorAll('[data-setting-id]')].map(node=>node.dataset.settingId),
      chatValue:document.querySelector('#chat').value,chatInputs:state.chatInputs };
  });
}
try {
  const { PlaywrightCdpAdapter } = await import(pathToFileURL(adapterFile).href);
  await chrome.start();report.chrome=chrome.startEvidence;
  adapter=new PlaywrightCdpAdapter();await adapter.connect({port:chrome.port});adapter.selectTarget(await chrome.nativeTargetId());
  const cases=[['ECO-S-P01','visible'],['ECO-S-N01','host-aria-hidden'],['ECO-S-N02','host-aria-readonly'],['ECO-S-N03','host-aria-disabled'],['ECO-S-N04','ancestor-inert'],['ECO-S-N05','ancestor-hidden'],['ECO-S-N06','ancestor-aria-readonly'],['ECO-S-N07','ancestor-aria-disabled']];
  for(const [id,mode] of cases) {
    await chrome.page.setContent(fixture(mode));
    const observation={mode,before:await observe(chrome.page)};
    try {
      await adapter.fill({css:'#shadow-app #settings [role="textbox"]'},'font');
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
