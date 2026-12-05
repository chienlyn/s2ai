'use strict';
// Real installed WebView2 DOM -> Tauri IPC -> Rust -> local SSE -> SQLite.
// No invoke replacement or manufactured backend snapshot is used here.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {spawn,execFileSync} = require('node:child_process');
const {DatabaseSync} = require('node:sqlite');
const root=path.resolve(__dirname,'..');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
async function until(fn,label,timeout=45000) {const end=Date.now()+timeout;while(Date.now()<end){const value=await fn();if(value)return value;await sleep(100);}throw Error('Timed out: '+label);}
function normalize(value, ids=new Map()) {
  if(Array.isArray(value)) return value.map(item=>normalize(item,ids));
  if(value && typeof value==='object') return Object.fromEntries(Object.entries(value).filter(([key])=>!['createdAt','updatedAt','requestId','nonce'].includes(key)).map(([key,item])=>[key,key==='parentSessionId'&&ids.has(item)?ids.get(item):normalize(item,ids)]));
  return value;
}
function semanticSession(value,ids) {const {id,createdAt,updatedAt,...rest}=value;return normalize(rest,ids);}
async function connect(port,kind,sockets,exceptions) {
  const target=await until(async()=>{try{return(await(await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(item=>item.url.includes(kind+'.html'));}catch{return null;}},kind+' CDP target');
  const socket=new WebSocket(target.webSocketDebuggerUrl);sockets.push(socket);
  await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
  let serial=0;const waiting=new Map();
  socket.onmessage=event=>{const msg=JSON.parse(event.data);if(msg.method==='Runtime.exceptionThrown')exceptions.push({kind,details:msg.params});const item=waiting.get(msg.id);if(!item)return;waiting.delete(msg.id);clearTimeout(item.timer);msg.error?item.reject(Error(JSON.stringify(msg.error))):item.resolve(msg.result);};
  const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++serial;const timer=setTimeout(()=>{waiting.delete(id);reject(Error('CDP timeout '+method));},25000);waiting.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));});
  const evaluate=async expression=>{const response=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(response.exceptionDetails)throw Error(JSON.stringify(response.exceptionDetails));return response.result.value;};
  await call('Runtime.enable');
  return {call,evaluate,ipc:(command,args={})=>evaluate(`window.__TAURI__.core.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`)};
}
async function reservePort(){const reservation=http.createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));return port;}
function fixture(baseUrl) {
  return {aiProviders:[{id:'fixture',name:'Local fixture',baseUrl,model:'fixture-model',apiKey:''}],defaultProviderId:'fixture',chatHotkey:'',actionHotkey:'',autoCopyChatSelection:false,autoCopyActionSelection:false,
    actionItems:[{id:'explain',name:'Explain fixture',enabled:true,prompt:'Explain {{text}}'},{id:'private-action',name:'Unavailable private',enabled:true,cli:{launcher:'never-run.exe'}},{id:'search',name:'Search fixture',enabled:true,searchEngine:'Fixture|https://example.invalid/?q={{queryString}}&again={{queryString}}'}],
    promptProfiles:[{id:'plain',name:'Plain',systemPrompt:'plain system',actionIds:['explain']},{id:'alternate',name:'Alternate',systemPrompt:'alternate system',modelOverride:'alternate-model',actionIds:['explain']},{id:'private',name:'Unavailable private',pi:{launcher:'never-run.js'}}],defaultProfileId:'plain',mcpServers:[],obsidian:{enabled:false}};
}
function seed(data,config){
  fs.mkdirSync(data,{recursive:true});fs.writeFileSync(path.join(data,'config.json'),JSON.stringify(config));
  const db=new DatabaseSync(path.join(data,'sessions.db'));
  try{db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,title TEXT NOT NULL DEFAULT '',profile_id TEXT,model TEXT,source TEXT NOT NULL DEFAULT 'chat',messages TEXT NOT NULL DEFAULT '[]',profile_snapshot TEXT)");db.prepare('INSERT INTO sessions(id,created_at,updated_at,title,messages,profile_snapshot) VALUES(?,1,1,?,?,?)').run('blocked-history','Blocked history',JSON.stringify([{role:'user',content:'old question'},{role:'assistant',content:'old answer'}]),JSON.stringify(config.promptProfiles[2]));}finally{db.close();}
}
async function runPair({coreExe,proExe,scratch,artifacts}) {
  fs.mkdirSync(scratch,{recursive:true});fs.mkdirSync(artifacts,{recursive:true});
  const temp=fs.mkdtempSync(path.join(scratch,'edition-equivalence-'));
  const report={passed:false,temp,checks:[],modes:{},limitations:['Edition-only UI and selection-context differences are intentionally excluded.','Private-feature rejection reason wording differs by edition (not compiled versus disabled); both rejection strings are recorded but only rejection/no mutation/no network are compared. Common HTTP failure code/display is compared exactly.','Dynamic request IDs/session IDs/nonces/timestamps are normalized, never compared literally.','Toolbar URL is evaluated in the actual built toolbar; native browser launch and native selection injection are covered only to the extent declared by toolbar-alignment.','Only loopback SSE fixture models; no external provider or physical hotkey/drag.']};
  let server,active=null;const held=new Set(),serverErrors=[];
  try {
    const inputs={core:coreExe,pro:proExe};
    for(const [edition,file] of Object.entries(inputs)){assert.ok(file&&path.isAbsolute(file)&&fs.statSync(file).isFile(),edition+' executable must be explicit and absolute');report.modes[edition]={executable:file,sha256:sha(file)};}
    server=http.createServer((req,res)=>{
      if(req.url.endsWith('/models')){res.writeHead(200,{'Content-Type':'application/json'});res.end('{"data":[{"id":"fixture-model"}]}');return;}
      const owner=active;let body='';req.on('data',chunk=>{body+=chunk;if(body.length>1024*1024)req.destroy();});
      req.on('end',()=>{try{
        assert.ok(owner,'Request outside an edition run');assert.equal(req.method,'POST');assert.equal(req.url,'/v1/chat/completions');
        const input=JSON.parse(body);owner.requests.push(input);assert.equal(input.stream,true);
        const text=input.messages.at(-1).content;
        if(text==='error fixture'){res.writeHead(503,{'Content-Type':'application/json'});res.end('{"error":{"message":"fixture unavailable"}}');return;}
        if(text==='cancel fixture'){res.writeHead(200,{'Content-Type':'text/event-stream'});res.flushHeaders();held.add(res);res.once('close',()=>held.delete(res));return;}
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        for(const part of ['# Fixture answer\n\n','**shared** result.'])res.write('data: '+JSON.stringify({choices:[{delta:{content:part}}]})+'\n\n');
        res.end('data: [DONE]\n\n');
      }catch(error){serverErrors.push(error.stack);res.writeHead(400);res.end('fixture rejected');}});
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const config=fixture(`http://127.0.0.1:${server.address().port}/v1`);
    for(const [edition,source] of Object.entries(inputs)) {
      const directory=path.join(temp,edition),roaming=path.join(directory,'roaming'),local=path.join(directory,'local');
      fs.mkdirSync(directory);fs.mkdirSync(local);seed(path.join(roaming,'Select2AI'),config);
      const exe=path.join(directory,'Select2AI.exe');fs.copyFileSync(source,exe);assert.equal(sha(exe),report.modes[edition].sha256);
      const port=await reservePort(),sockets=[],exceptions=[];
      const mode={requests:[],snapshots:{},rendered:{},checks:[]};active=mode;
      report.modes[edition]={...report.modes[edition],...mode,exceptions};
      const logs={stdout:fs.openSync(path.join(artifacts,edition+'-stdout.log'),'wx'),stderr:fs.openSync(path.join(artifacts,edition+'-stderr.log'),'wx')};
      const childEnv={...process.env,APPDATA:roaming,LOCALAPPDATA:local,SELECT2AI_CONTEXT_PORT:'0',TAURI_TEST_HOTKEY:'Control+Shift+F11',WEBVIEW2_USER_DATA_FOLDER:path.join(directory,'webview'),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`};delete childEnv.TAURI_TEST_SIGNING_KEY;
      const child=spawn(exe,[],{cwd:directory,env:childEnv,stdio:['ignore',logs.stdout,logs.stderr]});let launchError;child.once('error',error=>{launchError=error;});
      try {
        const chat=await connect(port,'chat',sockets,exceptions),action=await connect(port,'action',sockets,exceptions),toolbar=await connect(port,'toolbar',sockets,exceptions);
        await until(()=>chat.evaluate('window.Modules?.snapshot && typeof newSession === "function" && !!chatConfig'),'real chat initialization');
        await until(()=>action.evaluate('!!appConfig && typeof activateAction === "function"'),'real action initialization/listeners');
        await chat.ipc('show_chat');
        if(launchError)throw launchError;
        const modules=await chat.ipc('get_modules');assert.equal(modules.edition,edition);assert.equal(modules.development,false);assert.equal(modules.modules.find(item=>item.id==='mcp').active,true);assert.ok(modules.modules.filter(item=>item.id!=='mcp').every(item=>!item.active),'paired base scenario must have all Pro modules off');
        await until(()=>toolbar.evaluate('!!window.ToolbarController?.searchUrl'),'production toolbar controller');
        mode.toolbarUrl=await toolbar.evaluate(`ToolbarController.searchUrl('Fixture|https://example.invalid/?q={{queryString}}&again={{queryString}}','  中文 / a?&  ')`);
        assert.equal(mode.toolbarUrl,'https://example.invalid/?q=%E4%B8%AD%E6%96%87%20%2F%20a%3F%26&again=%E4%B8%AD%E6%96%87%20%2F%20a%3F%26');
        await chat.ipc('show_settings');
        const settings=expression=>chat.evaluate(`document.querySelector('#settings-frame').contentWindow.eval(${JSON.stringify(expression)})`);
        await until(()=>settings('typeof cfg !== "undefined" && cfg.actionItems?.length===3'),'real settings iframe');
        mode.defaultAction=await settings('addAction();cfg.actionItems.at(-1)');
        assert.equal(typeof mode.defaultAction.id,'string');delete mode.defaultAction.id;
        assert.equal(mode.defaultAction.name,'新动作');assert.equal(mode.defaultAction.prompt,'');assert.equal(mode.defaultAction.enabled,true);assert.ok(!mode.defaultAction.cli);
        await chat.evaluate('showChat();newSession()');
        async function send(text) {await chat.evaluate(`document.querySelector('#inp').value=${JSON.stringify(text)};document.querySelector('#inp').dispatchEvent(new Event('input'));document.querySelector('#send').click()`);}
        await send('ordinary fixture');
        await until(()=>chat.evaluate('!busy && !!sid && document.querySelector("#msgs .assistant .c strong")?.textContent==="shared"'),'plain SSE chat rendered');
        const plainId=await chat.evaluate('sid'),ids=new Map([[plainId,'$plain']]);
        const plain=await chat.ipc('get_session',{id:plainId});assert.equal(plain.messages.length,2);assert.equal(plain.profileId,'plain');assert.equal(plain.profileSnapshot.id,'plain');
        mode.snapshots.plain=semanticSession(plain,ids);
        const rendered=page=>page.evaluate(`({messages:[...document.querySelectorAll('#msgs .m')].map(el=>({role:el.classList.contains('assistant')?'assistant':'user',text:el.querySelector('.c').textContent,headings:[...el.querySelectorAll('h1,h2,h3')].map(n=>n.textContent),strong:[...el.querySelectorAll('strong')].map(n=>n.textContent)})),backend:document.querySelector('#backend-model').textContent})`);
        mode.rendered.plain=await rendered(chat);
        await chat.evaluate(`(()=>{const el=document.querySelector('.assistant > .c');el.scrollIntoView();const range=document.createRange();range.selectNodeContents(el);window.getSelection().removeAllRanges();window.getSelection().addRange(range);el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}));})()`);
        assert.deepEqual(await chat.evaluate(`[...document.querySelectorAll('.ma-menu button')].map(n=>n.textContent)`),['Explain fixture']);
        const selected=await chat.evaluate('window.getSelection().toString()');
        await chat.evaluate(`document.querySelector('.ma-menu button').click()`);
        await until(()=>action.evaluate('!!sid && !busy && document.querySelector("#out .assistant")?.answerText?.includes("shared")'),'message action completed in actual action window');
        const childId=await action.evaluate('sid');ids.set(childId,'$message-action');
        const messageAction=await chat.ipc('get_session',{id:childId});assert.equal(messageAction.actionContext.parentSessionId,plainId);assert.equal(messageAction.actionContext.selectedText,selected);assert.equal(messageAction.messages.length,2);
        mode.snapshots.messageAction=semanticSession(messageAction,ids);assert.deepEqual((await chat.ipc('get_session',{id:plainId})).messages,plain.messages,'message action does not mutate parent');
        mode.rendered.messageAction=await action.evaluate(`({title:document.querySelector('#aid').textContent,content:document.querySelector('#out .assistant').textContent})`);
        await chat.ipc('run_action',{actionId:'explain',selectedText:'selected fixture'});
        await until(()=>action.evaluate(`!!sid && sid!==${JSON.stringify(childId)} && !busy && document.querySelector('#out .assistant')?.answerText?.includes('shared')`),'ordinary action completed');
        const actionId=await action.evaluate('sid');ids.set(actionId,'$action');const actionHistory=await chat.ipc('get_session',{id:actionId});assert.equal(actionHistory.actionContext.actionId,'explain');assert.equal(actionHistory.actionContext.selectedText,'selected fixture');assert.equal(actionHistory.messages.length,2);mode.snapshots.action=semanticSession(actionHistory,ids);
        await chat.evaluate(`showChat();document.querySelector('[data-profile-id="alternate"]').click()`);
        await until(()=>chat.evaluate('!profileSwitching && document.querySelector("#profile").value==="alternate" && sid===null'),'profile switch creates clean chat');
        await send('alternate fixture');await until(()=>chat.evaluate('!busy && !!sid && document.querySelector(".assistant")?.textContent.includes("shared")'),'alternate profile reply');
        const alternateId=await chat.evaluate('sid');ids.set(alternateId,'$alternate');const alternate=await chat.ipc('get_session',{id:alternateId});assert.equal(alternate.profileId,'alternate');assert.equal(alternate.profileSnapshot.systemPrompt,'alternate system');assert.equal(mode.requests.at(-1).model,'alternate-model');mode.snapshots.alternate=semanticSession(alternate,ids);mode.rendered.alternate=await rendered(chat);
        const count=mode.requests.length,blockedBefore=await chat.ipc('get_session',{id:'blocked-history'});
        mode.rejectionErrors={};
        await assert.rejects(chat.ipc('chat_send',{sessionId:'blocked-history',message:'must not send',requestId:crypto.randomUUID()}),error=>{mode.rejectionErrors.history=String(error.message);return true;});
        assert.equal(mode.requests.length,count);assert.deepEqual(await chat.ipc('get_session',{id:'blocked-history'}),blockedBefore,'rejected history is byte-semantically unchanged');
        await assert.rejects(chat.ipc('run_action',{actionId:'private-action',selectedText:'must not send'}),error=>{mode.rejectionErrors.action=String(error.message);return true;});assert.equal(mode.requests.length,count);
        mode.snapshots.rejected=semanticSession(await chat.ipc('get_session',{id:'blocked-history'}),ids);
        await chat.evaluate('newSession()');await send('error fixture');
        await until(()=>chat.evaluate('!busy && !!sid && !document.querySelector("#err").hidden && document.querySelector("#err").textContent.includes("503")'),'common HTTP error UI');
        const errorId=await chat.evaluate('sid');ids.set(errorId,'$error');
        const errorHistory=await chat.ipc('get_session',{id:errorId});assert.deepEqual(errorHistory.messages,[{role:'user',content:'error fixture'}],'failed API never persists an assistant');mode.snapshots.error=semanticSession(errorHistory,ids);
        mode.errors={http:{code:503,display:await chat.evaluate('document.querySelector("#err").textContent')}};assert.match(mode.errors.http.display,/HTTP 503/);
        mode.rendered.error=await rendered(chat);assert.equal(mode.rendered.error.messages.filter(item=>item.role==='assistant').length,0);
        await chat.evaluate('newSession()');await send('cancel fixture');
        await until(()=>chat.evaluate('busy && !!sid && !document.querySelector("#stop").hidden && !document.querySelector("#stop").disabled'),'cancellable active request');
        await until(()=>mode.requests.length===count+2,'cancel fixture reached real SSE');
        const cancelId=await chat.evaluate('sid');ids.set(cancelId,'$cancel');await chat.evaluate('document.querySelector("#stop").click()');await until(()=>chat.evaluate('!busy'),'cancel terminal event');
        const cancelled=await chat.ipc('get_session',{id:cancelId});assert.deepEqual(cancelled.messages,[{role:'user',content:'cancel fixture'}],'cancel saves only user, no assistant');mode.snapshots.cancel=semanticSession(cancelled,ids);
        mode.rendered.cancel=await rendered(chat);assert.equal(mode.rendered.cancel.messages.filter(item=>item.role==='assistant').length,0);
        for(const response of held)response.end();held.clear();
        mode.history=await chat.ipc('list_sessions');assert.equal(mode.history.length,7,'all fixture sessions present, no rejected-action side effects');
        mode.history=mode.history.map(row=>({key:ids.get(row.id)||row.id,...semanticSession(row,ids)})).sort((a,b)=>a.key.localeCompare(b.key));
        assert.deepEqual(exceptions,[],'no unhandled JS exceptions');assert.deepEqual(serverErrors,[],'fixture requests valid');assert.equal(mode.requests.length,6,'plain, message action, ordinary action, alternate, HTTP error, cancel all hit Rust SSE');
        mode.checks=['plain SSE rendering/history/profile snapshot','ordinary settings action factory','production toolbar URL encoding','message DOM action routes to action window and preserves parent','ordinary selection action snapshot','ordinary profile switch','private history/action rejected without mutation/network','common HTTP error code/display and user-only history','cancel persists user only'];
        report.modes[edition]={...report.modes[edition],...mode,exceptions};
        const png=await chat.call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(artifacts,edition+'-chat.png'),Buffer.from(png.data,'base64'));
      } finally {
        report.modes[edition]={...report.modes[edition],...mode,exceptions};
        for(const socket of sockets)socket.close();
        try {
          if(child.exitCode===null && child.signalCode===null) {
            try{execFileSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true,timeout:10000});}
            catch(error){mode.cleanupFallback=error.code||error.message;assert.equal(child.kill(),true,'isolated test child termination accepted');}
            await until(()=>child.exitCode!==null || child.signalCode!==null,'isolated test process exit',15000);
          }
          await until(async()=>{try{await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(500)});return false;}catch{return true;}},'paired WebView CDP endpoint released',15000);
          await until(()=>{try{fs.rmSync(path.join(directory,'webview'),{recursive:true,force:true,maxRetries:0});return true;}catch(error){if(['EBUSY','EPERM','ENOTEMPTY','EACCES'].includes(error.code))return false;throw error;}},'paired isolated WebView handles released',15000);
          report.modes[edition].cleanup={childExited:true,cdpReleased:true,webviewHandlesReleased:true};
        } catch(error){report.modes[edition].cleanup={passed:false,error:error.message};throw error;}
        finally{fs.closeSync(logs.stdout);fs.closeSync(logs.stderr);active=null;}
      }
    }
    for(const field of ['requests','snapshots','rendered','defaultAction','toolbarUrl','history','errors'])assert.deepEqual(normalize(report.modes.core[field]),normalize(report.modes.pro[field]),'core/pro mismatch: '+field);
    for(const [edition,file] of Object.entries(inputs))assert.equal(sha(file),report.modes[edition].sha256,'Source executable changed while testing');
    report.checks=report.modes.core.checks;report.passed=true;
  } catch(error){report.error={message:error.message,stack:error.stack};throw error;}
  finally {
    for(const response of held)response.destroy();
    if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    report.finishedAt=new Date().toISOString();fs.writeFileSync(path.join(artifacts,'result.json'),JSON.stringify(report,null,2)+'\n');
  }
  return report;
}
if(require.main===module){const scratch=path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT||path.join(root,'.amp/in'));const artifacts=path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR||path.join(scratch,'artifacts/edition-equivalence-'+crypto.randomUUID()));runPair({coreExe:process.env.TAURI_TEST_CORE_EXE,proExe:process.env.TAURI_TEST_PRO_EXE,scratch,artifacts}).then(()=>console.log('PASS paired actual IPC/DOM/SSE: '+artifacts)).catch(error=>{console.error(error);process.exitCode=1;});}
module.exports={normalize,semanticSession,fixture,runPair};
