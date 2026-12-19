/** A custom editor owns model selection; native EC is its input exchange, not its business oracle. */
export function nativeSelectionFixture(options = {}) {
  return `<!doctype html><meta charset="utf-8"><title>Independent native selection fixture</title>
<style>#owner{width:821px;height:20px;position:relative}#host{display:block;width:0;height:20px;outline:none}#query{position:absolute;top:0;left:0;white-space:pre}#results{margin-top:25px}#chat{margin-top:30px}</style>
<section role="dialog"><div id="owner" role="code"><div id="surface"><div id="host" tabindex="0" role="textbox" aria-label="Settings search"></div></div><span id="query"></span></div><ul id="results"></ul></section>
<input id="chat" value="Chat untouched"><button id="continue">Continue</button><script>
(() => {
  const options=${JSON.stringify(options)}, host=document.querySelector('#host'), owner=document.querySelector('#owner');
  const initial=options.initial??'theme', selected=options.initialSelection==='all';
  const context=new EditContext({text:initial,selectionStart:selected?0:initial.length,selectionEnd:initial.length});
  host.editContext=context;
  const app=window.nsApp={host,owner,context,originalHost:host,originalOwner:owner,originalContext:context,
    model:initial,start:selected?0:initial.length,end:initial.length,cached:initial,
    cachedStart:selected?0:initial.length,cachedEnd:initial.length,updates:[],keys:[],selections:0,deletes:0,changes:0,
    continues:0,chatInputs:0,prepareMutations:0,postMutations:0,contexts:[context]};
  const catalog=[{id:'editor.fontSize',words:'font size'},{id:'editor.codeLensFontSize',words:'code lens font size'},
    {id:'editor.formatOnSave',words:'format on save'},{id:'files.autoSave',words:'auto save'}];
  const render=()=>{
    document.querySelector('#query').textContent=app.model;
    document.querySelector('#results').replaceChildren(...catalog.filter(item=>item.words.includes(app.model.toLowerCase())).map(item=>{
      const node=document.createElement('li');node.dataset.settingId=item.id;node.textContent=item.id;return node;
    }));
  };
  const synchronize=()=>{
    if(app.model!==app.cached){app.context.updateText(0,app.cached.length,app.model);app.cached=app.model;}
    if(app.start!==app.cachedStart||app.end!==app.cachedEnd)app.context.updateSelection(app.start,app.end);
    app.cachedStart=app.start;app.cachedEnd=app.end;render();
  };
  const apply=(from,to,text)=>{
    const next=app.model.slice(0,from)+text+app.model.slice(to);
    if(next!==app.model)app.changes++;
    app.model=next;app.start=app.end=from+text.length;synchronize();
  };
  const newContext=()=>{
    const next=new EditContext({text:app.model,selectionStart:app.start,selectionEnd:app.end});
    app.contexts.push(next);listen(next);return next;
  };
  const replaceHost=()=>{
    const next=app.host.cloneNode(false);next.editContext=newContext();
    app.host.replaceWith(next);app.host=next;app.context=next.editContext;attachKeys(next);next.focus();
  };
  const mutatePreparation=()=>{
    if(!options.prepareFault||app.prepareMutations)return;
    app.prepareMutations++;
    if(options.prepareFault==='chat-focus')document.querySelector('#chat').focus();
    if(options.prepareFault==='hidden-owner')app.owner.style.display='none';
    if(options.prepareFault==='removed-host')app.host.remove();
    if(options.prepareFault==='new-owner'){
      const next=app.owner.cloneNode(false);app.owner.replaceWith(next);
      next.append(document.querySelector('#surface')??app.originalHost.parentElement,document.querySelector('#query')??app.originalOwner.querySelector('#query'));
      app.owner=next;app.host.focus();
    }
    if(options.prepareFault==='new-ec'){app.context=newContext();app.host.editContext=app.context;app.host.focus();}
    if(options.prepareFault==='readonly-owner')app.owner.setAttribute('aria-readonly','true');
  };
  const mutateAfterInput=()=>{
    if(!options.postFault||app.postMutations)return;
    app.postMutations++;
    if(options.postFault==='new-host')replaceHost();
    if(options.postFault==='new-ec'){app.context=newContext();app.host.editContext=app.context;app.host.focus();}
  };
  function listen(ec){
    ec.addEventListener('textupdate',event=>{
      app.updates.push({text:event.text,start:event.updateRangeStart,end:event.updateRangeEnd,
        selection:[event.selectionStart,event.selectionEnd],trusted:event.isTrusted,ecText:ec.text});
      // The application's selection contract determines what its typing command replaces.
      // Ignoring/partial shortcut modes intentionally model an app that rejects that binding.
      if(options.inputBehavior!=='ignore'){
        const text=options.inputBehavior==='uppercase'?event.text.toUpperCase():event.text;
        apply(Math.min(app.start,app.end),Math.max(app.start,app.end),text);
      }
      mutateAfterInput();
    });
  }
  function attachKeys(node){
    node.addEventListener('keydown',event=>{
      app.keys.push({key:event.key,ctrl:event.ctrlKey,meta:event.metaKey,trusted:event.isTrusted,
        modelSelection:[app.start,app.end],ecSelection:[app.context.selectionStart,app.context.selectionEnd]});
      if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='a'){
        event.preventDefault();app.selections++;
        if(options.selectionBehavior!=='ignore'){
          app.start=options.selectionBehavior==='partial'?Math.max(0,app.model.length-2):0;app.end=app.model.length;synchronize();
        }
        mutatePreparation();
      }else if(event.key==='Backspace'){
        event.preventDefault();app.deletes++;
        const from=Math.min(app.start,app.end),to=Math.max(app.start,app.end);
        apply(from===to?Math.max(0,from-1):from,to,'');
      }
    });
  }
  listen(context);attachKeys(host);render();
  document.querySelector('#chat').addEventListener('input',()=>app.chatInputs++);
  document.querySelector('#continue').addEventListener('click',()=>app.continues++);
  document.querySelector('#chat').focus();
})();</script>`;
}

/** Reads original and current object identity separately; no editor operation is performed. */
export function readNativeSelectionState() {
  const app=window.nsApp, matched=document.querySelector('#host');
  return {native:app.originalContext instanceof EditContext,model:app.model,rendered:document.querySelector('#query').textContent,
    resultIds:[...document.querySelectorAll('#results [data-setting-id]')].map(node=>node.dataset.settingId),
    selection:[app.start,app.end],ecText:app.originalContext.text,
    ecSelection:[app.originalContext.selectionStart,app.originalContext.selectionEnd],
    originalHostConnected:app.originalHost.isConnected,originalOwnerConnected:app.originalOwner.isConnected,
    matchedHostIsOriginal:matched===app.originalHost,originalEcAssociated:app.originalHost.editContext===app.originalContext,
    originalOwnerIsCurrent:app.owner===app.originalOwner,activeId:document.activeElement?.id,
    ownerHidden:getComputedStyle(app.owner).display==='none',ownerReadonly:app.owner.getAttribute('aria-readonly')==='true',
    updates:app.updates,keys:app.keys,selections:app.selections,deletes:app.deletes,changes:app.changes,
    continues:app.continues,chatInputs:app.chatInputs,chatValue:document.querySelector('#chat').value,
    prepareMutations:app.prepareMutations,postMutations:app.postMutations};
}
