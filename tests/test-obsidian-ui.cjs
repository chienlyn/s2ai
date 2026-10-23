// Real Windows WebView2 + Rust IPC. All app data and notes are disposable.
// Run after npm run build + cargo build, or set TAURI_TEST_EXE to a built EXE.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {spawn, execFileSync} = require('node:child_process');
const root = path.resolve(__dirname, '..');
const scratch = path.join(root, '.amp/in');
fs.mkdirSync(scratch, {recursive:true});
const temp = fs.mkdtempSync(path.join(scratch, 'obsidian-ui-'));
const artifacts = path.join(scratch, 'artifacts/obsidian-stage2');
fs.mkdirSync(artifacts, {recursive:true});
const pkg = path.join(temp, 'package');
const data = path.join(pkg, 'data/Select2AI');
const vault = path.join(temp, 'vault');
const note = path.join(vault, 'quotes.md');
const original = Buffer.from('---\r\ntags: [existing]\r\n---\r\n\r\n# Existing note\r\n原有内容不覆盖');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let child, page, modelServer;
const modelRequests = [];
let invalidModelReply = false;
const auxiliaryPages = [];
async function until(fn, description) {
  for (let i=0;i<200;i++) { const result = await fn(); if(result)return result; await sleep(100); }
  throw Error('Timed out: '+description);
}
async function connect(port, label = 'chat') {
  const target = await until(async()=>{
    try { return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t=>t.url.includes(label+'.html')); }
    catch { return null; }
  }, label+' WebView');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject;});
  let next=0; const waiting=new Map();
  ws.onmessage=event=>{
    const message=JSON.parse(event.data), pending=waiting.get(message.id);
    if(!pending)return;
    waiting.delete(message.id);clearTimeout(pending.timer);
    if(message.error || message.result?.exceptionDetails)pending.reject(Error(JSON.stringify(message)));
    else pending.resolve(message.result);
  };
  const call=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++next,timer=setTimeout(()=>{waiting.delete(id);reject(Error(method+' timeout'));},15000);
    waiting.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}));
  });
  return {call,close:()=>ws.close(),
    evaluate:async expression=>(await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true})).result?.value,
    screenshot:async name=>fs.writeFileSync(path.join(artifacts,name+'.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'))};
}
(async()=>{
  fs.mkdirSync(data,{recursive:true});fs.mkdirSync(vault);
  fs.writeFileSync(path.join(pkg,'portable.ini'),'[portable]\n');
  fs.writeFileSync(path.join(data,'config.json'),JSON.stringify({
    aiProviders:[],mcpServers:[],promptProfiles:[],actionItems:[],chatHotkey:'',actionHotkey:'',obsidian:null,future:{keep:true}
  }));
  fs.writeFileSync(note,original);
  const exe=path.join(pkg,'Select2AI.exe');
  fs.copyFileSync(process.env.TAURI_TEST_EXE || path.join(root,'src-tauri/target/debug/select2ai-tauri.exe'),exe);
  const reservation=http.createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
  const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
  const env={...process.env,APPDATA:path.join(temp,'roaming'),LOCALAPPDATA:path.join(temp,'local'),SELECT2AI_CONTEXT_PORT:'0',
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`};
  delete env.WEBVIEW2_USER_DATA_FOLDER;
  child=spawn(exe,[],{cwd:pkg,env,stdio:'ignore'});
  child.on('error',error=>console.error('EXE launch failed:',error));
  page=await connect(port);
  await until(()=>page.evaluate('typeof showSettings === "function"'),'chat script');
  await page.evaluate('showSettings()');
  const settings=expression=>page.evaluate(`document.querySelector('#settings-frame').contentWindow.eval(${JSON.stringify(expression)})`);
  await until(()=>settings('typeof obsidianDraft === "function" && !!document.querySelector("#obsidian-vaultPath").oninput'),'settings loaded');
  await settings('setTab("obsidian")');
  assert.equal(await settings('cfg.obsidian'),null,'Opening tab does not initialize config');
  assert.equal(await settings('document.querySelector("#obsidian-defaultFolder").value'),'Clippings/AI');
  assert.equal(await settings('document.querySelector("#obsidian-captureNotePath").value'),'quotes.md');
  await settings(`document.querySelector('#obsidian-vaultPath').value=${JSON.stringify(vault)};document.querySelector('#obsidian-vaultPath').dispatchEvent(new Event('input'));document.querySelector('#obsidian-enabled').checked=true;document.querySelector('#obsidian-enabled').dispatchEvent(new Event('change'))`);
  await settings('checkObsidianConfig()');
  assert.match(await settings('document.querySelector("#obsidian-result").textContent'),/实际绝对目标/);
  assert.deepEqual(fs.readFileSync(note),original,'Check did not modify note');
  assert.equal(fs.existsSync(path.join(data,'obsidian-writes.sqlite')),false,'Check does not create journal');
  await settings('window.confirm=()=>false;testObsidianCapture()');
  assert.deepEqual(fs.readFileSync(note),original,'Cancelled confirmation did not write');
  await settings('window.confirm=message=>{window.__testConfirmation=message;return true};testObsidianCapture()');
  assert.match(await settings('document.querySelector("#obsidian-write-result").textContent'),/written/);
  assert.match(await settings('window.__testConfirmation'),/quotes\.md/);
  const after=fs.readFileSync(note);
  assert.deepEqual(after.subarray(0,original.length),original,'Append retained all original bytes');
  assert.ok(after.toString('utf8').includes('> Select2AI Obsidian 测试摘录 / Test capture'));
  const defaultCallout=after.subarray(original.length).toString('utf8');
  assert.match(defaultCallout,/> \[!note\] [^\r\n]+\r?\n/,'Default Quote mode is an expanded callout');
  assert.equal((defaultCallout.match(/> \[!note\]/g)||[]).length,1);
  assert.ok(!defaultCallout.includes('#capture')&&!defaultCallout.includes('<!--'),'Callouts have no tags or hidden IDs');
  assert.equal(JSON.parse(fs.readFileSync(path.join(data,'config.json'),'utf8')).obsidian,null,'Test did not save draft');
  assert.ok(fs.existsSync(path.join(data,'obsidian-writes.sqlite')));
  const receipt=await settings(`(async()=>invoke('test_obsidian_capture',{config:obsidianDraft(),requestId:'ui-retry',expectedAbsolutePath:(await invoke('check_obsidian_config',{config:obsidianDraft()})).absolutePath}))()`);
  assert.equal(receipt.status,'written');
  const once=fs.readFileSync(note);
  const again=await settings(`invoke('test_obsidian_capture',{config:obsidianDraft(),requestId:'ui-retry',expectedAbsolutePath:${JSON.stringify(receipt.absolutePath)}})`);
  assert.equal(again.status,'alreadyWritten');assert.deepEqual(fs.readFileSync(note),once);
  await settings('save()');
  assert.match(await settings('document.querySelector("#msg").textContent'),/已保存/);
  let saved=JSON.parse(fs.readFileSync(path.join(data,'config.json'),'utf8'));
  assert.equal(saved.obsidian.defaultFolder,'Clippings/AI');
  assert.equal(saved.obsidian.vaultPath,vault);assert.deepEqual(saved.future,{keep:true});
  await settings('load()');
  assert.equal(await settings('document.querySelector("#obsidian-vaultPath").value'),vault);
  assert.equal(await settings('document.querySelector("#obsidian-defaultFolder").value'),'Clippings/AI');
  await page.call('Emulation.setDeviceMetricsOverride',{width:900,height:760,deviceScaleFactor:1,mobile:false});
  await sleep(100);await page.screenshot('settings-wide');
  await page.call('Emulation.setDeviceMetricsOverride',{width:390,height:700,deviceScaleFactor:1,mobile:false});
  await sleep(100);await page.screenshot('settings-narrow');
  assert.equal(await settings('document.documentElement.scrollWidth<=innerWidth'),true,'No narrow-screen horizontal overflow');
  assert.equal(await settings('(()=>{const c=document.querySelector("#content");c.scrollTop=c.scrollHeight;const b=document.querySelector("#obsidian-test").getBoundingClientRect();return b.width>0&&b.right<=innerWidth})()'),true,'Test button remains reachable');
  const {frameTree}=await page.call('Page.getFrameTree');
  const settingsFrame=frameTree.childFrames.find(f=>f.frame.url.includes('settings.html'));
  assert.ok(settingsFrame,'Embedded settings frame is present');
  const {nodes}=await page.call('Accessibility.getFullAXTree',{frameId:settingsFrame.frame.id});
  assert.ok(nodes.some(n=>!n.ignored&&n.role?.value==='button'&&n.name?.value==='测试写入（会修改文件）'));
  await settings('editObsidian("captureNotePath","../escape.md");checkObsidianConfig()');
  assert.match(await settings('document.querySelector("#obsidian-result").textContent'),/检查失败/);
  assert.deepEqual(fs.readFileSync(note),once,'Unsafe target check leaves original note unchanged');
  await settings('editObsidian("captureNotePath","new/note.md");editObsidian("createParentFolders",true);editObsidian("captureFormat","plain");testObsidianCapture()');
  assert.match(await settings('document.querySelector("#obsidian-write-result").textContent'),/written/);
  const plain=fs.readFileSync(path.join(vault,'new/note.md'),'utf8');
  assert.ok(plain.startsWith('Select2AI Obsidian 测试摘录 / Test capture\n'));
  assert.ok(!plain.includes('<!--')
&&!plain.includes('> '),'Plain mode has no hidden markers or quotation prefix');
  // Stage 2: real settings creation, toolbar result rendering and Rust action IPC.
  // The selection boundary uses fixture text; this does not inject a physical Ctrl hold.
  await settings('editObsidian("captureNotePath","quotes.md");editObsidian("captureFormat","plain");addObsidianAction();save()');
  assert.match(await settings('document.querySelector("#msg").textContent'),/已保存/);
  const captureId=await settings('cfg.actionItems.find(a=>a.obsidianCapture != null).id');
  assert.equal(await settings('document.querySelector("#actions textarea")'),null,'Local card has no prompt');
  const toolbar=await connect(port,'toolbar'), actionPage=await connect(port,'action');
  auxiliaryPages.push(toolbar,actionPage);
  await until(()=>toolbar.evaluate('typeof sendCapture === "function"'),'toolbar script');
  assert.equal(await toolbar.evaluate('window.__TAURI__.window.getCurrentWindow().isResizable()'),false,'Toolbar is a fixed bar, not a user-resizable window');
  await actionPage.evaluate('window.__captureActionInits=0;window.__TAURI__.event.listen("action-init",()=>window.__captureActionInits++)');
  const showToolbar=async()=>{
    const previous=await toolbar.evaluate('generation');
    await page.evaluate('invoke("show_toolbar",{x:40,y:40})');
    await until(()=>toolbar.evaluate(`generation>${previous} && toolbarVisible`),'toolbar re-show generation');
    await toolbar.evaluate('refresh()');
  };
  await showToolbar();
  await until(()=>toolbar.evaluate(`!!document.querySelector('[data-id="${captureId}"]')`),'Saved capture action hot reloads');
  assert.deepEqual(await page.evaluate('invoke("list_sessions")'),[]);
  const selection='实际选区 / literal {{context}}\n第二行 🙂\n\n```js\nconst x = "<quote>";\n```';
  const beforeCapture=fs.readFileSync(note);
  await toolbar.evaluate(`window.__localCapture={actionId:${JSON.stringify(captureId)},selectedText:${JSON.stringify(selection)},requestId:'ui-stage2',key:'fixture-capture',state:'pending'};task=window.__localCapture;feedbackVisible=false;busy=true;sendCapture(task)`);
  assert.equal(await toolbar.evaluate('task'),null,'Success clears display state');
  assert.equal(await toolbar.evaluate('completed.get("fixture-capture").receipt.status'),'written');
  assert.equal(await toolbar.evaluate('document.querySelector("#status").textContent'),'');
  assert.equal(await toolbar.evaluate('document.querySelector("#feedback").hidden'),true,'Successful capture has no persistent feedback');
  assert.equal(await toolbar.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'),false,'Same-generation success hides toolbar');
  const captured=fs.readFileSync(note);
  assert.deepEqual(captured.subarray(0,beforeCapture.length),beforeCapture);
  assert.equal(captured.subarray(beforeCapture.length).toString('utf8'),selection+'\r\n\r\n','Only literal selection is appended; no AI prompt');
  assert.equal(await actionPage.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'),false,'Capture does not open AI action window');
  assert.equal(await actionPage.evaluate('window.__captureActionInits'),0);
  assert.deepEqual(await page.evaluate('invoke("list_sessions")'),[],'Capture does not create chat sessions');
  const localAgain=await toolbar.evaluate('invoke("run_action",{actionId:window.__localCapture.actionId,selectedText:window.__localCapture.selectedText,requestId:window.__localCapture.requestId})');
  assert.equal(localAgain.status,'alreadyWritten');assert.deepEqual(fs.readFileSync(note),captured);
  await showToolbar();
  assert.equal(await toolbar.evaluate('document.querySelector("#feedback").hidden'),true,'Re-show does not restore cached success');
  assert.equal(await toolbar.evaluate('captureStatus.hidden'),true);
  await toolbar.screenshot('toolbar-capture-success');
  await assert.rejects(()=>toolbar.evaluate('invoke("open_obsidian_capture",{requestId:"unissued-receipt"})'));
  assert.deepEqual(fs.readFileSync(note),captured,'Open never rewrites notes');
  fs.writeFileSync(note,'external edit');
  await toolbar.evaluate('task=window.__localCapture;busy=true;sendCapture(task)');
  assert.equal(await toolbar.evaluate('task.state'),'uncertain');
  assert.equal(await toolbar.evaluate('document.querySelector("#feedback").hidden'),false,'Uncertain receipt is shown');
  assert.equal(await toolbar.evaluate('document.querySelector("#retry").hidden'),false);
  assert.equal(await toolbar.evaluate('document.querySelector("#original").textContent'),selection);
  await toolbar.evaluate('refresh()');
  assert.equal(await toolbar.evaluate('task.state'),'uncertain','Refresh preserves unresolved result');
  assert.equal(fs.readFileSync(note,'utf8'),'external edit');
  await toolbar.evaluate('document.querySelector("#dismiss").onclick()');
  assert.equal(await toolbar.evaluate('document.querySelector("#feedback").hidden'),true);
  assert.equal(await toolbar.evaluate('task.requestId'),'ui-stage2','Dismissing uncertainty preserves the request');
  assert.equal(await toolbar.evaluate('captureStatus.hidden'),false,'Collapsed uncertainty has a compact reopen control');
  await toolbar.evaluate('captureStatus.onclick()');
  assert.equal(await toolbar.evaluate('document.querySelector("#feedback").hidden'),false);
  assert.equal(await toolbar.evaluate('document.querySelector(".close").disabled'),false);
  await toolbar.evaluate('hide()');
  assert.equal(await toolbar.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'),false);
  assert.equal(await toolbar.evaluate('task.requestId'),'ui-stage2','Closing keeps unresolved state');
  await showToolbar();
  assert.equal(await toolbar.evaluate('document.querySelector("#feedback").hidden'),true);
  assert.equal(await toolbar.evaluate('captureStatus.hidden'),false);
  assert.equal(fs.readFileSync(note,'utf8'),'external edit','Dismiss/close/re-show never resends');
  await toolbar.evaluate('captureStatus.onclick()');
  await toolbar.screenshot('toolbar-capture-uncertain');
  await page.evaluate(`(async()=>{const c=await invoke('get_config');const a=c.actionItems.find(a=>a.id===${JSON.stringify(captureId)});delete a.obsidianCapture;a.prompt='DO NOT SEND TO MODEL';await invoke('save_config',{config:c})})()`);
  await toolbar.evaluate('busy=true;sendCapture(task)');
  assert.match(await toolbar.evaluate('task.error'),/不能转为 AI/);
  assert.equal(await actionPage.evaluate('window.__captureActionInits'),0,'A changed action type cannot reroute old capture text to AI');
  assert.equal(fs.readFileSync(note,'utf8'),'external edit');
  // AI capture uses only an ephemeral loopback model and the disposable vault.
  // Inject the selection at the same fixture boundary as the local toolbar test.
  modelServer=http.createServer(async(req,res)=>{
    try {
      const chunks=[];
      for await(const chunk of req)chunks.push(chunk);
      modelRequests.push({method:req.method,url:req.url,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))});
      if(req.method!=='POST'||req.url!=='/v1/chat/completions') {
        res.writeHead(404);res.end();return;
      }
      res.writeHead(200,{'Content-Type':'application/json'});
      const tasks=JSON.parse(modelRequests.at(-1).body.messages[1].content).tasks;
      const slots=Object.fromEntries(Object.keys(tasks).map(key=>[key,key.startsWith('title_')?'内容标题：测试摘录':'本地模拟摘要']));
      res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(invalidModelReply?{}:slots)}}]}));
    } catch(error) { res.writeHead(400);res.end(String(error)); }
  });
  modelServer.requestTimeout=5000;
  await new Promise((resolve,reject)=>{modelServer.once('error',reject);modelServer.listen(0,'127.0.0.1',resolve);});
  const provider={id:'ui-loopback',name:'Disposable loopback',baseUrl:`http://127.0.0.1:${modelServer.address().port}/v1`,apiKey:'',model:'loopback-model'};
  const aiTarget={providerId:provider.id,baseUrl:provider.baseUrl,model:provider.model};
  const aiTemplate='### 摘要\n{{用中文概括原文，不超过60个汉字}}\n\n### 原文\n{{text}}';
  await settings(`load().then(()=>{cfg.aiProviders=[${JSON.stringify(provider)}];cfg.defaultProviderId=${JSON.stringify(provider.id)};addObsidianAction()})`);
  const aiId=await settings('cfg.actionItems[cfg.actionItems.length-1].id');
  const aiCard=`#actions details[data-id="${aiId}"]`;
  const aiField=field=>`${aiCard} [data-field="${field}"]`;
  const setAiField=(field,value,event='change')=>settings(`(()=>{const field=document.querySelector(${JSON.stringify(aiField(field))});field.${typeof value==='boolean'?'checked':'value'}=${JSON.stringify(value)};field.dispatchEvent(new Event(${JSON.stringify(event)}))})()`);
  const readAiField=(field,property='value')=>settings(`document.querySelector(${JSON.stringify(aiField(field))}).${property}`);
  assert.equal(await readAiField('obsidian-mode'),'local');
  assert.equal(await settings(`document.querySelector(${JSON.stringify(aiField('obsidian-ai-template'))})`),null);
  await setAiField('obsidian-mode','ai');
  assert.equal(await readAiField('obsidian-mode'),'ai');
  assert.ok(await readAiField('obsidian-ai-template'),'Switching to AI renders the template textarea');
  assert.equal(await readAiField('obsidian-ai-providerId'),'','AI initially inherits the default provider');
  await setAiField('obsidian-mode','local');
  assert.equal(await settings(`Object.hasOwn(cfg.actionItems.find(a=>a.id===${JSON.stringify(aiId)}).obsidianCapture,'ai')`),false);
  assert.equal(await settings(`document.querySelector(${JSON.stringify(aiField('obsidian-ai-template'))})`),null);
  await setAiField('obsidian-mode','ai');
  await setAiField('obsidian-ai-template',aiTemplate,'input');
  await setAiField('obsidian-ai-providerId',provider.id);
  await setAiField('obsidian-ai-providerId','');
  assert.equal(await settings(`Object.hasOwn(cfg.actionItems.find(a=>a.id===${JSON.stringify(aiId)}).obsidianCapture.ai,'providerId')`),false,'Default provider removes the optional override');
  await setAiField('obsidian-ai-providerId',provider.id);
  await setAiField('obsidian-collapsed',true);
  await settings('save()');
  assert.match(await settings('document.querySelector("#msg").textContent'),/已保存/);
  saved=JSON.parse(fs.readFileSync(path.join(data,'config.json'),'utf8'));
  assert.deepEqual(saved.actionItems.find(a=>a.id===aiId).obsidianCapture,{ai:{template:aiTemplate,providerId:provider.id},collapsed:true});
  assert.deepEqual(saved.aiProviders,[provider]);
  assert.equal(saved.defaultProviderId,provider.id);
  await settings('load();');
  assert.equal(await readAiField('obsidian-mode'),'ai');
  assert.equal(await readAiField('obsidian-ai-template'),aiTemplate);
  assert.equal(await readAiField('obsidian-ai-providerId'),provider.id);
  assert.equal(await readAiField('obsidian-collapsed','checked'),true);
  await page.call('Emulation.setDeviceMetricsOverride',{width:900,height:760,deviceScaleFactor:1,mobile:false});
  await settings(`setTab('actions');document.querySelector(${JSON.stringify(aiCard)}).open=true;document.querySelector(${JSON.stringify(aiField('obsidian-ai-template'))}).scrollIntoView({block:'center'})`);
  await sleep(100);await page.screenshot('settings-ai');
  await toolbar.evaluate('refresh()');
  assert.equal(await toolbar.evaluate(`!!document.querySelector('[data-id="${aiId}"]')`),true);
  const beforeAi=fs.readFileSync(note);
  const aiArgs={actionId:aiId,selectedText:selection,requestId:'ui-ai-unconfirmed'};
  await assert.rejects(()=>toolbar.evaluate(`invoke('run_action',${JSON.stringify(aiArgs)})`),/尚未确认 AI/);
  assert.equal(modelRequests.length,0,'Unconfirmed AI never contacts the model');
  await assert.rejects(()=>toolbar.evaluate(`invoke('run_action',${JSON.stringify({...aiArgs,requestId:'ui-ai-no-target',allowAi:true})})`),/确认信息不一致/);
  assert.equal(modelRequests.length,0,'AI consent without an exact target never contacts the model');
  for(const [field,value] of [['providerId','wrong-provider'],['baseUrl',provider.baseUrl+'/wrong'],['model','wrong-model']]) {
    await assert.rejects(()=>toolbar.evaluate(`invoke('run_action',${JSON.stringify({...aiArgs,requestId:'ui-ai-wrong-'+field,allowAi:true,aiTarget:{...aiTarget,[field]:value}})})`),/确认信息不一致/);
    assert.equal(modelRequests.length,0,'Wrong '+field+' never contacts the model');
  }
  assert.deepEqual(fs.readFileSync(note),beforeAi,'Rejected AI requests never write');
  await showToolbar();
  await toolbar.evaluate(`window.__aiCapture={actionId:${JSON.stringify(aiId)},selectedText:${JSON.stringify(selection)},requestId:'ui-ai-success',key:'fixture-ai',ai:true,aiTarget:${JSON.stringify(aiTarget)},state:'pending'};task=window.__aiCapture;feedbackVisible=false;busy=true;sendCapture(task)`);
  assert.equal(await toolbar.evaluate('task'),null,'AI success also clears display state');
  assert.equal(await toolbar.evaluate('completed.get("fixture-ai").receipt.status'),'written');
  assert.equal(await toolbar.evaluate('document.querySelector("#status").textContent'),'');
  assert.equal(await toolbar.evaluate('document.querySelector("#feedback").hidden'),true);
  assert.equal(await toolbar.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'),false);
  const aiWritten=fs.readFileSync(note);
  assert.deepEqual(aiWritten.subarray(0,beforeAi.length),beforeAi,'AI append preserves all existing bytes');
  const aiAppend=aiWritten.subarray(beforeAi.length).toString('utf8').replaceAll('\r\n','\n');
  assert.match(aiAppend,/> \[!note\]- AI 整理\n/);
  assert.equal((aiAppend.match(/> \[!note\]/g)||[]).length,1,'Exactly one outer callout');
  assert.ok(aiAppend.includes('> ### 摘要\n> 本地模拟摘要\n> \n> ### 原文\n'+selection.split('\n').map(line=>'> '+line).join('\n')),'Template structure and literal selection, including braces, are retained');
  assert.ok(!aiAppend.includes('#capture')&&!aiAppend.includes('<!--'),'AI callout has no capture tags or hidden IDs');
  assert.equal(modelRequests.length,1);
  const request=modelRequests[0];
  assert.equal(request.method,'POST');assert.equal(request.url,'/v1/chat/completions');
  assert.equal(request.body.stream,false);assert.equal(request.body.model,provider.model);
  assert.deepEqual(Object.keys(request.body).sort(),['messages','model','stream'],'No extra model payload fields');
  assert.equal(request.body.messages.length,2);
  for(const message of request.body.messages)assert.deepEqual(Object.keys(message).sort(),['content','role'],'Messages contain no context or metadata fields');
  assert.equal(request.body.messages[0].role,'system');assert.equal(request.body.messages[1].role,'user');
  assert.deepEqual(JSON.parse(request.body.messages[1].content),{selectedText:selection,tasks:{slot0:'用中文概括原文，不超过60个汉字'}},'Only selectedText and slot tasks are sent, without context or source metadata');
  const wire=JSON.stringify(request.body);
  for(const forbidden of [vault,vault.replaceAll('\\','/'),note,'external edit','原有内容不覆盖','### 摘要','### 原文']) {
    assert.ok(!wire.includes(JSON.stringify(forbidden).slice(1,-1)),'No local path, vault content or static template leaked: '+forbidden);
  }
  for(const key of ['tools','tool_choice','metadata','context','source','title','url','timestamp'])assert.equal(Object.hasOwn(request.body,key),false,'No '+key+' in model payload');
  await showToolbar();
  assert.equal(await toolbar.evaluate('document.querySelector("#feedback").hidden'),true);
  await toolbar.screenshot('toolbar-ai');
  await toolbar.evaluate('task=window.__aiCapture;busy=true;sendCapture(task)');
  assert.equal(await toolbar.evaluate('task'),null);
  assert.equal(await toolbar.evaluate('completed.get("fixture-ai").receipt.status'),'alreadyWritten');
  assert.equal(modelRequests.length,1,'Cached retry does not call the model again');
  assert.deepEqual(fs.readFileSync(note),aiWritten,'Cached retry does not append again');
  invalidModelReply=true;
  await showToolbar();
  await toolbar.evaluate(`task={actionId:${JSON.stringify(aiId)},selectedText:${JSON.stringify(selection)},requestId:'ui-ai-invalid',key:'fixture-ai-invalid',ai:true,aiTarget:${JSON.stringify(aiTarget)},state:'pending'};busy=true;sendCapture(task)`);
  assert.equal(modelRequests.length,2,'Invalid generation exercised the loopback model');
  assert.equal(await toolbar.evaluate('task.state'),'failed');
  assert.match(await toolbar.evaluate('task.error'),/AI 指令结果缺失/,'Failure is the invalid slot response, not an unrelated IPC error');
  assert.equal(modelRequests[1].body.stream,false);
  assert.match(await toolbar.evaluate('document.querySelector("#status").textContent'),/摘录失败/);
  assert.equal(await toolbar.evaluate('document.querySelector("#feedback").hidden'),false);
  assert.equal(await toolbar.evaluate('document.querySelector("#retry").hidden'),false);
  assert.equal(await toolbar.evaluate('document.querySelector("#original").textContent'),selection);
  assert.deepEqual(fs.readFileSync(note),aiWritten,'Invalid slot response never writes');
  await toolbar.evaluate('document.querySelector("#dismiss").onclick()');
  assert.equal(await toolbar.evaluate('document.querySelector("#feedback").hidden'),true);
  assert.equal(await toolbar.evaluate('task.requestId'),'ui-ai-invalid');
  assert.equal(await toolbar.evaluate('captureStatus.hidden'),false);
  await toolbar.evaluate('captureStatus.onclick()');
  assert.equal(await toolbar.evaluate('document.querySelector("#retry").hidden'),false);
  assert.equal(modelRequests.length,2,'Dismiss/reopen never retries the failed AI request');
  assert.equal(await actionPage.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'),false,'AI capture does not open the action window');
  assert.equal(await actionPage.evaluate('window.__captureActionInits'),0,'AI capture never initializes an action session');
  assert.deepEqual(await page.evaluate('invoke("list_sessions")'),[],'AI capture does not create chat sessions');
  invalidModelReply=false;
  await setAiField('obsidian-ai-titleTemplate','{{A succinct title for the following content}}','input');
  await settings('save()');
  const titleConfig=JSON.parse(fs.readFileSync(path.join(data,'config.json'),'utf8'));
  assert.equal(titleConfig.actionItems.find(a=>a.id===aiId).obsidianCapture.ai.titleTemplate,'{{A succinct title for the following content}}');
  const beforeTitle=fs.readFileSync(note);
  await showToolbar();
  await toolbar.evaluate(`task={actionId:${JSON.stringify(aiId)},selectedText:${JSON.stringify(selection)},requestId:'ui-ai-title',key:'fixture-ai-title',ai:true,aiTarget:${JSON.stringify(aiTarget)},state:'pending'};busy=true;sendCapture(task)`);
  assert.equal(modelRequests.length,3,'Title and body use one additional request, not separate calls');
  const titleAppend=fs.readFileSync(note).subarray(beforeTitle.length).toString('utf8').replaceAll('\r\n','\n');
  assert.match(titleAppend,/> \[!note\]- 内容标题：测试摘录\n/);
  assert.ok(titleAppend.includes('本地模拟摘要'));
  const titleTasks=JSON.parse(modelRequests.at(-1).body.messages[1].content).tasks;
  assert.deepEqual(Object.keys(titleTasks).sort(),['slot0','title_slot0']);
  fs.writeFileSync(path.join(artifacts,'acceptance.json'),JSON.stringify({passed:true,realIpc:true,originalBytesRetained:true,
    stage2LocalAction:true,toolbarFeedback:true,silentSuccess:true,unresolvedDismissReopen:true,noAiWindowOrSession:true,retryDoesNotAppend:true,uncertainPreservesText:true,actionTypeChangeRejected:true,
    readOnlyCheck:true,confirmationCancellation:true,journalRetry:true,configRoundTrip:true,wideNarrow:true,plainCreation:true,
    aiLoopback:true,aiSettingsRoundTrip:true,aiTargetBinding:true,aiPayloadSelectionOnly:true,aiCallout:true,aiCachedRetry:true,aiInvalidResponseNoWrite:true,aiTitleSameRequest:true,
    obsidianRenderedPreview:'Not exercised; actual Obsidian unavailable',
    nativeFolderPicker:'Not exercised; covered by compilation only',vault:'disposable'},null,2));
  console.log('PASS: real WebView2 + Rust IPC; settings and local/loopback AI capture without a confirmation step, silent success and display cleanup, unresolved dismiss/close/reopen, fixed non-resizable toolbar, literal text, retry dedup, frozen AI target, payload privacy, invalid generation no-write, no action window/session, action-type-change protection. Disposable vault and loopback model only; physical Ctrl acquisition, actual Obsidian launching and rendered callout preview not exercised.');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  for(const client of auxiliaryPages)client.close();
  if(page)page.close();
  if(child&&child.exitCode===null){
    // Kill only this test process tree, including its private WebView2 processes.
    try{execFileSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore'});}catch{child.kill();}
    await sleep(1500);
  }
  if(modelServer?.listening) {
    await new Promise(resolve=>{modelServer.close(resolve);modelServer.closeAllConnections();});
  }
  await fs.promises.rm(temp,{recursive:true,force:true,maxRetries:20,retryDelay:300});
});
