'use strict';
// Real embedded WebView2 -> chat_send -> HostExtension. Only local model-free fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {spawn, execFileSync} = require('node:child_process');
const root = path.resolve(__dirname, '..');
assert.ok(process.env.TAURI_TEST_EXE, 'TAURI_TEST_EXE is required (absolute current Pro executable)');
assert.ok(process.env.TAURI_TEST_SIGNING_KEY, 'TAURI_TEST_SIGNING_KEY is required');
assert.ok(path.isAbsolute(process.env.TAURI_TEST_EXE));
assert.ok(fs.existsSync(process.env.TAURI_TEST_EXE));
const scratch = path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT || path.join(root, '.amp/in'));
fs.mkdirSync(scratch, {recursive:true});
const temp = fs.mkdtempSync(path.join(scratch, 'pro-backends-'));
const evidence = path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR || path.join(temp, 'artifacts'));
const roaming = path.join(temp, 'roaming'), local = path.join(temp, 'local');
const data = path.join(roaming, 'Select2AI');
for (const dir of [evidence, data, local]) fs.mkdirSync(dir, {recursive:true});
// The checked-in public fixture is cli-stdio.js, not custom-cli.js. Its modes
// are markdown and hang <pid-file>; never guess shell/launcher arguments.
const launcher = path.join(root, 'tests/fixtures/cli-stdio.js');
const mcpLauncher = path.join(root, 'tests/fixtures/mcp-stdio.js');
const pidFile = path.join(temp, 'cli-tree.json');
const stdioLog = path.join(evidence, 'mcp-stdio.jsonl');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label) {
  for (let i=0; i<300; i++) { const result=await fn(); if(result)return result; await sleep(100); }
  throw Error('Timed out: '+label);
}
let app, socket, server, page, releaseApi;
let failure;
const requests=[], mcpCalls=[], serverErrors=[], appOutput=[];
const checks=[];
const result={passed:false,temp,exe:process.env.TAURI_TEST_EXE,checks};
async function connect(port) {
  const target=await until(async()=>{try{return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t=>t.url.includes('chat.html'));}catch{return null;}},'chat target');
  socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
  let sequence=0;const waiting=new Map(), exceptions=[], errors=[];
  socket.onmessage=e=>{
    const message=JSON.parse(e.data);
    if(message.method==='Runtime.exceptionThrown')exceptions.push(message.params);
    if(message.method==='Runtime.consoleAPICalled' && message.params.type==='error')errors.push(message.params);
    if(message.method==='Log.entryAdded' && message.params.entry.level==='error')errors.push(message.params);
    const pending=waiting.get(message.id);if(!pending)return;
    waiting.delete(message.id);clearTimeout(pending.timer);
    message.error?pending.reject(Error(JSON.stringify(message.error))):pending.resolve(message.result);
  };
  const call=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++sequence;const timer=setTimeout(()=>{waiting.delete(id);reject(Error('CDP timeout '+method));},20000);
    waiting.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));
  });
  const evaluate=async expression=>{
    const value=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if(value.exceptionDetails)throw Error(JSON.stringify(value.exceptionDetails));
    return value.result.value;
  };
  await call('Runtime.enable');await call('Log.enable');
  return {call,evaluate,exceptions,errors};
}
function signedLicense() {
  const now=Math.floor(Date.now()/1000);
  const bytes=Buffer.from(JSON.stringify({schemaVersion:1,product:'hupomnema-pro',subject:'isolated backend UI fixture',issuedAt:now-30,expiresAt:now+3600,modules:['mcp','local-agents','hermes','obsidian']}));
  return JSON.stringify({payload:bytes.toString('base64url'),signature:crypto.sign(null,bytes,fs.readFileSync(process.env.TAURI_TEST_SIGNING_KEY)).toString('base64url'),keyId:'local-v1'});
}
function alive(pid) {try{process.kill(pid,0);return true;}catch(error){if(error.code==='ESRCH')return false;throw error;}}
(async()=>{
  const apiGate=new Promise(resolve=>{releaseApi=resolve;});
  server=http.createServer(async(req,res)=>{
    try {
      if(req.method==='GET'){res.writeHead(204);res.end();return;}
      let body='';for await(const chunk of req)body+=chunk;
      const value=JSON.parse(body);
      if(req.url.startsWith('/mcp')) {
        mcpCalls.push({path:req.url,...value});
        if(!value.id){res.writeHead(202);res.end();return;}
        res.writeHead(200,{'Content-Type':'application/json','mcp-session-id':'fixture-session'});
        let answer;
        if(value.method==='initialize')answer={protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};
        else if(value.method==='tools/list')answer={tools:[{name:'calculate',description:'Add two numbers',inputSchema:{type:'object',properties:{a:{type:'number'},b:{type:'number'}},required:['a','b']}}]};
        else if(value.method==='tools/call') {
          assert.equal(req.headers['mcp-session-id'],'fixture-session');
          assert.equal(value.params.name,'calculate');
          assert.deepEqual(value.params.arguments,{a:17,b:29});
          answer={content:[{type:'text',text:'46 · local original server'}]};
        } else throw Error('Unexpected MCP method '+value.method);
        res.end(JSON.stringify({jsonrpc:'2.0',id:value.id,result:answer}));return;
      }
      assert.equal(req.url,'/v1/chat/completions');
      requests.push(value);
      assert.deepEqual(value.tools.map(t=>t.function.name),['calculate']);
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      const event=delta=>'data: '+JSON.stringify({choices:[{delta}]})+'\n\n';
      if(value.messages.at(-1).role==='tool') {
        const tool=value.messages.at(-1);
        assert.equal(tool.tool_call_id,'fixture-call');
        assert.equal(JSON.parse(tool.content).content[0].text,'46 · local original server');
        res.end(event({content:'API+MCP final: 46 · local original server'})+'data: [DONE]\n\n');
      } else {
        await apiGate;
        res.end(event({tool_calls:[{index:0,id:'fixture-call',type:'function',function:{name:'calculate',arguments:'{"a":17,'}}]})+event({tool_calls:[{index:0,function:{arguments:'"b":29}'}}]})+'data: [DONE]\n\n');
      }
    } catch(error) {serverErrors.push(error.stack);res.writeHead(500);res.end('fixture assertion failed');}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  const cli={launcher,nodePath:process.execPath,args:['markdown'],workingDirectory:'',model:'fixture-model',timeoutSeconds:30};
  const hang={...cli,args:['hang',pidFile],timeoutSeconds:60};
  const direct={serverId:'direct',toolName:'search',arguments:{query:'{{prompt}}',mode:'auto',answer_only:false,language:'zh-CN'}};
  const actions=[{id:'cli-action',name:'CLI fixture',enabled:true,prompt:'{{text}}',cli},{id:'direct-action',name:'Direct fixture',enabled:true,prompt:'{{text}}',mcpAnswer:direct}];
  const profiles=[{id:'cli',name:'CLI',systemPrompt:'',cli},{id:'hang',name:'Hang',systemPrompt:'',cli:hang},{id:'tools',name:'Tools',systemPrompt:'',mcpServerIds:['http-tools']}];
  const config={chatHotkey:'',actionHotkey:'',aiProviders:[{id:'fixture',name:'Local fixture',baseUrl:base+'/v1',model:'fixture',apiKey:''}],defaultProviderId:'fixture',promptProfiles:profiles,defaultProfileId:'cli',actionItems:actions,mcpServers:[{id:'direct',name:'Stdio',enabled:true,transport:'stdio',command:process.execPath,args:[mcpLauncher],env:{FIXTURE_LOG:stdioLog}},{id:'http-tools',name:'HTTP tools',enabled:true,transport:'http',url:base+'/mcp-original'}]};
  fs.writeFileSync(path.join(data,'config.json'),JSON.stringify(config));
  const executable=path.join(temp,'Select2AI.exe');fs.copyFileSync(process.env.TAURI_TEST_EXE,executable);
  const reservation=http.createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
  const env={...process.env,APPDATA:roaming,LOCALAPPDATA:local,SELECT2AI_CONTEXT_PORT:'0',WEBVIEW2_USER_DATA_FOLDER:path.join(temp,'webview'),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`};
  for(const key of ['OPENAI_API_KEY','CLIPROXY_API_KEY','ANTHROPIC_API_KEY','TAURI_TEST_SIGNING_KEY'])delete env[key];
  app=spawn(executable,[],{env,stdio:['ignore','pipe','pipe']});
  app.stdout.on('data',chunk=>appOutput.push(chunk.toString()));app.stderr.on('data',chunk=>appOutput.push(chunk.toString()));
  page=await connect(port);const evaluate=page.evaluate;
  await until(()=>evaluate('window.Modules?.snapshot && typeof newSession === "function"'),'module initialization');
  const ipc=(command,args={})=>evaluate(`window.__TAURI__.core.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`);
  assert.equal((await ipc('get_modules')).edition,'pro');
  const licensed=await ipc('import_module_license',{licenseText:signedLicense()});assert.equal(licensed.license.state,'valid');
  for(const id of ['mcp','local-agents'])await ipc('set_module_enabled',{id,enabled:true});
  await evaluate('window.backendEvents=[];window.artifactEvents=[];Promise.all([window.__TAURI__.event.listen("ai-event",e=>window.backendEvents.push(e.payload)),window.__TAURI__.event.listen("artifacts-changed",e=>window.artifactEvents.push(e.payload))])');
  const events=id=>evaluate(`window.backendEvents.filter(e=>e.requestId===${JSON.stringify(id)}).map(e=>e.event)`);
  const settled=async id=>until(async()=>{const all=await events(id);return all.some(e=>e.type==='done'||e.type==='error')&&all;},id+' settled');
  const success=async id=>{const all=await settled(id);assert.equal(all.filter(e=>e.type==='done').length,1);assert.equal(all.some(e=>e.type==='error'),false,JSON.stringify(all));return all;};
  const send=(sessionId,requestId,message,extra={})=>ipc('chat_send',{sessionId,requestId,message,...extra});
  const session=id=>ipc('get_session',{id});
  const actionContext=action=>({actionId:action.id,actionName:action.name,actionSnapshot:action,selectedText:'fixture',mcpServerIds:[],cli:action.cli||null,mcpAnswer:action.mcpAnswer||null});
  // Render one actual chat send as well as observing its authoritative events/store.
  await evaluate('showChat();newSession("cli");document.querySelector("#inp").value="artifact-fixture";send()');
  const uiRequest=await evaluate('requestId'), uiSession=await evaluate('sid');
  await success(uiRequest);
  await until(()=>evaluate('!busy && document.querySelector(".assistant")?.textContent.includes("最终回答")'),'rendered CLI final');
  assert.match((await session(uiSession)).messages.at(-1).content,/用户轮数：1/);
  const artifacts=await ipc('list_artifacts',{sessionId:uiSession});assert.equal(artifacts.length,2);
  const markdown=artifacts.find(a=>a.path.endsWith('.md'));assert.ok(markdown);
  assert.match((await ipc('read_artifact',{sessionId:uiSession,id:markdown.id})).text,/# 研究产物/);
  await until(()=>evaluate(`window.artifactEvents.some(e=>e.sessionId===${JSON.stringify(uiSession)} && !e.error)`),'artifact notification');
  // CLI fixture has no native session protocol; do not fabricate native metadata.
  assert.equal((await session(uiSession)).opencodeSession==null,true);
  checks.push('CLI profile: rendered final, events, persisted answer and two actual artifacts');
  await send('cli-action-session','cli-action-request','action fixture',{source:'action',actionContext:actionContext(actions[0])});
  await success('cli-action-request');
  assert.deepEqual((await session('cli-action-session')).actionContext.cli,cli);
  const mutate=expression=>evaluate(`window.__TAURI__.core.invoke('get_config').then(c=>{${expression};return window.__TAURI__.core.invoke('save_config',{config:c})})`);
  await mutate('c.actionItems.find(a=>a.id==="cli-action").cli=null;c.promptProfiles.find(p=>p.id==="cli").cli=null');
  await send('cli-action-session','cli-action-follow','still CLI snapshot');await success('cli-action-follow');
  assert.match((await session('cli-action-session')).messages.at(-1).content,/用户轮数：2/);
  await send(uiSession,'cli-profile-follow','profile snapshot');await success('cli-profile-follow');
  assert.match((await session(uiSession)).messages.at(-1).content,/用户轮数：2/);
  assert.equal(requests.length,0,'CLI never falls back to API');assert.equal(mcpCalls.length,0);
  checks.push('CLI action/profile history snapshots survive configured backend removal');
  await send('direct-session','direct-request','中文 "quoted" & | $',{source:'action',actionContext:actionContext(actions[1])});
  const directEvents=await success('direct-request');assert.ok(directEvents.some(e=>e.type==='replace'&&e.text.includes('夹具回答')));
  assert.match((await session('direct-session')).messages.at(-1).content,/https:\/\/example.org\/evidence/);
  // Explicit action backend overrides every inherited profile backend. Exercise
  // the actual resolver, not a hand-crafted ActionContext: the profile retains
  // its local backend while resolved action fields must remain empty.
  await ipc('set_module_enabled',{id:'local-agents',enabled:true});
  const missingLauncher=path.join(temp,'must-not-launch.js');
  assert.equal(fs.existsSync(missingLauncher),false);
  const inheritedProfiles=[
    {id:'direct-over-cli',cli:{...cli,launcher:missingLauncher}},
    {id:'direct-over-pi',pi:{launcher:missingLauncher,nodePath:process.execPath}},
    {id:'direct-over-opencode',opencode:{launcher:missingLauncher,nodePath:process.execPath,profileDirectory:temp,model:'fixture-model'}}
  ].map(p=>({name:p.id,systemPrompt:'',mcpServerIds:[],actionIds:['direct-action'],...p}));
  await mutate(`c.promptProfiles.push(...${JSON.stringify(inheritedProfiles)})`);
  await ipc('set_module_enabled',{id:'local-agents',enabled:false});
  const moduleState=await ipc('get_modules');
  assert.equal(moduleState.modules.find(m=>m.id==='mcp').active,true);
  assert.equal(moduleState.modules.find(m=>m.id==='local-agents').active,false);
  for(const inherited of inheritedProfiles) {
    const backend=['cli','pi','opencode'].find(key=>inherited[key]);
    const prepared=await ipc('prepare_message_action',{profileId:inherited.id,actionId:'direct-action',selectedText:'explicit MCP over '+backend});
    assert.equal(prepared.actionContext.profile[backend].launcher,missingLauncher,'resolver retains inherited profile metadata');
    assert.deepEqual(prepared.actionContext.mcpAnswer,direct);
    for(const key of ['cli','pi','opencode'])assert.equal(prepared.actionContext[key]==null,true,'explicit MCP does not inherit resolved '+key);
    const id=inherited.id+'-session', request=inherited.id+'-request';
    await send(id,request,prepared.message,{source:'action',actionContext:prepared.actionContext});
    const resolvedEvents=await success(request);
    assert.ok(resolvedEvents.some(e=>e.type==='replace'&&e.text.includes('explicit MCP over '+backend)));
    assert.equal(resolvedEvents.some(e=>e.type==='progress'),false,'no local process lifecycle');
    const stored=await session(id);
    assert.equal(stored.messages.length,2);
    assert.match(stored.messages.at(-1).content,/夹具回答/);
    assert.equal(stored.actionContext.profile[backend].launcher,missingLauncher);
    assert.equal(requests.length,0,'explicit MCP never falls back to API');
    assert.equal(mcpCalls.length,0,'explicit stdio answer never uses unrelated HTTP tools');
  }
  assert.equal((await ipc('get_modules')).modules.find(m=>m.id==='local-agents').active,false);
  checks.push('prepare_message_action: explicit direct MCP overrides CLI/Pi/OpenCode profile backends with local-agents disabled');
  await ipc('set_module_enabled',{id:'local-agents',enabled:true});
  await mutate('c.actionItems.find(a=>a.id==="direct-action").mcpAnswer=null');
  await send('direct-session','direct-follow','history direct snapshot');await success('direct-follow');
  assert.match((await session('direct-session')).messages.at(-1).content,/history direct snapshot/);
  const stdioRecords=fs.readFileSync(stdioLog,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(stdioRecords.filter(r=>r.method==='tools/call').length,5);
  assert.equal(requests.length,0,'direct MCP never falls back to AI');
  checks.push('Direct stdio MCP: fixture arguments, replace/final, sources and history snapshot');
  await send('tool-session','tool-request','mcp local loop',{profileId:'tools'});
  await until(()=>requests.length===1,'API first round held before tool call');
  await mutate(`c.mcpServers.find(s=>s.id==='http-tools').url=${JSON.stringify(base+'/mcp-replacement')};c.promptProfiles.find(p=>p.id==='tools').mcpServerIds=[]`);
  releaseApi();
  const toolEvents=await success('tool-request');assert.ok(toolEvents.some(e=>e.type==='tool'&&e.status==='完成'));
  assert.match((await session('tool-session')).messages.at(-1).content,/API\+MCP final: 46/);
  assert.equal(requests.length,2);assert.equal(mcpCalls.filter(r=>r.method==='tools/call').length,1);
  assert.ok(mcpCalls.every(r=>r.path==='/mcp-original'),'in-flight request owns frozen server URL');
  checks.push('API+HTTP MCP two-round tool loop uses frozen request server snapshot');
  // Gates run before reserve/append, including stored snapshots, with no fallback.
  const counts={api:requests.length,mcp:mcpCalls.length,stdio:fs.readFileSync(stdioLog,'utf8')};
  await ipc('set_module_enabled',{id:'mcp',enabled:false});
  for(const id of ['direct-session','tool-session']) {
    const before=await session(id);
    await assert.rejects(send(id,'blocked-'+id,'must not append'));
    assert.deepEqual((await session(id)).messages,before.messages);
    assert.deepEqual(await events('blocked-'+id),[]);
  }
  await ipc('set_module_enabled',{id:'local-agents',enabled:false});
  for(const id of [uiSession,'cli-action-session']) {
    const before=await session(id);
    await assert.rejects(send(id,'blocked-'+id,'must not append'));
    assert.deepEqual((await session(id)).messages,before.messages);
    assert.deepEqual(await events('blocked-'+id),[]);
  }
  assert.equal(requests.length,counts.api);assert.equal(mcpCalls.length,counts.mcp);assert.equal(fs.readFileSync(stdioLog,'utf8'),counts.stdio);
  checks.push('Disabled MCP/CLI reject stored backends before history append; no events/fallback');
  await ipc('set_module_enabled',{id:'local-agents',enabled:true});
  await send('hang-session','hang-request','hang fixture',{profileId:'hang'});
  await until(()=>fs.existsSync(pidFile),'CLI descendant PID evidence');
  const tree=JSON.parse(fs.readFileSync(pidFile,'utf8'));assert.ok(alive(tree.pid));assert.ok(alive(tree.descendant));
  await until(async()=>(await events('hang-request')).some(e=>e.type==='text'&&e.text.includes('ready')),'hanging CLI output observed');
  await ipc('set_module_enabled',{id:'local-agents',enabled:false});
  const observed=await events('hang-request');
  assert.ok(!observed.some(e=>e.type==='done'||e.type==='error'),'disable does not silently settle existing request');
  assert.ok(alive(tree.pid));assert.ok(alive(tree.descendant));
  const beforeBlocked=await session('hang-session');
  await assert.rejects(send('hang-session','hang-blocked','no concurrent append'));
  assert.deepEqual((await session('hang-session')).messages,beforeBlocked.messages);
  // Stop is still available after module disable. Do not clear events/request state.
  await ipc('stop_pi',{requestId:'hang-request'});
  const stopped=await settled('hang-request');
  assert.deepEqual(stopped.slice(0,observed.length),observed,'existing observation remains retained');
  assert.equal(stopped.some(e=>e.type==='done'),false);
  assert.match(stopped.find(e=>e.type==='error').error,/已停止/);
  await until(()=>!alive(tree.pid)&&!alive(tree.descendant),'owned CLI process tree released');
  await sleep(500);
  assert.equal((await session('hang-session')).messages.filter(m=>m.role==='assistant').length,0);
  assert.equal((await session('hang-session')).messages.length,1);
  assert.equal((await events('hang-request')).some(e=>e.type==='done'),false);
  assert.equal(requests.length,counts.api);assert.equal(mcpCalls.length,counts.mcp);
  checks.push('Disable retains active CLI ownership/observations; stop_pi cancels and releases parent+descendant without final assistant');
  assert.deepEqual(serverErrors,[]);assert.deepEqual(page.exceptions,[]);assert.deepEqual(page.errors,[],'no browser error logs');
  const debugPath=path.join(data,'debug.log');
  const debug=fs.existsSync(debugPath)?fs.readFileSync(debugPath,'utf8'):'';
  assert.doesNotMatch(debug,/\bpanic(?:ked)?\b|\bERROR\b|uncaught|unhandled/i,'no unexpected application errors');
  assert.doesNotMatch(appOutput.join(''),/\bpanic(?:ked)?\b|\bERROR\b|uncaught|unhandled/i,'no unexpected process errors');
  const screenshot=await page.call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(evidence,'chat.png'),Buffer.from(screenshot.data,'base64'));
  result.modules=await ipc('get_modules');result.tree=tree;result.artifacts=artifacts;result.passed=true;
})().catch(error=>{failure=error;result.error=error.stack;process.exitCode=1;}).finally(async()=>{
  if(releaseApi)releaseApi();
  if(page)try{result.events=await page.evaluate('window.backendEvents');result.browserExceptions=page.exceptions;result.browserErrors=page.errors;}catch{}
  result.apiRequests=requests;result.mcpCalls=mcpCalls;result.serverErrors=serverErrors;result.appOutput=appOutput;
  fs.writeFileSync(path.join(evidence,'result.json'),JSON.stringify(result,null,2));
  if(socket)socket.close();
  if(app && app.exitCode===null){try{execFileSync('taskkill.exe',['/PID',String(app.pid),'/T','/F'],{stdio:'ignore',windowsHide:true});}catch{}await sleep(300);}
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  if(failure)console.error(failure);
  console.log(`${result.passed?'PASS':'FAIL'} Pro backend UI: ${checks.length} checks; ${path.join(evidence,'result.json')}`);
});
