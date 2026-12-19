import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EditContextVisualOwnerChrome } from './independent-editcontext-visual-owner-owned-chrome.mjs';
import { nativeVisualObservation, visualOwnerCases, visualOwnerFixture } from './independent-editcontext-visual-owner-fixture.mjs';

const testsRoot=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const sourceRoot=resolve(process.env.EDITCONTEXT_VISUAL_OWNER_SOURCE_ROOT||process.env.SOURCE_ROOT||testsRoot);
const output=resolve(process.env.EDITCONTEXT_VISUAL_OWNER_OUTPUT||join(testsRoot,'test/reports/editcontext-visual-owner-tests-20261106/observed/native-observation.json'));
const reportRoot=dirname(output);
mkdirSync(reportRoot,{recursive:true});
const report={at:new Date().toISOString(),sourceRoot,runtime:{node:process.version,execArgv:process.execArgv},cases:{}};
const chrome=new EditContextVisualOwnerChrome(Number(process.env.EDITCONTEXT_VISUAL_OWNER_BOOT_DPR||1));let adapter,decoder,restoreCapture;
const attempt=async fn=>{try{return {returned:true,value:await fn()};}catch(error){return {returned:false,error:error instanceof Error?error.stack:String(error)};}};
const edgePoints=r=>[0.25,0.5,0.75].flatMap(f=>[[r.x+Math.floor(r.width*f),r.y],[r.x+Math.floor(r.width*f),r.y+r.height-1],[r.x,r.y+Math.floor(r.height*f)],[r.x+r.width-1,r.y+Math.floor(r.height*f)]]);
async function pngObservation(id,png,before,index){
 const path=join(reportRoot,id+'.png');writeFileSync(path,png);
 const groups={owner:before.hosts[index].ownerRect,host:before.hosts[index].hostRect,chat:before.chatRect,ordinary:before.ordinaryRect};
 if(before.hosts.length>1)groups.otherOwner=before.hosts[index===0?1:0].ownerRect;
 const samples=Object.fromEntries(Object.entries(groups).map(([key,r])=>[key,edgePoints(r).map(([x,y])=>[Math.round(x*before.dpr),Math.round(y*before.dpr)])]));
 const pixels=await decoder.evaluate(async({data,samples})=>{
   const image=new Image();image.src='data:image/png;base64,'+data;await image.decode();
   const canvas=document.createElement('canvas');canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;const ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);
   const result={};for(const [key,points]of Object.entries(samples))result[key]=points.map(([x,y])=>x>=0&&y>=0&&x<canvas.width&&y<canvas.height?Array.from(ctx.getImageData(x,y,1,1).data):null);
   return {width:canvas.width,height:canvas.height,samples:result};
 },{data:png.toString('base64'),samples});
 const isBlue=p=>p&&p[2]>p[0]+50&&p[2]>p[1]+40&&p[2]>140&&p[3]===255;
 return {path,bytes:png.length,signature:png.subarray(0,8).toString('hex'),...pixels,blueCounts:Object.fromEntries(Object.entries(pixels.samples).map(([key,rgba])=>[key,rgba.filter(isBlue).length]))};
}
try{
 const {PlaywrightCdpAdapter}=await import(pathToFileURL(join(sourceRoot,'src/cdp/adapter.ts')).href);
 const {runAssertion}=await import(pathToFileURL(join(sourceRoot,'src/executor/assert.ts')).href);
 await chrome.start();report.chrome=chrome.startEvidence;
 adapter=new PlaywrightCdpAdapter();await adapter.connect({port:chrome.port});report.targetId=await chrome.nativeTargetId();adapter.selectTarget(report.targetId);
 decoder=await chrome.page.context().newPage();await decoder.setContent('<title>independent pixel decoder</title>');
 const prototype=Object.getPrototypeOf(chrome.page),originalCapture=prototype.screenshot;
 let captureCase;
 prototype.screenshot=async function(...args){
   if(!captureCase)return Reflect.apply(originalCapture,this,args);
   const current=captureCase;
   const read=()=>this.evaluate(()=>({dpr:devicePixelRatio,width:innerWidth,height:innerHeight,title:document.title}));
   current.captureBoundary={before:await read()};
   try{return await Reflect.apply(originalCapture,this,args);}finally{current.captureBoundary.after=await read();}
 };
 restoreCapture=()=>{prototype.screenshot=originalCapture;};
 const metrics=await chrome.page.context().newCDPSession(chrome.page);
 try{
 const only=process.env.EDITCONTEXT_VISUAL_OWNER_CASES?.split(',');
 for(const spec of visualOwnerCases().filter(spec=>(!only||only.includes(spec.id))&&(spec.dpr||1)===chrome.scaleFactor)){
   await chrome.page.bringToFront();
   await chrome.page.setContent(visualOwnerFixture(spec.options));
   await metrics.send('Emulation.setDeviceMetricsOverride',{width:1200,height:800,deviceScaleFactor:spec.dpr||1,mobile:false});
   const locator=spec.locator||{css:'#hostA'},index=spec.index||0;
   const observed={spec,locator,index,before:await nativeVisualObservation(chrome.page)};
   observed.query=await attempt(()=>adapter.query(locator));
   observed.visual=await attempt(()=>adapter.locateVisual(locator));
   observed.visibleAssertion=await attempt(()=>runAssertion(adapter,{kind:'visible',locator}));
   observed.viewportAssertion=await attempt(()=>runAssertion(adapter,{kind:'elementVisibleInViewport',locator}));
   observed.hostTextAssertion=await attempt(()=>runAssertion(adapter,{kind:'textContains',locator,value:'font size'}));
   observed.pageTextAssertion=await attempt(()=>runAssertion(adapter,{kind:'textContains',value:'font size'}));
   observed.beforeCapture=await nativeVisualObservation(chrome.page);
   captureCase=observed;
   const shot=await attempt(()=>adapter.screenshot({highlight:locator}));
   captureCase=undefined;
   observed.screenshot=shot.returned?{returned:true,png:await pngObservation(spec.id,shot.value,observed.before,index)}:shot;
   if(spec.outcome==='literals'){
     observed.literalQueries=[];
     const references=await chrome.page.evaluate(()=>window.visualOwnerOracle.literalNodes.map(el=>{
       const r=el.getBoundingClientRect();return {id:el.id,rect:{x:r.x,y:r.y,width:r.width,height:r.height},tag:el.tagName.toLowerCase(),text:el.innerText??el.textContent??'',name:el.getAttribute('aria-label'),testId:el.getAttribute('data-testid')};
     }));
     for(const reference of references){const loc={css:'#'+reference.id};observed.literalQueries.push({reference,query:await attempt(()=>adapter.query(loc)),visual:await attempt(()=>adapter.locateVisual(loc))});}
   }
   observed.afterObservation=await nativeVisualObservation(chrome.page);
   if(spec.fillDenied){observed.fill=await attempt(()=>adapter.fill(locator,'must never enter model'));observed.afterFill=await nativeVisualObservation(chrome.page);}
   report.cases[spec.id]=observed;
 }
 }finally{await metrics.detach();}
}catch(error){report.fatal=error instanceof Error?error.stack:String(error);process.exitCode=1;}
finally{
 restoreCapture?.();
 try{await adapter?.disconnect();}catch(error){report.disconnectError=String(error);process.exitCode=1;}
 try{await decoder?.close();}catch(error){report.decoderCloseError=String(error);process.exitCode=1;}
 try{await chrome.stop();}catch(error){report.closeError=String(error);process.exitCode=1;}
 report.closed=chrome.stopEvidence;report.endedAt=new Date().toISOString();
 writeFileSync(output,JSON.stringify(report,null,2));
 console.log(JSON.stringify({output,cases:Object.keys(report.cases).length,fatal:report.fatal,sourceRoot,closed:report.closed?.exited&&!report.closed?.portOpen}));
}
