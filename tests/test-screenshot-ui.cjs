// Real Windows WebView2 + Rust screenshot IPC and pinned native OCR worker.
// Build first. node tests/test-screenshot-ui.cjs [--worker-only]
// TAURI_TEST_EXE / TAURI_TEST_OCR_RUNTIME select test inputs, never product overrides.
// No native input synthesis or production fixture endpoints. Only verified fixture
// pixels/text reach the disposable loopback model; full-screen pixels are not saved.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const crypto=require('node:crypto');
const {spawn,spawnSync,execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..'),scratch=path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT||path.join(root,'.amp/in'));
fs.mkdirSync(scratch,{recursive:true});
const temp=fs.mkdtempSync(path.join(scratch,'screenshot-ui-'));
const artifacts=path.join(temp,'artifacts');fs.mkdirSync(artifacts);
const pkg=path.join(temp,'package'),data=path.join(pkg,'data/Select2AI'),vault=path.join(temp,'vault');
const exe=path.join(pkg,'Select2AI.exe'),note=path.join(vault,'screenshots.md');
const original=Buffer.from('# Disposable screenshot fixture\r\n原有内容不覆盖\r\n');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const clients=[],requests=[],actionRequests=[];let child,server,invalidReply=false,report={passed:false,startedAt:new Date().toISOString()};
const workerOnly=process.argv.includes('--worker-only');
const fixtures=[
  {id:'english',language:'eng',lines:['Clear text from a local fixture.','Revenue increased by 12.5 percent.','Total 1234567890 units.']},
  {id:'chinese',language:'chi_sim+eng',lines:['中文截图识别测试。','保留原文，不翻译，不增加事实。','营业收入增长百分之十二。']},
  {id:'list-numbers',language:'chi_sim+eng',lines:['1. Alpha 2026-10-23','2. Beta 123.45 kg','3. 中文项目 6789']}
];
const screenFixture={id:'screen',language:'eng',lines:['SCREENSHOT FIXTURE 12345','Revenue increased 12.5 percent.','Total 67890 units.']};
function normalized(text){return [...text.normalize('NFKC').replace(/\s/gu,'')];}
function cer(expected,actual){
  const a=normalized(expected),b=normalized(actual);let prev=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=1;i<=a.length;i++){const next=[i];for(let j=1;j<=b.length;j++)next[j]=Math.min(prev[j]+1,next[j-1]+1,prev[j-1]+(a[i-1]===b[j-1]?0:1));prev=next;}
  return prev[b.length]/Math.max(a.length,1);
}
async function until(fn,label){for(let i=0;i<300;i++){const value=await fn();if(value)return value;await sleep(100);}throw Error('Timed out: '+label);}
async function connect(port,label){
  const target=await until(async()=>{try{return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t=>t.url.includes(label+'.html'));}catch{return null;}},label+' WebView');
  const ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject;});
  let next=0;const waiting=new Map();
  ws.onmessage=event=>{const message=JSON.parse(event.data),pending=waiting.get(message.id);if(!pending)return;waiting.delete(message.id);clearTimeout(pending.timer);if(message.error||message.result?.exceptionDetails)pending.reject(Error(JSON.stringify(message)));else pending.resolve(message.result);};
  const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{waiting.delete(id);reject(Error(method+' timeout'));},90000);waiting.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}));});
  const client={call,close:()=>ws.close(),evaluate:async expression=>(await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true})).result?.value};clients.push(client);return client;
}
function bmpFromRgba(width,height,rgba){
  const bmp=Buffer.alloc(54+width*height*4);bmp.write('BM');bmp.writeUInt32LE(bmp.length,2);bmp.writeUInt32LE(54,10);bmp.writeUInt32LE(40,14);bmp.writeInt32LE(width,18);bmp.writeInt32LE(-height,22);bmp.writeUInt16LE(1,26);bmp.writeUInt16LE(32,28);bmp.writeUInt32LE(width*height*4,34);
  for(let i=0;i<rgba.length;i+=4){bmp[54+i]=rgba[i+2];bmp[55+i]=rgba[i+1];bmp[56+i]=rgba[i];bmp[57+i]=255;}return bmp;
}
async function renderFixture(page,fixture,visible=false){
  // System fonts are used deliberately; CER results describe these generated
  // clear single-column fixtures only, not a representative screenshot corpus.
  return page.evaluate(`(async()=>{
    await document.fonts.ready;
    const c=document.createElement('canvas');const lineCount=${JSON.stringify(fixture.lines.length)};c.width=${visible?560:1100};c.height=${visible?0:290}||Math.max(200,lineCount*36+48);
    const x=c.getContext('2d');x.fillStyle='white';x.fillRect(0,0,c.width,c.height);x.fillStyle='black';
    x.font=${JSON.stringify(visible?'24px Arial':'36px "Microsoft YaHei", Arial, sans-serif')};x.textBaseline='top';
    ${JSON.stringify(fixture.lines)}.forEach((line,i)=>x.fillText(line,24,24+i*${visible?32:70}));
    if(${visible}){document.body.replaceChildren();document.documentElement.style.cssText='background:white;overflow:hidden';document.body.style.cssText='margin:0;background:white';c.style.cssText='position:fixed;left:20px;top:20px;border:8px solid rgb(229,31,173);z-index:2147483647';document.body.append(c);}
    return {width:c.width,height:c.height,fixtureHeight:c.height,rgba:Array.from(x.getImageData(0,0,c.width,c.height).data)};
  })()`);
}
function framedRequest(bmp,language){
  const lang=Buffer.from(language),payload=Buffer.concat([Buffer.alloc(4),lang,bmp]);payload.writeUInt32LE(lang.length);
  const header=Buffer.alloc(13);header.write('S2OCR001');header[8]=1;header.writeUInt32LE(payload.length,9);return Buffer.concat([header,payload]);
}
function readWorkerFrame(buffer){
  assert.equal(buffer.subarray(0,8).toString(),'S2OCR001');assert.equal(buffer[8],2);const length=buffer.readUInt32LE(9);assert.ok(length<=2*1024*1024);const doc=JSON.parse(buffer.subarray(13,13+length).toString());assert.equal(typeof doc.text,'string');assert.ok(Array.isArray(doc.lines));return {doc,rest:buffer.subarray(13+length)};
}
function worker(bmp,language){
  const request=framedRequest(bmp,language);
  const result=spawnSync(exe,['--ocr-worker'],{cwd:pkg,input:Buffer.concat([request,request]),timeout:35000,maxBuffer:5*1024*1024,windowsHide:true,env:{...process.env,APPDATA:path.join(temp,'roaming'),LOCALAPPDATA:path.join(temp,'local')}});
  if(result.error)throw result.error;assert.equal(result.status,0,'Persistent OCR worker exits successfully (private stderr withheld)');
  const first=readWorkerFrame(result.stdout),second=readWorkerFrame(first.rest);assert.equal(second.rest.length,0);assert.equal(second.doc.text,first.doc.text,'Warm engine returns the same text');
  return first.doc;
}
function locateFixture(bmp){
  assert.equal(bmp.toString('ascii',0,2),'BM');assert.equal(bmp.readUInt16LE(28),32);assert.equal(bmp.readInt32LE(22)<0,true,'Top-down screenshot BMP');
  const width=bmp.readInt32LE(18),height=-bmp.readInt32LE(22),offset=bmp.readUInt32LE(10);
  const marker=(x,y)=>{const i=offset+4*(y*width+x);return bmp[i]===173&&bmp[i+1]===31&&bmp[i+2]===229;};
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
    if(!marker(x,y))continue;let right=x;while(right<width&&marker(right,y))right++;
    const span=right-x,scale=span/576;if(scale<0.75||scale>4){x=right;continue;}
    const border=Math.round(8*scale),contentHeight=Math.round((global.currentFixtureHeight||200)*scale),bottom=y+contentHeight+border*2-1;
    if(bottom>=height||!marker(x,bottom)||!marker(right-1,bottom)){x=right;continue;}
    const region={x:x+border,y:y+border,width:Math.round(560*scale),height:contentHeight};
    if(region.x+region.width>width||region.y+region.height>height){x=right;continue;}
    const rgba=Buffer.alloc(region.width*region.height*4);
    for(let row=0;row<region.height;row++)for(let col=0;col<region.width;col++){const from=offset+4*((region.y+row)*width+region.x+col),to=4*(row*region.width+col);rgba[to]=bmp[from+2];rgba[to+1]=bmp[from+1];rgba[to+2]=bmp[from];rgba[to+3]=255;}
    return {region,bmp:bmpFromRgba(region.width,region.height,rgba)};
  }
  throw Error('Fixture marker absent from frozen monitor. Keep the disposable chat window visible on the cursor monitor, then rerun; no model request or note write was performed.');
}
function authorizeProFixture(){
  const privateKey=process.env.TAURI_TEST_SIGNING_KEY;
  if(!privateKey)return false;
  const now=Math.floor(Date.now()/1000);
  const claims={schemaVersion:1,product:'hupomnema-pro',subject:'isolated test',issuedAt:now-30,expiresAt:now+3600,modules:['obsidian']};
  const bytes=Buffer.from(JSON.stringify(claims));
  const license={payload:bytes.toString('base64url'),signature:crypto.sign(null,bytes,fs.readFileSync(privateKey)).toString('base64url'),keyId:'local-v1'};
  fs.writeFileSync(path.join(data,'module-license.json'),JSON.stringify(license));
  fs.writeFileSync(path.join(data,'modules.json'),JSON.stringify({schemaVersion:1,enabled:{obsidian:true}}));
  return true;
}
(async()=>{
  fs.mkdirSync(data,{recursive:true});fs.mkdirSync(vault);fs.writeFileSync(note,original);fs.writeFileSync(path.join(pkg,'portable.ini'),'[portable]\n');
  // Worker-only still starts the app for fixture canvas rendering and verifies
  // screenshot_runtime_status through the real module gate before worker tests.
  const signedProFixture=authorizeProFixture();
  const sourceExe=process.env.TAURI_TEST_EXE||path.join(root,'src-tauri/target/release/select2ai-tauri.exe');fs.copyFileSync(sourceExe,exe);
  const runtime=process.env.TAURI_TEST_OCR_RUNTIME||path.join(path.dirname(sourceExe),'ocr-runtime');
  fs.cpSync(runtime,path.join(pkg,'ocr-runtime'),{recursive:true});
  assert.deepEqual(fs.readFileSync(path.join(pkg,'ocr-runtime/manifest.json')),fs.readFileSync(path.join(root,'scripts/prepare-ocr-runtime.manifest.json')),'Pinned runtime copied beside isolated EXE');
  const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  report={...report,version:require('../src-tauri/tauri.conf.json').version,executableSha256:sha(exe),ocrManifestSha256:sha(path.join(pkg,'ocr-runtime/manifest.json'))};
  server=http.createServer(async(req,res)=>{
    try{const chunks=[];let bytes=0;for await(const chunk of req){bytes+=chunk.length;assert.ok(bytes<4*1024*1024);chunks.push(chunk);}assert.equal(req.method,'POST');assert.equal(req.url,'/v1/chat/completions');const body=JSON.parse(Buffer.concat(chunks));
      if(body.stream){
        assert.equal(typeof body.messages.at(-1).content,'string','Ordinary actions send edited text, not screenshot pixels');
        assert.ok(body.messages.at(-1).content.includes('SCREENSHOT FIXTURE 12345'));
        actionRequests.push(body);res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: '+JSON.stringify({choices:[{delta:{content:'ordinary fixture answer'}}]})+'\n\n');res.end('data: [DONE]\n\n');return;
      }
      const content=body.messages.at(-1).content;assert.ok(Array.isArray(content),'Vision uses multimodal input');
      const data=content.find(part=>part.type==='image_url').image_url.url;assert.ok(data.startsWith('data:image/png;base64,'));
      const png=Buffer.from(data.split(',')[1],'base64');assert.equal(png.subarray(1,4).toString(),'PNG');
      assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],global.visionCropDimensions,'Only the verified fixture crop is uploaded');
      requests.push(body);res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:invalidReply?'length':'stop',message:{content:screenFixture.lines.join('\n')}}]}));
    }catch(error){res.writeHead(400);res.end(String(error));}
  });await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const provider={id:'fixture',name:'Disposable loopback',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,apiKey:'',model:'fixture-model'};
  const config={aiProviders:[provider],defaultProviderId:provider.id,mcpServers:[],promptProfiles:[],actionItems:[{id:'capture',name:'Fixture capture',enabled:true,obsidianCapture:{}}],chatHotkey:'',actionHotkey:'',obsidian:{enabled:true,vaultPath:vault,captureNotePath:'screenshots.md',captureFormat:'plain',createIfMissing:true,includeSourceTitle:false,includeSourceLink:false,includeTimestamp:false},screenshot:{enabled:true,hotkey:'',language:'eng',providerId:provider.id,actionId:'capture',previewBeforeSave:true}};
  fs.writeFileSync(path.join(data,'config.json'),JSON.stringify(config));
  const reservation=http.createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
  const env={...process.env,APPDATA:path.join(temp,'roaming'),LOCALAPPDATA:path.join(temp,'local'),SELECT2AI_CONTEXT_PORT:'0',TAURI_TEST_HOTKEY:'Control+Shift+F11',WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`};delete env.WEBVIEW2_USER_DATA_FOLDER;
  child=spawn(exe,[],{cwd:pkg,env,stdio:'ignore'});child.on('error',error=>console.error(error));
  const chat=await connect(port,'chat');await until(()=>chat.evaluate('!!window.__TAURI__?.core?.invoke'),'Tauri IPC');
  const invoke=(client,command,args={})=>client.evaluate(`window.__TAURI__.core.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`);
  if(signedProFixture){
    const modules=await invoke(chat,'get_modules');
    assert.equal(modules.edition,'pro');assert.equal(modules.development,false);
    assert.equal(modules.license.state,'valid');assert.ok(modules.modules.find(item=>item.id==='obsidian')?.active,'Signed fixture license activates the real Obsidian gate');
    report.signedProAuthorization=true;
  }
  assert.equal(await invoke(chat,'screenshot_runtime_status'),null);
  const modelPath=path.join(pkg,'ocr-runtime/tessdata/eng.traineddata'),modelBytes=fs.readFileSync(modelPath),changedModel=Buffer.from(modelBytes);changedModel[0]^=1;
  try {
    fs.writeFileSync(modelPath,changedModel);
    await assert.rejects(()=>invoke(chat,'screenshot_runtime_status'),'Rust IPC rejects a changed pinned model');
    const rejected=spawnSync(exe,['--ocr-worker'],{cwd:pkg,input:framedRequest(bmpFromRgba(100,40,Buffer.alloc(100*40*4,255)),'eng'),windowsHide:true,timeout:10000,maxBuffer:3*1024*1024});
    if(rejected.error)throw rejected.error;assert.notEqual(rejected.status,0,'Actual worker rejects changed pinned model with valid binary request');assert.equal(rejected.stdout.length,0,'Corrupt runtime produces no OCR frame');
  } finally { fs.writeFileSync(modelPath,modelBytes); }
  const malformed=spawnSync(exe,['--ocr-worker'],{cwd:pkg,input:Buffer.from('not-an-ocr-request'),encoding:'utf8',windowsHide:true,timeout:10000,maxBuffer:3*1024*1024});
  if(malformed.error)throw malformed.error;assert.notEqual(malformed.status,0,'Actual worker rejects malformed binary protocol');assert.equal(malformed.stdout.trim(),'');
  const quality=[];
  for(const fixture of fixtures){const pixels=await renderFixture(chat,fixture);const bmp=bmpFromRgba(pixels.width,pixels.height,pixels.rgba);fs.writeFileSync(path.join(artifacts,fixture.id+'.bmp'),bmp);const doc=worker(bmp,fixture.language),errorRate=cer(fixture.lines.join('\n'),doc.text);quality.push({id:fixture.id,language:fixture.language,expected:fixture.lines.join('\n'),actual:doc.text,cer:errorRate,lines:doc.lines.length});}
  fs.writeFileSync(path.join(artifacts,'quality.json'),JSON.stringify({normalization:'NFKC, remove whitespace; character Levenshtein distance',clearSingleColumnTarget:0.02,sampleCount:quality.length,fixtures:quality},null,2));
  report={...report,realWorker:true,qualitySamples:quality.length,quality,representativeCorpus:false,corruptRuntimeRejected:true,malformedWorkerProtocolRejected:true};
  assert.ok(quality.every(item=>item.cer<=0.02),'All three generated clear single-column fixtures meet CER <=2%; inspect quality.json for actual values');
  if(workerOnly){report={...report,passed:true,screenIpc:false,loopback:false,scope:'Worker quality only; screen flow explicitly not exercised'};return;}
  const screen=await connect(port,'screenshot');
  // Startup keeps chat hidden. Put only the disposable fixture window on the
  // cursor monitor that the real capture implementation will read.
  await invoke(chat,'show_chat');
  execFileSync('powershell.exe',['-NoProfile','-Command',`
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class FixtureWindow{[DllImport("user32.dll")]public static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int height,uint flags);}'
    $r=[System.Windows.Forms.Screen]::FromPoint([System.Windows.Forms.Cursor]::Position).WorkingArea
    $h=(Get-Process -Id ${child.pid}).MainWindowHandle
    if($h -eq 0 -or ![FixtureWindow]::SetWindowPos($h,[IntPtr](-1),($r.X+20),($r.Y+20),900,650,0x40)){throw 'Disposable fixture window positioning failed'}
  `],{stdio:'pipe'});
  const rendered=await renderFixture(chat,screenFixture,true);global.currentFixtureHeight=rendered.fixtureHeight;await sleep(300);
  await screen.evaluate(`window.__realLoadFrame=loadFrame;loadFrame=async(...args)=>{await new Promise(resolve=>window.__resumeFrame=resolve);return window.__realLoadFrame(...args);}`);
  const view=await invoke(chat,'start_screenshot');assert.equal(view.state,'selecting');
  await until(()=>screen.evaluate('typeof window.__resumeFrame === "function"'),'Hidden frame preparation started');
  assert.equal(await screen.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'),false,'Selection window remains hidden before image decode/draw');
  await screen.evaluate('loadFrame=window.__realLoadFrame;window.__resumeFrame()');
  await until(()=>screen.evaluate('!!frameImage && window.__TAURI__.window.getCurrentWindow().isVisible()'),'Frozen frame painted before window show');
  assert.equal(await screen.evaluate('getComputedStyle(document.querySelector("#selection-help")).display'),'none','No startup selection banner');
  assert.equal(await screen.evaluate('getComputedStyle(document.querySelector("#frame")).cursor'),'crosshair');
  assert.equal(await screen.evaluate('getComputedStyle(document.querySelector("#keyboard-region")).opacity'),'0','No nonessential crop controls shown');
  const again=await invoke(chat,'start_screenshot');assert.equal(again.taskId,view.taskId,'Duplicate start preserves active task');
  for(const command of ['screenshot_image','screenshot_ready','screenshot_select','screenshot_retry','screenshot_save','screenshot_cancel'])await assert.rejects(()=>invoke(chat,command,{taskId:view.taskId,generation:0,x:0,y:0,width:20,height:20,raw:false}),/截图窗口/,'Caller restriction '+command);
  const image=await invoke(screen,'screenshot_image',{taskId:view.taskId});assert.ok(image.startsWith('data:image/bmp;base64,'));
  const fixture=locateFixture(Buffer.from(image.split(',')[1],'base64'));
  const preflight=worker(fixture.bmp,'eng');assert.ok(cer(screenFixture.lines.join('\n'),preflight.text)<=0.02,'Captured crop contains only the known fixture before pipeline/model invocation');
  await assert.rejects(()=>invoke(screen,'screenshot_select',{taskId:'stale-fixture-task',...fixture.region}));
  await until(()=>screen.evaluate('!!frameImage && view?.state === "selecting"'),'Screenshot selection UI loaded');
  await assert.rejects(()=>invoke(screen,'screenshot_ready',{taskId:'stale-fixture-task',generation:0}),'Stale prepare acknowledgement cannot show a window');
  await screen.evaluate(`document.querySelector('#keyboard-region').click();${Object.entries(fixture.region).map(([key,value])=>`document.querySelector('#region-${key}').value=${value}`).join(';')};document.querySelector('#select-region').onclick()`);
  let preview=await invoke(screen,'screenshot_get');assert.equal(preview.state,'recognized');assert.equal(preview.canSave,true);assert.ok(cer(screenFixture.lines.join('\n'),preview.rawText)<=0.02);assert.ok(cer(screenFixture.lines.join('\n'),preview.formattedText)<=0.02);assert.equal(requests.length,0,'Simple quote uses local typesetting');assert.deepEqual(fs.readFileSync(note),original,'Preview does not write');
  assert.equal(await chat.evaluate('window.__TAURI__.core.invoke("screenshot_get").then(v=>v.taskId)'),view.taskId);
  await invoke(screen,'screenshot_hide');await invoke(chat,'screenshot_show');assert.equal((await invoke(screen,'screenshot_get')).taskId,view.taskId);assert.equal(requests.length,0,'Hide/reopen does not invoke a model');
  await until(()=>screen.evaluate('!document.querySelector("#preview").hidden && !document.querySelector("#save").disabled'),'Real screenshot preview UI');
  assert.equal(await screen.evaluate('document.querySelector("#raw-text").value'),preview.rawText);
  await screen.call('Emulation.setDeviceMetricsOverride',{width:760,height:960,deviceScaleFactor:1,mobile:false});
  const previewShot=await screen.call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(artifacts,'ocr-preview.png'),Buffer.from(previewShot.data,'base64'));
  await screen.call('Emulation.clearDeviceMetricsOverride');
  await screen.evaluate('document.querySelector("#save").onclick()');
  const saved=await invoke(screen,'screenshot_get');assert.equal(saved.state,'written');const written=fs.readFileSync(note);assert.deepEqual(written.subarray(0,original.length),original);assert.ok(written.toString('utf8').includes('SCREENSHOT FIXTURE 12345'));assert.equal(requests.length,0);
  await assert.rejects(()=>invoke(screen,'screenshot_save',{taskId:view.taskId,formattedText:preview.formattedText,raw:false}),/提交前确认预览|不能/);assert.deepEqual(fs.readFileSync(note),written,'Repeated save is rejected without appending');assert.equal(requests.length,0);
  const cancelled=await invoke(chat,'start_screenshot');await invoke(screen,'screenshot_cancel',{taskId:cancelled.taskId});assert.equal((await invoke(screen,'screenshot_get')).state,'cancelled');assert.deepEqual(fs.readFileSync(note),written);assert.equal(requests.length,0,'Cancel has no model request');
  const empty=await invoke(chat,'start_screenshot');
  const emptyImage=await invoke(screen,'screenshot_image',{taskId:empty.taskId});
  const emptyFixture=locateFixture(Buffer.from(emptyImage.split(',')[1],'base64'));
  const blank={x:emptyFixture.region.x+Math.floor(emptyFixture.region.width/2),y:emptyFixture.region.y+emptyFixture.region.height-16,width:8,height:8};
  for(let y=blank.y-emptyFixture.region.y;y<blank.y-emptyFixture.region.y+blank.height;y++)for(let x=blank.x-emptyFixture.region.x;x<blank.x-emptyFixture.region.x+blank.width;x++){
    const offset=54+4*(y*emptyFixture.region.width+x);assert.deepEqual([...emptyFixture.bmp.subarray(offset,offset+3)],[255,255,255],'Blank OCR fixture must contain actual verified white pixels');
  }
  const emptyResult=await invoke(screen,'screenshot_select',{taskId:empty.taskId,...blank});assert.equal(emptyResult.state,'failed');assert.equal(requests.length,0,'Blank selection does not call a model');assert.deepEqual(fs.readFileSync(note),written,'Blank selection never writes');await invoke(screen,'screenshot_cancel',{taskId:empty.taskId});
  config.screenshot.previewBeforeSave=false;await invoke(chat,'save_config',{config});
  const automatic=await invoke(chat,'start_screenshot');const autoImage=await invoke(screen,'screenshot_image',{taskId:automatic.taskId});
  const autoFixture=locateFixture(Buffer.from(autoImage.split(',')[1],'base64'));const autoStarted=Date.now();
  const autoSaved=await invoke(screen,'screenshot_select',{taskId:automatic.taskId,...autoFixture.region});
  assert.equal(autoSaved.state,'written','Local simple text skips manual preview');assert.equal(requests.length,0);
  assert.ok(autoSaved.rawText===''&&autoSaved.formattedText==='','Terminal private content is released');
  await assert.rejects(()=>invoke(screen,'screenshot_image',{taskId:automatic.taskId}),'Terminal crop is released');
  const localProcessingMs=Date.now()-autoStarted;
  config.screenshot.mode='vision';config.screenshot.visionAdapter='qwenOcr';config.screenshot.allowImageUpload=true;config.screenshot.previewBeforeSave=true;
  await invoke(chat,'save_config',{config});
  const vision=await invoke(chat,'start_screenshot');const visionImage=await invoke(screen,'screenshot_image',{taskId:vision.taskId});
  const visionFixture=locateFixture(Buffer.from(visionImage.split(',')[1],'base64'));global.visionCropDimensions=[visionFixture.region.width,visionFixture.region.height];
  const beforeVision=fs.readFileSync(note);invalidReply=true;
  const failedVision=await invoke(screen,'screenshot_select',{taskId:vision.taskId,...visionFixture.region});
  assert.equal(failedVision.state,'failed');assert.equal(requests.length,1);assert.deepEqual(fs.readFileSync(note),beforeVision,'Truncated vision response never writes');
  invalidReply=false;const visionPreview=await invoke(screen,'screenshot_retry',{taskId:vision.taskId});
  assert.equal(visionPreview.state,'recognized');assert.equal(visionPreview.canSave,true);assert.equal(visionPreview.rawText,'');assert.equal(visionPreview.canSaveRaw,false);assert.equal(requests.length,2);
  const visionSaved=await invoke(screen,'screenshot_save',{taskId:vision.taskId,raw:false});assert.equal(visionSaved.state,'written');assert.equal(requests.length,2,'Saving cached vision output adds no model call');
  const afterVision=fs.readFileSync(note);assert.ok(afterVision.length>beforeVision.length);
  await assert.rejects(()=>invoke(screen,'screenshot_save',{taskId:vision.taskId,raw:false}));assert.deepEqual(fs.readFileSync(note),afterVision);
  assert.deepEqual(await invoke(chat,'list_sessions'),[],'Screenshot workflow does not create chat sessions');
  for(const request of requests){assert.equal(request.stream,false);assert.equal(request.model,'fixture-model');assert.equal(request.max_tokens,4096);assert.equal(request.messages.length,1,'Dedicated OCR has no system message');const wire=JSON.stringify(request);for(const forbidden of [vault,note,'原有内容不覆盖'])assert.ok(!wire.includes(JSON.stringify(forbidden).slice(1,-1)),'No local path or existing note sent to model');}
  // An OCR-only signed license must support the shared action handshake without
  // Obsidian, a vault target, duplicate model requests, or new public OCR IPC.
  await invoke(chat,'set_module_enabled',{id:'obsidian',enabled:false});
  const now=Math.floor(Date.now()/1000),claimBytes=Buffer.from(JSON.stringify({schemaVersion:1,product:'hupomnema-pro',subject:'isolated OCR-only test',issuedAt:now-30,expiresAt:now+3600,modules:['ocr']}));
  await invoke(chat,'import_module_license',{licenseText:JSON.stringify({payload:claimBytes.toString('base64url'),signature:crypto.sign(null,claimBytes,fs.readFileSync(process.env.TAURI_TEST_SIGNING_KEY)).toString('base64url'),keyId:'local-v1'})});
  await invoke(chat,'set_module_enabled',{id:'ocr',enabled:true});
  const ordinary={id:'ordinary',name:'Ordinary screenshot action',enabled:true,prompt:'Explain {{text}}'};
  config.actionItems.push(ordinary);config.obsidian={enabled:false};config.screenshot={...config.screenshot,mode:'local',allowImageUpload:false,actionId:'ordinary',previewBeforeSave:false};
  await invoke(chat,'save_config',{config});
  const action=await connect(port,'action');
  const recognizeOrdinary=async()=>{
    await invoke(screen,'screenshot_hide');
    const started=await invoke(chat,'start_screenshot');
    const image=await invoke(screen,'screenshot_image',{taskId:started.taskId});
    const crop=locateFixture(Buffer.from(image.split(',')[1],'base64'));
    const recognized=await invoke(screen,'screenshot_select',{taskId:started.taskId,...crop.region});
    assert.equal(recognized.state,'recognized');assert.equal(recognized.canSave,true,'Ordinary actions always require text confirmation');
    return recognized;
  };
  const ordinaryPreview=await recognizeOrdinary();
  assert.equal(actionRequests.length,0,'OCR recognition alone never dispatches the action');
  const editedText=screenFixture.lines.join('\n')+'\nUser-edited text.';
  const handed=await invoke(screen,'screenshot_save',{taskId:ordinaryPreview.taskId,formattedText:editedText,raw:false});
  assert.equal(handed.state,'handedOff');assert.equal(handed.awaitingInput,false);assert.ok(handed.sessionId&&handed.requestId);
  await until(()=>action.evaluate('!busy && document.querySelector(".assistant")?.textContent.includes("ordinary fixture answer")'),'real textLaunch answer');
  assert.equal(actionRequests.length,1);assert.ok(actionRequests[0].messages.at(-1).content.includes('User-edited text.'));
  const stored=await invoke(chat,'get_session',{id:handed.sessionId});assert.equal(stored.source,'action');assert.equal(stored.messages.at(-1).content,'ordinary fixture answer');
  await assert.rejects(()=>invoke(screen,'screenshot_save',{taskId:ordinaryPreview.taskId,raw:false}));assert.equal(actionRequests.length,1,'A confirmed screenshot action is dispatched only once');
  const busyPreview=await recognizeOrdinary();
  const oldAction=await action.evaluate('({sid,requestId})');await action.evaluate('busy=true');
  const rejected=await invoke(screen,'screenshot_save',{taskId:busyPreview.taskId,formattedText:editedText,raw:false});
  assert.equal(rejected.state,'uncertain');assert.equal(rejected.canRetry,false);assert.equal(actionRequests.length,1);
  assert.deepEqual(await action.evaluate('({sid,requestId})'),oldAction,'Busy action window preserves its original request');await action.evaluate('busy=false');
  await invoke(screen,'screenshot_cancel',{taskId:busyPreview.taskId});
  ordinary.freeform=true;await invoke(chat,'save_config',{config});
  const freePreview=await recognizeOrdinary();
  const free=await invoke(screen,'screenshot_save',{taskId:freePreview.taskId,formattedText:editedText,raw:false});
  assert.equal(free.state,'handedOff');assert.equal(free.awaitingInput,true);assert.equal(actionRequests.length,1,'Freeform acceptance waits for user input');
  await action.evaluate('document.getElementById("inp").value="Summarize this.";send()');
  await until(()=>action.evaluate('!busy && document.querySelector(".assistant")?.textContent.includes("ordinary fixture answer")'),'freeform answer');
  assert.equal(actionRequests.length,2);assert.equal(await action.evaluate('sid'),free.sessionId,'Freeform reuses the allocated session');
  assert.ok(await action.evaluate('document.body.textContent.includes("Summarize this.")'),'The submitted freeform instruction stays visible beside the answer');
  assert.deepEqual(fs.readFileSync(note),afterVision,'OCR-only actions never write the previous vault');
  const actionShot=await action.call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(artifacts,'ocr-action-handoff.png'),Buffer.from(actionShot.data,'base64'));
  report={...report,ocrOnlyActionHandoff:true,editedTextDispatchedOnce:true,busyWindowPreserved:true,freeformWaitsForInput:true};
  report={...report,passed:true,screenIpc:true,realFrozenCapture:true,hiddenUntilFrameReady:true,silentCrosshair:true,fixtureOnlyModelInput:true,loopback:requests.length===2,localAutomaticSave:true,localProcessingMs,visionOneCall:true,previewNoWrite:true,saveDeduplicated:true,cancelNoWrite:true,invalidGenerationNoWrite:true,manualRetry:true,callerRestrictions:true,vaultFlowCreatesNoChatSession:true,ordinaryActionRequests:actionRequests.length,physicalHotkey:false,physicalDrag:false,mixedDpi:false,realProvider:false};
})().catch(error=>{report.error=String(error?.stack||error);console.error(error);process.exitCode=1;}).finally(async()=>{
  for(const client of clients)client.close();
  if(child&&child.exitCode===null){try{execFileSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore'});}catch{child.kill();}await sleep(1500);}
  if(server?.listening)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  const destination=path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR||path.join(scratch,'artifacts/screenshot-'+require('../src-tauri/tauri.conf.json').version));fs.mkdirSync(destination,{recursive:true});fs.cpSync(artifacts,destination,{recursive:true});fs.writeFileSync(path.join(destination,'acceptance.json'),JSON.stringify(report,null,2));
  await fs.promises.rm(temp,{recursive:true,force:true,maxRetries:20,retryDelay:300});
  console.log(JSON.stringify({passed:report.passed,workerOnly,qualitySamples:report.qualitySamples,screenIpc:report.screenIpc||false,artifacts:destination},null,2));
});
