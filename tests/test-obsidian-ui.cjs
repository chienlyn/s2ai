'use strict';
// Actual signed Hupomnema EXE + WebView2/IPC + disposable vault/loopback model.
// Selection is injected only through the public controller dependency seam.
// Uncertain-write UI races are covered by obsidian-toolbar-smoke, not fabricated here.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto');
const {spawn,execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const scratch=path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT||path.join(root,'.amp/in'));fs.mkdirSync(scratch,{recursive:true});
const temp=fs.mkdtempSync(path.join(scratch,'obsidian-ui-'));
const artifacts=path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR||path.join(temp,'artifacts'));fs.mkdirSync(artifacts,{recursive:true});
const pkg=path.join(temp,'package'),data=path.join(pkg,'data/Select2AI'),vault=path.join(temp,'vault'),note=path.join(vault,'quotes.md');
const original=Buffer.from('# Disposable note\r\n原有内容不覆盖\r\n');
const report={passed:false,scope:'Signed actual EXE/IPC, public toolbar selection seam, disposable vault and loopback model only',checks:[],limitations:['No physical Ctrl selection','No actual Obsidian application/rendering','Uncertain-write UI tested separately with mock IPC','No real external provider']};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let child,server,invalidReply=false;const clients=[],requests=[],errors=[];
async function until(fn,label){const end=Date.now()+30000;while(Date.now()<end){const v=await fn();if(v)return v;await sleep(100);}throw Error('Timed out: '+label);}
async function connect(port,label){
 const target=await until(async()=>{try{return(await(await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(x=>x.url.includes(label+'.html'));}catch{return null;}},label+' WebView');
 const ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});let seq=0;const pending=new Map();
 ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.method==='Runtime.exceptionThrown')errors.push(m.params);const p=pending.get(m.id);if(!p)return;pending.delete(m.id);clearTimeout(p.timer);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result);};
 const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(Error(method+' timeout'));},20000);pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}));});
 const evaluate=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value;};
 await call('Runtime.enable');const page={call,evaluate,close:()=>ws.close(),ipc:(name,args={})=>evaluate(`window.__TAURI__.core.invoke(${JSON.stringify(name)},${JSON.stringify(args)})`)};clients.push(page);return page;
}
(async()=>{
 assert.ok(process.env.TAURI_TEST_EXE&&path.isAbsolute(process.env.TAURI_TEST_EXE),'Explicit actual Pro executable required');
 assert.ok(process.env.TAURI_TEST_SIGNING_KEY,'Explicit test signing key required');
 for(const d of [data,vault])fs.mkdirSync(d,{recursive:true});fs.writeFileSync(note,original);fs.writeFileSync(path.join(pkg,'portable.ini'),'[portable]\n');
 const now=Math.floor(Date.now()/1000),bytes=Buffer.from(JSON.stringify({schemaVersion:1,product:'hupomnema-pro',subject:'isolated Obsidian acceptance',issuedAt:now-30,expiresAt:now+3600,modules:['obsidian']}));
 fs.writeFileSync(path.join(data,'module-license.json'),JSON.stringify({payload:bytes.toString('base64url'),signature:crypto.sign(null,bytes,fs.readFileSync(process.env.TAURI_TEST_SIGNING_KEY)).toString('base64url'),keyId:'local-v1'}));
 fs.writeFileSync(path.join(data,'modules.json'),JSON.stringify({schemaVersion:1,enabled:{obsidian:true}}));
 fs.writeFileSync(path.join(data,'config.json'),JSON.stringify({aiProviders:[],mcpServers:[],promptProfiles:[],actionItems:[],chatHotkey:'',actionHotkey:'',obsidian:null,future:{keep:true}}));
 server=http.createServer(async(req,res)=>{try{let text='';for await(const c of req)text+=c;const body=JSON.parse(text);assert.equal(req.url,'/v1/chat/completions');assert.equal(req.method,'POST');requests.push(body);const payload=JSON.parse(body.messages[1].content);const slots=Object.fromEntries(Object.keys(payload.tasks).map(k=>[k,k.startsWith('title_')?'测试内容标题':'本地模拟摘要']));res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(invalidReply?{}:slots)}}]}));}catch(e){errors.push(String(e));res.writeHead(500);res.end('fixture failure');}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const provider={id:'fixture',name:'Loopback',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,model:'fixture',apiKey:''};
 const exe=path.join(pkg,'Select2AI.exe');fs.copyFileSync(process.env.TAURI_TEST_EXE,exe);report.exeSha256=crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
 const reservation=http.createServer();await new Promise(r=>reservation.listen(0,'127.0.0.1',r));const port=reservation.address().port;await new Promise(r=>reservation.close(r));
 const env={...process.env,APPDATA:path.join(temp,'roaming'),LOCALAPPDATA:path.join(temp,'local'),SELECT2AI_CONTEXT_PORT:'0',TAURI_TEST_HOTKEY:'Control+Shift+F11',WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`};delete env.WEBVIEW2_USER_DATA_FOLDER;delete env.TAURI_TEST_SIGNING_KEY;
 child=spawn(exe,[],{cwd:pkg,env,stdio:'ignore'});
 const chat=await connect(port,'chat');await until(()=>chat.evaluate('!!window.Modules?.snapshot'),'module snapshot');
 const modules=await chat.ipc('get_modules');assert.equal(modules.edition,'pro');assert.equal(modules.development,false);assert.equal(modules.license.state,'valid');assert.equal(modules.modules.find(x=>x.id==='obsidian').active,true);
 await chat.ipc('show_settings');const settings=x=>chat.evaluate(`document.querySelector('#settings-frame').contentWindow.eval(${JSON.stringify(x)})`);
 await until(()=>settings('typeof obsidianDraft === "function" && !!document.querySelector("#obsidian-vaultPath").oninput'),'licensed settings');
 assert.equal(await settings('cfg.obsidian'),null);assert.equal(await settings('obsidianDraft().defaultFolder'),'Clippings/AI');
 await settings(`editObsidian('vaultPath',${JSON.stringify(vault)});editObsidian('enabled',true);setTab('obsidian');selectEntry('obsidian-sections','ob-verify')`);
 await settings('checkObsidianConfig()');assert.match(await settings('document.getElementById("obsidian-result").textContent'),/实际绝对目标/);assert.deepEqual(fs.readFileSync(note),original);
 await settings('window.confirm=()=>false;testObsidianCapture()');assert.deepEqual(fs.readFileSync(note),original);
 await settings('window.confirm=m=>{window.__confirmation=m;return true};testObsidianCapture()');assert.match(await settings('document.getElementById("obsidian-write-result").textContent'),/written/);assert.match(await settings('window.__confirmation'),/quotes\.md/);
 const config=await settings('obsidianDraft()');const target=await chat.ipc('check_obsidian_config',{config});
 const args={config,requestId:'fixture-dedup',expectedAbsolutePath:target.absolutePath};const first=await chat.ipc('test_obsidian_capture',args);assert.equal(first.status,'written');const once=fs.readFileSync(note);assert.equal((await chat.ipc('test_obsidian_capture',args)).status,'alreadyWritten');assert.deepEqual(fs.readFileSync(note),once);assert.deepEqual(once.subarray(0,original.length),original);
 await settings('save()');let saved=JSON.parse(fs.readFileSync(path.join(data,'config.json')));assert.equal(saved.obsidian.vaultPath,vault);assert.deepEqual(saved.future,{keep:true});assert.equal(Object.hasOwn(saved.obsidian,'defaultFolder'),false);
 await settings('load()');assert.equal(await settings('obsidianDraft().defaultFolder'),'Clippings/AI');
 await assert.rejects(chat.ipc('check_obsidian_config',{config:{...config,captureNotePath:'../escape.md'}}));assert.deepEqual(fs.readFileSync(note),once);
 report.checks.push('Signed production module policy, inert defaults, checks/cancel no write, exact-target confirmed append, preserved original bytes, journal dedup, unsafe path rejection, config roundtrip');
 for(const width of [900,390]){await chat.call('Emulation.setDeviceMetricsOverride',{width,height:760,deviceScaleFactor:1,mobile:false});await settings('setTab("obsidian");selectEntry("obsidian-sections","ob-verify")');assert.equal(await settings('document.documentElement.scrollWidth<=innerWidth'),true);const shot=await chat.call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(artifacts,'settings-'+width+'.png'),Buffer.from(shot.data,'base64'));}await chat.call('Emulation.clearDeviceMetricsOverride');
 await settings(`cfg.aiProviders=[${JSON.stringify(provider)}];cfg.defaultProviderId='fixture';editObsidian('captureFormat','plain');addObsidianAction();save()`);
 const localId=await settings('cfg.actionItems.at(-1).id');
 await settings(`addObsidianAction();const a=cfg.actionItems.at(-1);a.obsidianCapture={collapsed:true,ai:{providerId:'fixture',template:'### 摘要\\n{{用中文概括原文}}\\n\\n### 原文\\n{{text}}',titleTemplate:'{{A succinct title}}'}};renderActions();save()`);
 const aiId=await settings('cfg.actionItems.at(-1).id');
 const toolbar=await connect(port,'toolbar');const selection='实际选区 / literal {{context}}\n第二行 🙂';
 await until(()=>toolbar.evaluate('typeof toolbar !== "undefined" && !!ToolbarController'),'toolbar controller');
 await toolbar.evaluate(`window.__selection=${JSON.stringify(selection)};window.__fixtureErrors=[];window.__controller=ToolbarController.create({onError:e=>window.__fixtureErrors.push(String(e)),invoke:(command,args)=>command==='get_selection'?Promise.resolve({text:window.__selection}):Modules.invoke(command,args)});`);
 const state=()=>toolbar.evaluate('window.__controller.adapterState("obsidian-capture")');
 const dispatch=async id=>{await toolbar.ipc('show_toolbar',{x:40,y:40});await toolbar.evaluate('toolbar.refresh();window.__controller.reopen()');await toolbar.evaluate(`window.__controller.doAction(window.__controller.state().config.actionItems.find(a=>a.id===${JSON.stringify(id)}))`);};
 const beforeLocal=fs.readFileSync(note);await dispatch(localId);assert.equal((await state()).task,null);assert.equal(await toolbar.evaluate('document.getElementById("feedback").hidden'),true);assert.equal(await toolbar.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'),false);const localWritten=fs.readFileSync(note);assert.equal(localWritten.subarray(beforeLocal.length).toString(),selection+'\r\n\r\n');
 await toolbar.evaluate(`window.__controller.doAction(window.__controller.state().config.actionItems.find(a=>a.id===${JSON.stringify(localId)}))`);assert.deepEqual(fs.readFileSync(note),localWritten);assert.equal(requests.length,0);
 report.checks.push('Actual shared controller and private adapter: selection-seam local capture, silent success, literal text, completed same-generation dedup, no model request');
 const aiAction=(await chat.ipc('get_config')).actionItems.find(a=>a.id===aiId);const aiTarget={providerId:provider.id,baseUrl:provider.baseUrl,model:provider.model};
 await assert.rejects(chat.ipc('run_action',{actionId:aiId,selectedText:selection,requestId:'unconfirmed'}));assert.equal(requests.length,0);
 await assert.rejects(chat.ipc('run_action',{actionId:aiId,selectedText:selection,requestId:'wrong-target',allowAi:true,aiTarget:{...aiTarget,model:'wrong'}}));assert.equal(requests.length,0);
 const beforeAi=fs.readFileSync(note);await dispatch(aiId);assert.equal((await state()).task,null);assert.equal(requests.length,1);const written=fs.readFileSync(note);assert.deepEqual(written.subarray(0,beforeAi.length),beforeAi);const appended=written.subarray(beforeAi.length).toString();assert.match(appended,/> \[!note\]- 测试内容标题/);assert.ok(appended.includes('本地模拟摘要'));assert.ok(appended.includes('{{context}}'));
 const request=requests[0];assert.equal(request.stream,false);assert.equal(request.model,provider.model);assert.deepEqual(Object.keys(request).sort(),['messages','model','stream']);const payload=JSON.parse(request.messages[1].content);assert.deepEqual(Object.keys(payload).sort(),['selectedText','tasks']);assert.equal(payload.selectedText,selection);assert.deepEqual(Object.keys(payload.tasks).sort(),['slot0','title_slot0']);const wire=JSON.stringify(request);for(const forbidden of [vault,note,'原有内容不覆盖'])assert.ok(!wire.includes(JSON.stringify(forbidden).slice(1,-1)));
 invalidReply=true;await dispatch(aiId);assert.equal(requests.length,2);let failed=(await state()).task;assert.equal(failed.state,'failed');assert.match(failed.error,/AI 指令结果缺失/);assert.deepEqual(fs.readFileSync(note),written);
 const failedId=failed.requestId;await toolbar.evaluate('document.getElementById("dismiss").click()');await toolbar.evaluate('document.querySelector(".capture-status").click()');assert.equal((await state()).task.requestId,failedId);assert.equal(requests.length,2);assert.deepEqual(fs.readFileSync(note),written);
 invalidReply=false;await toolbar.evaluate('document.getElementById("retry").onclick()');assert.equal(requests.length,3);assert.equal((await state()).task,null);assert.ok(fs.readFileSync(note).length>written.length);
 assert.deepEqual(await chat.ipc('list_sessions'),[]);assert.deepEqual(await toolbar.evaluate('window.__fixtureErrors'),[]);assert.deepEqual(errors,[]);
 report.checks.push('Explicit AI/target guards, single title+body request, selected-text-only payload, append preserves original bytes, invalid response no write, dismiss/reopen no resend, explicit retry, no chat session');
 report.passed=true;
})().catch(e=>{report.error=e.stack;console.error(e);process.exitCode=1;}).finally(async()=>{for(const p of clients)p.close();if(child&&child.exitCode===null){try{execFileSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore'});}catch{child.kill();}await sleep(500);}if(server?.listening)await new Promise(r=>{server.close(r);server.closeAllConnections();});fs.writeFileSync(path.join(artifacts,'acceptance.json'),JSON.stringify(report,null,2)+'\n');await fs.promises.rm(temp,{recursive:true,force:true,maxRetries:20,retryDelay:300});console.log((report.passed?'PASS':'FAIL')+' signed actual Obsidian UI: '+path.join(artifacts,'acceptance.json'));});
