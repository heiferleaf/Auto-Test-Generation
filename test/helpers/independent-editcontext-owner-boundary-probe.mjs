import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EditContextOwnerChrome } from './independent-editcontext-owner-owned-chrome.mjs';

const testsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const sourceRoot = resolve(process.env.EDITCONTEXT_OWNER_SOURCE_ROOT || testsRoot);
const outputFile = resolve(process.env.EDITCONTEXT_OWNER_OUTPUT || join(testsRoot, 'test/reports/editcontext-owner-tests-20261106/boundary-observed.json'));
const targetFile = join(sourceRoot, 'src/cdp/targets.ts');
const report = { at: new Date().toISOString(), sourceRoot, runtime: { node: process.version, execArgv: process.execArgv }, cases: {} };
const chrome = new EditContextOwnerChrome();

function fixture(detachOnUpdate) {
  return `<!doctype html><meta charset="utf-8"><style>[role=code]{width:821px;height:20px}.surface{width:821px;height:20px}#search{width:0;height:20px}</style>
<section role="dialog"><div role="code"><div class="surface"><div id="search" role="textbox" tabindex="0"></div></div></div></section>
<ul id="results"></ul><label>Chat<input id="chat" aria-label="Chat" value="Chat untouched"></label>
<script>(() => {
  const host=document.querySelector('#search');
  const context=new EditContext({text:'theme',selectionStart:5,selectionEnd:5}); host.editContext=context;
  const state=window.dispatchOracle={host,context,updates:[],resultChanges:0,chatInputs:0};
  const catalog=[{id:'editor.fontSize',search:'font size'},{id:'workbench.colorTheme',search:'color theme'}];
  const render=()=>document.querySelector('#results').replaceChildren(...catalog.filter(x=>x.search.includes(context.text)).map(x=>{const li=document.createElement('li');li.dataset.settingId=x.id;li.textContent=x.id;return li}));
  render();
  context.addEventListener('textupdate',event=>{
    state.updates.push({start:event.updateRangeStart,end:event.updateRangeEnd,text:event.text,trusted:event.isTrusted});
    state.resultChanges++;render();
    if(${JSON.stringify(detachOnUpdate)}) host.editContext=null;
  });
  document.querySelector('#chat').addEventListener('input',()=>state.chatInputs++);
  document.querySelector('#chat').focus();
})()</script>`;
}
async function observe(page) {
  return page.evaluate(() => {
    const state = window.dispatchOracle;
    return { text: state.context.text, nativeInstance: state.context instanceof EditContext, associated: state.host.editContext === state.context,
      updates: state.updates, resultChanges: state.resultChanges,
      resultIds: [...document.querySelectorAll('[data-setting-id]')].map(node => node.dataset.settingId),
      chatValue: document.querySelector('#chat').value, chatInputs: state.chatInputs };
  });
}
try {
  const { fillOnPage } = await import(pathToFileURL(targetFile).href);
  await chrome.start(); report.chrome = chrome.startEvidence;
  for (const id of ['ECO-B01', 'ECO-B02']) {
    await chrome.page.setContent(fixture(id === 'ECO-B02'));
    const observation = { before: await observe(chrome.page), actuatorCalls: 0, selectionCalls: 0 };
    // All locator/evaluate/focus operations use the real Page. Only the real actuator's reply is rejected.
    const page = new Proxy(chrome.page, {
      get(target, key) {
        if (key === 'keyboard') return {
          async insertText(text) {
            observation.actuatorCalls++;
            await target.keyboard.insertText(text);
            if (id === 'ECO-B01') throw new Error('INDEPENDENT_TRANSPORT_REPLY_LOST_AFTER_REAL_INSERT');
          },
          async press(keyValue) {
            // Full-selection preparation is separate from text/delete dispatch; unknown keys remain counted.
            if (/^(?:ControlOrMeta|Control|Meta)\+(?:A|KeyA)$/i.test(keyValue)) observation.selectionCalls++;
            else observation.actuatorCalls++;
            return target.keyboard.press(keyValue);
          },
        };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    try {
      await fillOnPage(page, { xpath: "//*[@role='dialog']//*[@role='textbox']", role: 'textbox', name: 'Chat', textExact: true }, 'font');
      observation.returned = true;
    } catch (error) { observation.returned = false; observation.error = error instanceof Error ? error.stack : String(error); }
    observation.after = await observe(chrome.page); report.cases[id] = observation;
  }
} catch (error) { report.fatal = error instanceof Error ? error.stack : String(error); process.exitCode = 1; }
finally {
  try { await chrome.stop(); } catch (error) { report.closeError = String(error); process.exitCode = 1; }
  report.closed = chrome.stopEvidence; report.endedAt = new Date().toISOString();
  mkdirSync(dirname(outputFile), { recursive: true }); writeFileSync(outputFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ outputFile, cases: Object.keys(report.cases), closed: report.closed?.exited && !report.closed?.portOpen }));
}
