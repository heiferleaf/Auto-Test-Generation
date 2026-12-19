/** Explicit application-owned references provide geometry/identity oracles independently of production resolution. */
export function visualOwnerFixture(options = {}) {
  return `<!doctype html><meta charset="utf-8"><title>independent EC visual owner</title>
<style>
html,body{margin:0;width:1200px;height:800px;background:#fff;font:16px sans-serif;overflow:hidden}
.owner{position:absolute;box-sizing:border-box;background:#e5e7eb;border:1px solid #222;left:80px;top:100px;width:420px;height:60px}
.surface{position:absolute;left:14px;top:18px;width:370px;height:20px}.ec-host{display:block;width:0;height:20px;outline:none}
.caption{position:absolute;left:180px;top:20px;color:#111;pointer-events:none}
#outer{position:absolute;inset:0}#chat{position:absolute;left:650px;top:500px;width:300px;height:50px;box-sizing:border-box;background:#ddd}
#ordinary{position:absolute;left:80px;top:650px;width:170px;height:40px;box-sizing:border-box;background:#ddd}
#literalCode{position:absolute;left:80px;top:590px;width:1040px;height:40px;display:flex;gap:12px;align-items:start;background:#eee}#literalCode>*{margin:0;box-sizing:border-box}#literalInput{width:140px;height:26px}#literalEditable{width:150px;height:26px}#literalP{width:130px;height:26px}#literalButton{width:210px;height:30px}#literalDisabled{width:150px;height:30px}
</style><div id="outer"></div><input id="chat" aria-label="Chat" value="Chat untouched"><button id="ordinary">Ordinary button</button>
<div role="code" id="literalCode"><input id="literalInput" readonly value="Literal input"><div id="literalEditable" contenteditable="true">Literal editable</div><p id="literalP" aria-readonly="true">Literal paragraph</p><button id="literalButton"><i id="literalI">Icon</i><span id="literalSpan">Inner span</span></button><button id="literalDisabled" disabled>Disabled button</button><div id="literalShadowMount"></div></div>
<script>(()=>{
const opt=${JSON.stringify(options)};
if(typeof EditContext!=='function')throw new Error('Native EditContext unavailable');
const state=window.visualOwnerOracle={hosts:[],events:{focus:0,keydown:0,keyup:0,input:0,textupdate:0,updateText:0,updateSelection:0,business:0},document};
const literalShadow=document.getElementById('literalShadowMount').attachShadow({mode:'open'});literalShadow.innerHTML='<p id="literalShadow" style="margin:0;width:110px;height:26px" aria-readonly="true">Shadow text</p>';
state.literalNodes=[...document.querySelectorAll('#literalInput,#literalEditable,#literalP,#literalI,#literalSpan,#literalDisabled'),literalShadow.querySelector('#literalShadow')];
for(const node of state.literalNodes){node.setAttribute('aria-label','Literal name '+node.id);node.setAttribute('data-testid','literal-'+node.id);}
const outer=document.getElementById('outer');
let parent=outer, shadowOuter=null;
if(opt.shadow){shadowOuter=document.createElement('section');shadowOuter.id='shadowMount';outer.append(shadowOuter);parent=shadowOuter.attachShadow({mode:'open'});parent.append(document.querySelector('style').cloneNode(true));}
const apply=(el,restriction)=>{if(!restriction)return;const [key,value]=restriction;if(key==='style')el.style.cssText+=';'+value;else el.setAttribute(key,value);};
const make=(id,x,y,containingOwner)=>{
 const owner=containingOwner||document.createElement('div');
 if(!containingOwner){owner.id='owner'+id;owner.className='owner';owner.style.left=x+'px';owner.style.top=y+'px';
   if(!opt.noOwner&&!opt.crossShadow)owner.setAttribute('role','code');
   const caption=document.createElement('span');caption.className='caption';caption.textContent='font size owner '+id;owner.append(caption);parent.append(owner);}
 const surface=document.createElement('div');surface.className='surface';
 const host=document.createElement('div');host.id='host'+id;host.className='ec-host candidate';host.tabIndex=0;host.setAttribute('role','textbox');host.setAttribute('aria-label',opt.ambiguous?'Duplicate editor':'Native editor '+id);host.setAttribute('data-testid','native-'+id);
 if(opt.nonzero)host.style.width='160px';
 const context=opt.noEC?null:new EditContext({text:'native buffer remains private',selectionStart:4,selectionEnd:4});
 if(context){host.editContext=context;context.addEventListener('textupdate',()=>state.events.textupdate++);}
 const hidden=document.createElement('textarea');hidden.setAttribute('aria-hidden','true');hidden.style.display='none';hidden.value='Hidden fallback untouched';
 surface.append(host,hidden);owner.append(surface);
 state.hosts.push({host,context,owner,surface,hidden,initialDocument:document});
 if(opt.restrictAt==='host')apply(host,opt.restriction);
 if(opt.restrictAt==='owner')apply(owner,opt.restriction);
 return owner;
};
const a=make('A',opt.x??80,opt.y??100);
if(opt.second)make('B',680,300,opt.sameOwner?a:null);
if(opt.crossShadow)shadowOuter.setAttribute('role','code');
if(opt.restrictAt==='outer')apply(outer,opt.restriction);
if(opt.restrictAt==='shadowOuter')apply(shadowOuter,opt.restriction);
document.getElementById('chat').focus();
for(const event of ['focus','keydown','keyup','input'])document.addEventListener(event,()=>state.events[event]++,true);
document.getElementById('ordinary').addEventListener('click',()=>state.events.business++);
// Wrappers are transparent to native behavior while exposing prohibited observation-side writes.
for(const key of ['updateText','updateSelection']){const original=EditContext.prototype[key];EditContext.prototype[key]=function(...args){state.events[key]++;return Reflect.apply(original,this,args);};}
})();</script>`;
}

export function visualOwnerCases() {
  const cases = [
    {id:'VOP01-native-EC0', options:{}, outcome:'owner'},
    {id:'VOP03-nonzero-EC',options:{nonzero:true},outcome:'host'},
    {id:'VOP03-zero-noEC',options:{noEC:true},outcome:'none'},
    {id:'VOP03-literal-objects',options:{},outcome:'literals'},
    {id:'VOP04-owner-A',options:{second:true},outcome:'owner'},
    {id:'VOP04-owner-B',options:{second:true},locator:{css:'#hostB'},index:1,outcome:'owner'},
    {id:'VOP06-no-owner',options:{noOwner:true},outcome:'none'},
    {id:'VOP08-shadow',options:{shadow:true},outcome:'owner'},
    {id:'VOP08-outside-shadow',options:{shadow:true,crossShadow:true},outcome:'none'},
    {id:'VOP09-partial',options:{x:-60},outcome:'owner',inViewport:false},
    {id:'VOP09-offscreen',options:{x:1300},outcome:'owner',inViewport:false,noPixels:true},
    {id:'VOP09-DPR2',options:{},outcome:'owner',dpr:2},
  ];
  for(const at of ['host','owner','outer','shadowOuter'])for(const attr of ['readonly','disabled','aria-readonly','aria-disabled'])cases.push({
    id:'VOP02-'+at+'-'+attr, options:{shadow:at==='shadowOuter',restrictAt:at,restriction:[attr,attr.startsWith('aria-')?'true':'']},outcome:'owner',fillDenied:true,
  });
  const hidden=[['hidden',''],['aria-hidden','true'],['inert',''],['style','display:none'],['style','visibility:hidden'],['style','visibility:collapse'],['style','opacity:0'],['style','content-visibility:hidden']];
  for(const at of ['host','owner','outer','shadowOuter'])for(let i=0;i<hidden.length;i++)cases.push({
    id:'VOP07-'+at+'-'+i,options:{shadow:at==='shadowOuter',restrictAt:at,restriction:hidden[i]},outcome:'none',
  });
  for(const sameOwner of [false,true])for(const kind of ['css','xpath','semantic'])cases.push({
    id:'VOP05-'+(sameOwner?'same-owner-':'separate-owner-')+kind,options:{second:true,ambiguous:true,sameOwner},outcome:'ambiguous',
    locator:kind==='css'?{css:'.candidate'}:kind==='xpath'?{xpath:'//*[@role="textbox"]'}:{role:'textbox',name:'Duplicate editor'},
  });
  return cases;
}

export async function nativeVisualObservation(page) {
  return page.evaluate(() => {
    const s=window.visualOwnerOracle;
    const rect=el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};};
    return {nativeConstructor:String(EditContext).includes('[native code]'),dpr:devicePixelRatio,viewport:{width:innerWidth,height:innerHeight},
      activeId:document.activeElement?.id,events:{...s.events},overlayCount:document.querySelectorAll('[data-atg-highlight="true"]').length,
      chatValue:document.getElementById('chat').value,chatRect:rect(document.getElementById('chat')),ordinaryRect:rect(document.getElementById('ordinary')),
      hosts:s.hosts.map(item=>({hostRect:rect(item.host),ownerRect:rect(item.owner),hostId:item.host.id,ownerId:item.owner.id,
        nativeInstance:item.context instanceof EditContext,hostContextSame:item.host.editContext===item.context,
        documentSame:item.host.ownerDocument===s.document&&item.initialDocument===s.document,
        ownerContains:item.owner.contains(item.host),sameRoot:item.host.getRootNode()===item.owner.getRootNode(),
        text:item.host.innerText,tag:item.host.tagName.toLowerCase(),role:item.host.getAttribute('role'),name:item.host.getAttribute('aria-label'),testId:item.host.getAttribute('data-testid'),
        ecText:item.context?.text??null,selection:item.context?[item.context.selectionStart,item.context.selectionEnd]:null,hiddenValue:item.hidden.value})),
    };
  });
}
