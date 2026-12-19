import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EditContextOwnerChrome } from './independent-editcontext-owner-owned-chrome.mjs';

const testsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const sourceRoot = resolve(process.env.EDITCONTEXT_OWNER_SOURCE_ROOT || testsRoot);
const outputFile = resolve(process.env.EDITCONTEXT_OWNER_OUTPUT || join(testsRoot, 'test/reports/editcontext-owner-tests-20261106/observed.json'));
const targetFile = join(sourceRoot, 'src/cdp/targets.ts');
const adapterFile = join(sourceRoot, 'src/cdp/adapter.ts');
const report = {
  at: new Date().toISOString(), sourceRoot, runtime: { node: process.version, execArgv: process.execArgv },
  cases: {},
};
const chrome = new EditContextOwnerChrome();
let adapter;

// The original diagnosis had a DIV native EditContext with no contenteditable, width 0, height 20,
// an intermediate DIV, and a visible role=code grandparent. This fixture preserves that relationship.
function fixture(options = {}) {
  return `<!doctype html><meta charset="utf-8"><title>EditContext owner independent fixture</title>
<style>body{font-family:sans-serif}#settings{width:1000px} .owner,.surface{width:821px;height:20px} .owner{box-sizing:border-box;position:relative;border-bottom:1px solid black}.ec-host{display:block;width:0;height:20px;outline:none}.owner.visible-host .ec-host{width:180px}#unrelated{width:300px;height:40px;margin-top:50px}#native,#editable,#shadow-box{margin-top:15px}</style>
<section role="dialog" id="settings"><div id="scope"></div></section>
<aside id="unrelated" role="code"><label>Chat<input id="chat" role="textbox" value="Chat untouched"></label></aside>
<input id="native" value="Native old"><div id="editable" contenteditable="true">Editable old</div><div id="shadow-box"></div>
<script>
(() => {
  const options = ${JSON.stringify(options)};
  if (typeof EditContext !== 'function') throw new Error('Browser lacks native EditContext');
  const catalog = [
    { id: 'editor.fontSize', words: 'font size' }, { id: 'editor.fontFamily', words: 'font family' },
    { id: 'workbench.colorTheme', words: 'color theme' }, { id: 'files.autoSave', words: 'auto save' }
  ];
  window.ownerOracle = { hosts: [], chatInputs: 0, hiddenTextareaInputs: 0, ordinaryInputs: { native: 0, editable: 0, shadow: 0 } };
  const state = window.ownerOracle;
  document.querySelector('#chat').addEventListener('input', () => state.chatInputs++);
  for (let i = 0; i < (options.ambiguous ? 2 : 1); i++) {
    const owner = document.createElement('div'); owner.className = 'owner' + (options.visibleHost ? ' visible-host' : '');
    if (!options.noOwner) owner.setAttribute('role', 'code');
    owner.dataset.editor = String(i);
    if (options.ownerAriaHidden) owner.setAttribute('aria-hidden', 'true');
    if (options.readonly) owner.setAttribute('aria-readonly', 'true');
    if (options.disabled) owner.setAttribute('aria-disabled', 'true');
    if (options.inert) owner.setAttribute('inert', '');
    if (options.cssHidden) owner.style.display = 'none';
    const surface = document.createElement('div'); surface.className = 'surface';
    const host = document.createElement('div'); host.className = 'ec-host'; host.tabIndex = 0; host.setAttribute('role', 'textbox');
    host.setAttribute('aria-label', 'The editor is not accessible at this time. To enable screen reader optimized mode, use Shift+Alt+F1');
    if (options.hostAriaHidden) host.setAttribute('aria-hidden', 'true');
    const hiddenTextarea = document.createElement('textarea'); hiddenTextarea.setAttribute('aria-hidden', 'true'); hiddenTextarea.value = 'Hidden fallback untouched';
    hiddenTextarea.addEventListener('input', () => state.hiddenTextareaInputs++);
    const result = document.createElement('ul'); result.dataset.results = String(i);
    const initial = options.initial || 'theme';
    const context = new EditContext({ text: initial, selectionStart: initial.length, selectionEnd: initial.length });
    host.editContext = context;
    const stats = { host, context, result, hiddenTextarea, updates: [], resultChanges: 0 };
    const render = () => {
      const selected = catalog.filter(item => item.words.includes(context.text.toLowerCase()));
      result.replaceChildren(...selected.map(item => { const li = document.createElement('li'); li.dataset.settingId = item.id; li.textContent = item.id; return li; }));
    };
    // Only a native textupdate changes this application's result list; setup initialization is separate.
    context.addEventListener('textupdate', event => {
      stats.updates.push({ start: event.updateRangeStart, end: event.updateRangeEnd, text: event.text, trusted: event.isTrusted });
      stats.resultChanges++; render();
    });
    render(); state.hosts.push(stats);
    surface.append(host, hiddenTextarea); owner.append(surface); document.querySelector('#scope').append(owner, result);
  }
  document.querySelector('#native').addEventListener('input', () => state.ordinaryInputs.native++);
  document.querySelector('#editable').addEventListener('input', () => state.ordinaryInputs.editable++);
  const shadow = document.querySelector('#shadow-box').attachShadow({mode:'open'});
  const shadowInput = document.createElement('input'); shadowInput.id = 'shadow-input'; shadowInput.value = 'Shadow old';
  shadowInput.addEventListener('input', () => state.ordinaryInputs.shadow++); shadow.append(shadowInput);
  // Begin with Chat focused, making a missing target focus observable as unintended Chat input.
  document.querySelector('#chat').focus();
})();
</script>`;
}

async function observe(page) {
  return page.evaluate(() => {
    const state = window.ownerOracle;
    if (!state) throw new Error('Native fixture initialization did not complete');
    return {
      nativeConstructor: String(EditContext).includes('[native code]'),
      xpathCount: document.evaluate("//*[@role='dialog']//*[@role='textbox']", document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE).snapshotLength,
      activeId: document.activeElement?.id,
      hosts: state.hosts.map(stats => {
        const host = stats.host, owner = host.parentElement.parentElement;
        const r = host.getBoundingClientRect(), o = owner.getBoundingClientRect();
        return { text: stats.context.text, updates: stats.updates, resultChanges: stats.resultChanges,
          resultIds: [...stats.result.querySelectorAll('[data-setting-id]')].map(el => el.dataset.settingId),
          isNativeInstance: stats.context instanceof EditContext, contentEditable: host.isContentEditable,
          rect: { width: r.width, height: r.height }, ownerRect: { width: o.width, height: o.height },
          ownerRole: owner.getAttribute('role'), hiddenTextareaValue: stats.hiddenTextarea.value };
      }),
      chatValue: document.querySelector('#chat').value, chatInputs: state.chatInputs, hiddenTextareaInputs: state.hiddenTextareaInputs,
      nativeValue: document.querySelector('#native').value, editableValue: document.querySelector('#editable').textContent,
      shadowValue: document.querySelector('#shadow-box').shadowRoot.querySelector('input').value, ordinaryInputs: state.ordinaryInputs,
    };
  });
}

try {
  const { fillOnPage } = await import(pathToFileURL(targetFile).href);
  const { PlaywrightCdpAdapter } = await import(pathToFileURL(adapterFile).href);
  await chrome.start(); report.chrome = chrome.startEvidence;
  adapter = new PlaywrightCdpAdapter(); await adapter.connect({ port: chrome.port });
  adapter.selectTarget(await chrome.nativeTargetId());
  const cases = [
    ['ECO-C01', {}, 'font', 'adapter'],
    ['ECO-C02', { initial: 'font' }, '', 'fillOnPage'],
    ['ECO-N01', { ambiguous: true }, 'font', 'adapter'],
    ['ECO-N02', { noOwner: true }, 'font', 'adapter'],
    ['ECO-N03', { ownerAriaHidden: true }, 'font', 'adapter'],
    ['ECO-N04-readonly', { readonly: true }, 'font', 'adapter'],
    ['ECO-N04-disabled', { disabled: true }, 'font', 'adapter'],
    ['ECO-N05', { inert: true }, 'font', 'adapter'],
    ['ECO-N06', { cssHidden: true }, 'font', 'adapter'],
    ['ECO-N07', { hostAriaHidden: true }, 'font', 'adapter'],
    ['ECO-P01', { noOwner: true, visibleHost: true }, 'font', 'adapter'],
  ];
  for (const [id, options, value, entry] of cases) {
    await chrome.page.setContent(fixture(options));
    const result = { entry, requested: value, options, before: await observe(chrome.page) };
    try {
      if (entry === 'adapter') await adapter.fill({ xpath: "//*[@role='dialog']//*[@role='textbox']" }, value);
      else await fillOnPage(chrome.page, { xpath: "//*[@role='dialog']//*[@role='textbox']" }, value);
      result.returned = true;
    } catch (error) { result.returned = false; result.error = error instanceof Error ? error.stack : String(error); }
    result.after = await observe(chrome.page); report.cases[id] = result;
  }
  await chrome.page.setContent(fixture());
  const ordinary = { entry: 'adapter', before: await observe(chrome.page) };
  try {
    await adapter.fill({ css: '#native' }, 'Native new');
    await adapter.fill({ css: '#editable' }, 'Editable new');
    await adapter.fill({ css: '#shadow-input' }, 'Shadow new');
    ordinary.returned = true;
  } catch (error) { ordinary.returned = false; ordinary.error = error instanceof Error ? error.stack : String(error); }
  ordinary.after = await observe(chrome.page); report.cases['ECO-P02'] = ordinary;
} catch (error) {
  report.fatal = error instanceof Error ? error.stack : String(error); process.exitCode = 1;
} finally {
  try { await adapter?.disconnect(); } catch (error) { report.disconnectError = String(error); process.exitCode = 1; }
  try { await chrome.stop(); } catch (error) { report.closeError = String(error); process.exitCode = 1; }
  report.closed = chrome.stopEvidence;
  report.endedAt = new Date().toISOString();
  mkdirSync(dirname(outputFile), { recursive: true }); writeFileSync(outputFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ outputFile, fatal: report.fatal, cases: Object.keys(report.cases), closed: report.closed?.exited && !report.closed?.portOpen }));
}
