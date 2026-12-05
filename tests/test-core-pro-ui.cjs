'use strict';
// Real embedded WebView2 + IPC + local SSE; all app data is disposable.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {spawn,execFileSync} = require('node:child_process');
const {DatabaseSync} = require('node:sqlite');
const root = path.resolve(__dirname, '..');
const mode = process.env.TAURI_TEST_MODE || 'core';
assert.ok(['core','pro'].includes(mode));
assert.ok(process.env.TAURI_TEST_EXE, 'TAURI_TEST_EXE must point to a freshly built executable');
const scratch = path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT || path.join(root,'.amp/in')); fs.mkdirSync(scratch,{recursive:true});
const temp = fs.mkdtempSync(path.join(scratch,'core-pro-'));
const profile = path.join(temp,'roaming'), local = path.join(temp,'local'), data = path.join(profile,'Select2AI');
fs.mkdirSync(data,{recursive:true});fs.mkdirSync(local,{recursive:true});
const evidence = path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR || path.join(scratch,'artifacts','core-pro-'+mode)); fs.mkdirSync(evidence,{recursive:true});
const sleep = ms => new Promise(r=>setTimeout(r,ms));
async function until(fn,label){for(let i=0;i<300;i++){const v=await fn();if(v)return v;await sleep(100)}throw Error('Timed out: '+label)}
let app, server, requestCount=0;
const sockets=[];
async function connect(port,file='chat.html'){
  const target=await until(async()=>{try{return(await(await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t=>t.url.includes(file))}catch{return null}},file+' target');
  const socket=new WebSocket(target.webSocketDebuggerUrl);sockets.push(socket);await new Promise((r,j)=>{socket.onopen=r;socket.onerror=j});
  let sequence=0;const waiting=new Map();const exceptions=[];
  socket.onmessage=e=>{const m=JSON.parse(e.data);if(m.method==='Runtime.exceptionThrown')exceptions.push(m.params);const p=waiting.get(m.id);if(!p)return;waiting.delete(m.id);clearTimeout(p.timer);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result)};
  const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++sequence;const timer=setTimeout(()=>{waiting.delete(id);reject(Error('CDP timeout '+method))},20000);waiting.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}))});
  const evaluate=async expression=>{const result=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(result.exceptionDetails)throw Error(JSON.stringify(result.exceptionDetails));return result.result.value};
  await call('Runtime.enable');
  return {call,evaluate,exceptions};
}
function signedLicense(modules, expired=false, ttl=3600){
  const privateKey=process.env.TAURI_TEST_SIGNING_KEY;
  if(!privateKey)throw Error('Pro test needs TAURI_TEST_SIGNING_KEY in the local private repository');
  const now=Math.floor(Date.now()/1000);
  const claims={schemaVersion:1,product:'hupomnema-pro',subject:'isolated test',issuedAt:now-30,expiresAt:expired?now-1:now+ttl,modules};
  const bytes=Buffer.from(JSON.stringify(claims));
  return JSON.stringify({payload:bytes.toString('base64url'),signature:crypto.sign(null,bytes,fs.readFileSync(privateKey)).toString('base64url'),keyId:'local-v1'});
}
(async()=>{
  server=http.createServer((req,res)=>{
    if(req.url.endsWith('/models')){res.writeHead(200,{'Content-Type':'application/json'});res.end('{"data":[{"id":"fixture"}]}');return}
    requestCount++;let body='';req.on('data',c=>body+=c);req.on('end',()=>{
      const input=JSON.parse(body);assert.equal(input.model,'fixture');
      res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('data: '+JSON.stringify({choices:[{delta:{content:'fixture answer'}}]})+'\n\n');res.end('data: [DONE]\n\n');
    });
  });await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const provider={id:'fixture',name:'Local fixture',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,model:'fixture'};
  const hiddenAction={id:'private-action',name:'Private workflow',enabled:true,cli:{launcher:'missing.exe',future:{keep:17}},future:{keep:19}};
  const hiddenProfile={id:'private-profile',name:'Private profile',pi:{launcher:'missing.js',future:{keep:23}}};
  const config={uiLocale:'zh-CN',aiProviders:[provider],defaultProviderId:'fixture',chatHotkey:'',actionHotkey:'',actionItems:[{id:'explain',name:'Explain',enabled:true,prompt:'Explain {{text}}'},hiddenAction],promptProfiles:[{id:'plain',name:'Plain',systemPrompt:''},hiddenProfile],defaultProfileId:'plain',mcpServers:[],obsidian:{enabled:false,future:{keep:29}},future:{keep:31}};
  fs.writeFileSync(path.join(data,'config.json'),JSON.stringify(config));
  const db=new DatabaseSync(path.join(data,'sessions.db'));
  db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,title TEXT NOT NULL DEFAULT '',profile_id TEXT,model TEXT,source TEXT NOT NULL DEFAULT 'chat',messages TEXT NOT NULL DEFAULT '[]',profile_snapshot TEXT)");
  db.prepare('INSERT INTO sessions(id,created_at,updated_at,title,messages,profile_snapshot) VALUES(?,1,1,?,?,?)').run('private-history','Readable private history',JSON.stringify([{role:'user',content:'old question'},{role:'assistant',content:'old private answer'}]),JSON.stringify(hiddenProfile));db.close();
  const exe=path.join(temp,'Select2AI.exe');fs.copyFileSync(process.env.TAURI_TEST_EXE,exe);
  const reservation=http.createServer();await new Promise(r=>reservation.listen(0,'127.0.0.1',r));const port=reservation.address().port;await new Promise(r=>reservation.close(r));
  app=spawn(exe,[],{env:{...process.env,APPDATA:profile,LOCALAPPDATA:local,SELECT2AI_CONTEXT_PORT:'0',TAURI_TEST_HOTKEY:'Control+Shift+F11',WEBVIEW2_USER_DATA_FOLDER:path.join(temp,'webview'),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`},stdio:'ignore'});
  const page=await connect(port);const evaluate=page.evaluate;
  await until(()=>evaluate('window.Modules?.snapshot && typeof newSession === "function"'),'module initialization');
  const ipc=(command,args={})=>evaluate(`window.__TAURI__.core.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`);
  const before=await ipc('get_modules');assert.equal(before.edition,mode);
  assert.equal(before.development,false,'this scenario verifies non-development license behavior');
  assert.equal(before.modules.find(m=>m.id==='mcp').active,true,'MCP is always free');
  assert.ok(before.modules.filter(m=>m.id!=='mcp').every(m=>!m.active));
  assert.deepEqual(before.modules.map(m=>m.id).sort(),mode==='core'?['mcp']:['hermes','local-agents','mcp','obsidian','ocr']);
  await ipc('show_settings');
  const setting=expression=>evaluate(`document.querySelector('#settings-frame').contentWindow.eval(${JSON.stringify(expression)})`);
  await until(()=>setting('typeof cfg !== "undefined" && cfg.actionItems?.length===2'),'settings loaded');
  assert.equal(await setting('!!document.getElementById("tab-mcp") && !document.getElementById("tab-mcp").hidden'),true);
  assert.equal(await setting('document.querySelectorAll("#actions > .prov").length'),1,'private action not rendered');
  if(mode==='core'){
    assert.deepEqual(before.modules.map(m=>m.id),['mcp']);
    assert.equal(await setting('!!document.getElementById("panel-mcp")'),true,'core includes MCP panel');
    assert.equal(await setting('document.getElementById("tab-bots")'),null,'core excludes Bots tab');
    assert.equal(await setting('document.querySelector("#tab-modules,#panel-modules")'),null,'Core excludes license/module page');
    for(const command of ['import_module_license','set_module_enabled','get_backend_defaults','choose_obsidian_vault','list_bots','start_screenshot']) await assert.rejects(ipc(command,{}),/not found|unknown command/i,'advanced IPC absent: '+command);
  }else{
    assert.ok(before.modules.every(m=>m.available));
    const text=signedLicense(['local-agents','hermes','obsidian']);
    const tampered=JSON.parse(text);tampered.signature='A'.repeat(86);await assert.rejects(ipc('import_module_license',{licenseText:JSON.stringify(tampered)}));
    await assert.rejects(ipc('import_module_license',{licenseText:signedLicense(['hermes'],true)}));
    const licensed=await ipc('import_module_license',{licenseText:text});assert.equal(licensed.license.state,'valid');assert.ok(licensed.modules.filter(m=>m.id!=='mcp').every(m=>m.entitled&&!m.active&&!m.enabled));
    assert.equal(licensed.modules.find(m=>m.id==='ocr').entitled,true,'valid Obsidian license retains OCR entitlement without enabling it');
    for(const id of ['local-agents','hermes','obsidian','ocr'])await ipc('set_module_enabled',{id,enabled:true});
    await until(()=>setting('!document.getElementById("tab-bots").hidden'),'enabled Bots tab');
    assert.ok((await ipc('get_modules')).modules.every(m=>m.active));
    assert.equal(await setting('document.querySelector("#actions > .prov:not([hidden])").dataset.id'),'explain','module enablement retains current entry');
    await setting('setTab("actions");document.querySelector("#actions-list button[data-id=private-action]").click();const args=document.querySelector("#actions [data-id=private-action] [data-field=cli-args]");args.value="{unfinished";args.dispatchEvent(new Event("input"));document.querySelector("#actions-list button[data-id=explain]").click()');
    assert.equal(await setting('document.querySelector("#actions [data-id=private-action] [data-field=cli-args]").value'),'{unfinished','switching entries retains invalid JSON draft');
    await setting('save()');
    assert.equal(await setting('document.querySelector("#actions > .prov:not([hidden])").dataset.id'),'private-action','save locates invalid hidden entry');
    assert.match(await setting('document.getElementById("msg").textContent'),/保存失败[\s\S]*CLI 参数无效/);
    await setting('load().then(()=>setTab("ai"))');
    for(const id of ['local-agents','hermes','obsidian','ocr'])await ipc('set_module_enabled',{id,enabled:false});
    await until(()=>setting('document.getElementById("tab-bots").hidden'),'disabled Bots tab');
    await assert.rejects(ipc('get_backend_defaults'));
    assert.ok(fs.existsSync(path.join(data,'pro-upgrade-backup-v1.json')));
  }
  await setting('cfg.autoCopyChatSelection=true;save()');
  await until(()=>setting('document.getElementById("msg").textContent==="已保存"'),'core settings save');
  const saved=JSON.parse(fs.readFileSync(path.join(data,'config.json'),'utf8'));assert.deepEqual(saved.actionItems[1],hiddenAction);assert.deepEqual(saved.promptProfiles[1],hiddenProfile);assert.deepEqual(saved.obsidian,config.obsidian);assert.deepEqual(saved.future,config.future);
  // Real pointer events exercise background hit testing, iframe routing and drag/selection exclusions.
  async function mouse(selector,button='left',inSettings=false,move=0,modifiers=0){
    const point=await evaluate(`(()=>{const frame=document.getElementById('settings-frame');const doc=${inSettings?'frame.contentDocument':'document'};const el=doc.querySelector(${JSON.stringify(selector)});const r=el.getBoundingClientRect();const f=${inSettings?'frame.getBoundingClientRect()':'{left:0,top:0}'};const x=r.left+el.clientLeft+el.clientWidth-8;const y=el.classList.contains('prov')?r.top+20:Math.min(r.top+el.clientTop+el.clientHeight,doc.documentElement.clientHeight)-8;return {x:f.left+x,y:f.top+y,hit:el.contains(doc.elementFromPoint(x,y))}})()`);
    assert.equal(point.hit,true,'pointer reaches '+selector);
    delete point.hit;
    await page.call('Input.dispatchMouseEvent',{type:'mousePressed',...point,button,buttons:button==='left'?1:2,clickCount:1,modifiers});
    if(move)await page.call('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x-move,y:point.y,button,buttons:1,modifiers});
    await page.call('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x-move,y:point.y,button,buttons:0,clickCount:1,modifiers});
  }
  const capture=async name=>{await sleep(100);const shot=await page.call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(evidence,name+'.png'),Buffer.from(shot.data,'base64'));};
  await evaluate('showChat();setSide(false)');
  assert.equal(await evaluate('!!document.querySelector(".titlebar")'),false);
  assert.equal(await evaluate('window.__TAURI__.window.getCurrentWindow().isDecorated()'),true,'native titlebar enabled');
  await mouse('#msgs');assert.equal(await evaluate('document.querySelector(".side").hidden'),false,'background opens history');
  await mouse('#msgs');assert.equal(await evaluate('document.querySelector(".side").hidden'),true,'background closes history');
  await mouse('#msgs','left',false,12);assert.equal(await evaluate('document.querySelector(".side").hidden'),true,'drag is not a click');
  await mouse('#msgs','left',false,0,2);assert.equal(await evaluate('document.querySelector(".side").hidden'),true,'Ctrl-click excluded');
  await mouse('#inp');assert.equal(await evaluate('document.querySelector(".side").hidden'),true,'empty input excluded');
  await evaluate('addMsg("user","选择原文 / keep source",true)');
  await mouse('#msgs .m');assert.equal(await evaluate('document.querySelector(".side").hidden'),true,'whole message including padding excluded');
  await evaluate('const range=document.createRange();range.selectNodeContents(document.querySelector("#msgs .c"));getSelection().removeAllRanges();getSelection().addRange(range)');
  await mouse('#msgs');assert.equal(await evaluate('document.querySelector(".side").hidden'),true,'clearing selection does not toggle');
  await evaluate('getSelection().removeAllRanges()');
  await mouse('#msgs','right');assert.equal(await evaluate('document.getElementById("settings-view").hidden'),false,'background opens settings');
  await mouse('#provs > .prov','right',true);assert.equal(await evaluate('document.getElementById("settings-view").hidden'),false,'form card background excluded');
  await page.call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await page.call('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await mouse('#content','left',true);assert.equal(await evaluate('document.getElementById("settings-view").hidden'),false,'settings background left click does not navigate');
  await mouse('#content','right',true);assert.equal(await evaluate('document.getElementById("settings-view").hidden'),true,'iframe background returns to chat');
  await evaluate('showSettings()');await setting('document.querySelector("#provs input").focus()');
  await page.call('Input.dispatchKeyEvent',{type:'keyDown',key:',',code:'Comma',modifiers:2,windowsVirtualKeyCode:188});
  await page.call('Input.dispatchKeyEvent',{type:'keyUp',key:',',code:'Comma',modifiers:2,windowsVirtualKeyCode:188});
  assert.equal(await evaluate('document.getElementById("settings-view").hidden'),true,'Ctrl+, works with iframe input focused');
  const oldSession=await evaluate('sid');await mouse('#session-status');assert.equal(await evaluate('sid'),oldSession,'status does not create session');
  await mouse('#session-status','right');assert.equal(await evaluate('document.getElementById("settings-view").hidden'),true,'status does not open settings');
  // Dismiss WebView's ordinary context menu before subsequent keyboard/pointer scenarios.
  await page.call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await page.call('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await evaluate('showSettings()');
  await setting('cfg.aiProviders.push({id:"second",name:"备用端点",baseUrl:"https://example.invalid/v1",apiKey:"",model:"research-model"});render();setTab("ai")');
  assert.equal(await setting('document.querySelectorAll("#provs > details, #actions > details, #profiles > details, #profiles [data-group=actions] > summary").length'),0,'shared forms have no disclosure chain');
  assert.equal(await setting('document.querySelector("#provs > .prov:not([hidden])").dataset.id'),'second','new endpoint is selected');
  await mouse('#provs-list .entry-row:first-child .entry-select','left',true);
  assert.equal(await setting('document.querySelectorAll("#provs > .prov:not([hidden])").length'),1,'one endpoint detail is visible');
  await setting('document.querySelector("#provs input").value="主端点（草稿）";document.querySelector("#provs input").dispatchEvent(new Event("change"));test(0)');
  await until(()=>setting('document.getElementById("models-0").textContent.includes("✓")'),'endpoint connection result');
  await mouse('#provs-list .entry-row:last-child .entry-select','left',true);
  assert.equal(await setting('document.querySelector("#provs > .prov:not([hidden]) input").value'),'备用端点','list click changes detail');
  await mouse('#provs-list .entry-row:first-child .entry-select','left',true);
  assert.equal(await setting('document.querySelector("#provs > .prov:not([hidden]) input").value'),'主端点（草稿）','unsaved endpoint survives switching');
  assert.match(await setting('document.getElementById("models-0").textContent'),/✓.*fixture/,'connection result survives switching');
  assert.equal(await setting('document.querySelector("#provs-list .entry-row:first-child .entry-select").textContent'),'主端点（草稿）','list reflects renamed entry');
  await capture('settings-ai-default');
  await page.call('Emulation.setDeviceMetricsOverride',{width:1100,height:850,deviceScaleFactor:1,mobile:false});
  await sleep(100);
  assert.equal(await setting('(()=>{const list=document.getElementById("provs-list").getBoundingClientRect(),detail=document.querySelector("#provs > .prov:not([hidden])").getBoundingClientRect();return detail.left>list.right&&detail.top===list.top})()'),true,'wide layout puts selected detail right of list');
  await capture('settings-ai-wide');
  await setting('setTab("actions");addAction();document.activeElement.value="术语核对";document.activeElement.dispatchEvent(new Event("input"));document.querySelector("#content").scrollTop=0');
  const actionId=await setting('cfg.actionItems.at(-1).id');
  await setting('const prompt=document.querySelector("#actions > .prov:not([hidden]) textarea");prompt.value="{{text}} · {{context}}";prompt.dispatchEvent(new Event("input"));document.querySelector("#actions-list .entry-row:first-child .entry-select").click();document.querySelector("#actions-list .entry-row:last-child .entry-select").click()');
  assert.equal(await setting('document.querySelector("#actions > .prov:not([hidden]) textarea").value'),'{{text}} · {{context}}','action draft survives switching');
  // The preserved, unavailable Pro action occupies a real position between
  // Explain and the new action even though it is absent from this visible list.
  await setting('for(let i=0;i<2;i++)document.querySelector("#actions > .prov:not([hidden]) button[title=上移]").click()');
  assert.equal(await setting('document.querySelector("#actions > .prov:not([hidden])").dataset.id'),actionId,'reordering retains selection');
  assert.equal(await setting('document.querySelector("#actions-list .entry-row:first-child .entry-select").dataset.id'),actionId,'list order follows action order');
  await setting('for(let i=0;i<2;i++)document.querySelector("#actions > .prov:not([hidden]) button[title=下移]").click()');
  await capture('settings-actions-wide');
  await setting('setTab("profiles");addProfile();document.querySelector("#content").scrollTop=0');
  const profileId=await setting('cfg.promptProfiles.at(-1).id');
  await setting('const system=document.querySelector("#profiles > .prov:not([hidden]) [data-field=systemPrompt]");system.value="Keep source meaning.";system.dispatchEvent(new Event("input"));document.querySelector("#profiles-list .entry-row:first-child .entry-select").click();document.querySelector("#profiles-list .entry-row:last-child .entry-select").click()');
  assert.equal(await setting('document.querySelector("#profiles > .prov:not([hidden]) [data-field=systemPrompt]").value'),'Keep source meaning.','Profile draft survives switching');
  await setting('addProfile();document.querySelector("#profiles > .prov:not([hidden]) .del").click()');
  assert.equal(await setting('document.querySelector("#profiles > .prov:not([hidden])").dataset.id'),profileId,'deletion selects adjacent entry');
  await capture('settings-profiles-wide');
  await setting('setTab("general");selectEntry("general","selection");selectEntry("general","storage")');await capture('settings-general-wide');
  await page.call('Emulation.setDeviceMetricsOverride',{width:480,height:720,deviceScaleFactor:1,mobile:false});
  await setting('setTab("ai")');await sleep(100);
  assert.equal(await setting('document.documentElement.scrollWidth<=innerWidth'),true,'narrow settings has no horizontal overflow');
  assert.equal(await setting('(()=>{const list=document.getElementById("provs-list").getBoundingClientRect(),detail=document.querySelector("#provs > .prov:not([hidden])").getBoundingClientRect();return detail.top>=list.bottom&&document.querySelectorAll("#provs > .prov:not([hidden])").length===1})()'),true,'narrow layout stacks list above only selected detail');
  await capture('settings-ai-narrow');
  await setting('cfg.aiProviders=[];render()');
  assert.equal(await setting('document.querySelector("#provs .entry-empty").textContent'),'暂无条目','empty list is explicit');
  await capture('settings-ai-empty');
  await setting('addProv()');
  assert.equal(await setting('document.activeElement.closest(".prov").hidden'),false,'add from empty focuses visible detail');
  await setting(`cfg.aiProviders=${JSON.stringify([provider,{id:'second',name:'备用端点',baseUrl:'https://example.invalid/v1',apiKey:'',model:'research-model'}])};render()`);
  await page.call('Emulation.clearDeviceMetricsOverride');
  await setting('save()');
  const edited=await ipc('get_config');
  assert.equal(edited.aiProviders[1].name,'备用端点');assert.equal(edited.aiProviders[0].id,provider.id,'endpoint identity unchanged');
  assert.equal(edited.actionItems.at(-1).name,'术语核对');assert.equal(edited.promptProfiles.at(-1).name,'新 Profile');
  await setting('load()');assert.equal(await setting('cfg.actionItems.at(-1).name'),'术语核对','master-detail edits survive reload');
  assert.equal(await setting('cfg.promptProfiles.at(-1).systemPrompt'),'Keep source meaning.','Profile edit survives reload');
  await ipc('save_config',{config:saved});await setting('load()');await evaluate('showChat();setSide(false);newSession()');
  await capture('chat-default');
  execFileSync('powershell.exe',['-NoProfile','-Command',`
    Add-Type -AssemblyName System.Drawing
    Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class Capture{[StructLayout(LayoutKind.Sequential)]public struct Rect{public int L,T,R,B;}[DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out Rect r);[DllImport("user32.dll")]public static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);}'
    $handle=(Get-Process -Id ${app.pid}).MainWindowHandle
    $rect=New-Object Capture+Rect
    if($handle -eq 0 -or ![Capture]::GetWindowRect($handle,[ref]$rect)){throw 'Isolated app window not found'}
    $bitmap=New-Object System.Drawing.Bitmap(($rect.R-$rect.L),($rect.B-$rect.T))
    $graphics=[System.Drawing.Graphics]::FromImage($bitmap);$dc=$graphics.GetHdc()
    try{if(![Capture]::PrintWindow($handle,$dc,2)){throw 'Window capture failed'}}finally{$graphics.ReleaseHdc($dc)}
    $bitmap.Save('${path.join(evidence,'chat-native.png').replace(/'/g,"''")}');$graphics.Dispose();$bitmap.Dispose()
  `],{stdio:'pipe'});
  await evaluate('window.__TAURI__.window.getCurrentWindow().close()');
  await until(()=>evaluate('window.__TAURI__.window.getCurrentWindow().isVisible().then(v=>!v)'),'native close hides to tray');
  await ipc('show_chat');
  await until(()=>evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'),'chat restores after native close');
  console.log('PASS real WebView2 background gestures, iframe keyboard, exclusions and responsive master-detail settings');
  assert.equal((await ipc('get_session',{id:'private-history'})).messages.length,2);
  const count=requestCount;await assert.rejects(ipc('chat_send',{sessionId:'private-history',message:'must not run',requestId:'blocked-history'}));assert.equal(requestCount,count);assert.equal((await ipc('get_session',{id:'private-history'})).messages.length,2,'blocked history stays unchanged');
  await evaluate('showChat();newSession()');
  await evaluate('document.getElementById("inp").value="hello core";send()');
  await until(()=>evaluate('!busy && document.querySelector("#msgs .assistant")?.textContent.includes("fixture answer")'),'real API chat answer');
  const sessions=await ipc('list_sessions');assert.ok(sessions.length>=2);assert.equal(requestCount,count+1);
  await ipc('run_action',{actionId:'explain',selectedText:'selected fixture text'});
  await until(()=>evaluate('window.__TAURI__.core.invoke("list_sessions").then(rows=>rows.length>=3)'),'selection action persisted');
  const actionPage=await connect(port,'action.html');
  await until(()=>actionPage.evaluate('!busy && document.querySelector(".assistant")?.textContent.includes("fixture answer")'),'action answer rendered');
  const actionShot=await actionPage.call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(evidence,'action-default.png'),Buffer.from(actionShot.data,'base64'));
  assert.equal(await actionPage.evaluate('document.getElementById("execution-note")'),null,'execution help moved to README');
  assert.deepEqual(actionPage.exceptions,[],'no action-window exceptions');
  const actionHits=await ipc('search_sessions',{query:'SELECTED fixture',source:'action'});
  assert.equal(actionHits.rows.length,1,'decoded literal search reaches the saved selection action');
  assert.equal(actionHits.rows[0].messageIndex,0);
  assert.equal((await ipc('search_sessions',{query:'SELECTED fixture',source:'chat'})).rows.length,0,'source tabs do not mix results');
  await evaluate('showChat();setSide(true);setHistorySource("action");document.getElementById("history-search").value="SELECTED fixture";loadList()');
  assert.equal(await evaluate('document.querySelectorAll("#slist .sitem").length'),1);
  assert.equal(await evaluate('document.querySelector("#slist mark").textContent.toLowerCase()'),'selected fixture');
  await evaluate('document.querySelector("#slist .history-open").click()');
  await until(()=>evaluate(`!busy && sid===${JSON.stringify(actionHits.rows[0].id)}`),'open matched action history');
  assert.ok((await evaluate('document.querySelector("#msgs .user .c").textContent')).includes('selected fixture text'));
  await capture('history-action-search');
  const historyBeforeLocale=await ipc('get_session',{id:actionHits.rows[0].id});
  const requestsBeforeLocale=requestCount;
  await evaluate('showSettings()');
  await setting('setTab("profiles");const draft=document.querySelector("#profiles [data-field=systemPrompt]");draft.value="Keep {{text}} unchanged.";draft.dispatchEvent(new Event("input"));document.getElementById("ui-locale").value="en";document.getElementById("ui-locale").dispatchEvent(new Event("change"))');
  await until(()=>evaluate('I18n.locale==="en" && document.getElementById("settings-frame").contentWindow.I18n.locale==="en"'),'native-backed language synchronization');
  await until(()=>actionPage.evaluate('I18n.locale==="en"'),'action window language synchronization');
  assert.equal(await setting('document.querySelector("#profiles [data-field=systemPrompt]").value'),'Keep {{text}} unchanged.','locale change preserves the editable draft');
  assert.equal((await ipc('get_config')).uiLocale,'en','language selection persisted through the UI');
  assert.equal(await evaluate('window.__TAURI__.window.getCurrentWindow().title()'),(mode==='core'?'s2ai':'Hupomnema')+' · Chat');
  assert.deepEqual(await ipc('get_session',{id:actionHits.rows[0].id}),historyBeforeLocale,'language changes never rewrite saved messages or action snapshots');
  assert.equal(requestCount,requestsBeforeLocale,'language changes do not send another model request');
  await capture('settings-profiles-english');
  await setting('document.getElementById("ui-locale").value="zh-CN";document.getElementById("ui-locale").dispatchEvent(new Event("change"))');
  await until(()=>evaluate('I18n.locale==="zh-CN"'),'return to Chinese');
  await evaluate('showChat()');
  const context=await ipc('get_context_status');assert.equal(await(await fetch(`http://${context}/ping`)).text(),'ok');
  await assert.rejects(ipc('run_action',{actionId:'private-action',selectedText:'must not run'}));
  if(mode==='pro'){
    await ipc('import_module_license',{licenseText:signedLicense(['hermes'],false,3)});
    await ipc('set_module_enabled',{id:'hermes',enabled:true});
    await until(async()=> (await ipc('get_modules')).license.state==='expired','live license expiry');
    const expired=await ipc('get_modules');assert.equal(expired.modules.find(m=>m.id==='hermes').enabled,true);assert.equal(expired.modules.find(m=>m.id==='hermes').active,false);
    await until(()=>setting('document.getElementById("tab-bots").hidden'),'expiry hides module tab without erasing preference');
  }
  const screenshot=await page.call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(evidence,'chat.png'),Buffer.from(screenshot.data,'base64'));
  assert.deepEqual(page.exceptions,[],'no unhandled JavaScript exceptions');
  fs.writeFileSync(path.join(evidence,'result.json'),JSON.stringify({mode,requestCount,temp,modules:await ipc('get_modules'),passed:true},null,2));
  console.log(`PASS ${mode}: actual IPC gating, license state, settings preservation, API chat, selection action, history and context`);
})().catch(error=>{fs.writeFileSync(path.join(evidence,'result.json'),JSON.stringify({mode,requestCount,temp,passed:false,error:{message:error.message,stack:error.stack}},null,2));console.error(error);process.exitCode=1}).finally(async()=>{for(const socket of sockets)socket.close();if(app){app.kill();await sleep(300)}if(server)await new Promise(r=>server.close(r));});
