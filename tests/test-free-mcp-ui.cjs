'use strict';
// Actual embedded WebView2 + IPC, a local SSE model and local MCP transports.
// Each invocation starts with an empty license directory and all paid modules off.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {spawn, spawnSync} = require('node:child_process');
const {DatabaseSync} = require('node:sqlite');
const provenance = require('../scripts/source-provenance.cjs');
const root = path.resolve(__dirname, '..');
const edition = process.env.TAURI_TEST_MODE || 'core';
assert.ok(['core', 'pro'].includes(edition));
assert.ok(process.env.TAURI_TEST_EXE && path.isAbsolute(process.env.TAURI_TEST_EXE), 'TAURI_TEST_EXE must be an absolute actual executable path');
const inputExe = path.resolve(process.env.TAURI_TEST_EXE);
const identity = provenance.readBinaryInfo(inputExe);
assert.equal(identity.edition, edition); assert.equal(identity.development, false);
const scratch = path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT || path.join(root, '.amp/in'));
fs.mkdirSync(scratch, {recursive:true});
const temp = fs.mkdtempSync(path.join(scratch, 'free-mcp-'));
const evidence = path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR || path.join(temp, 'evidence'));
const data = path.join(temp, 'roaming/Select2AI');
for (const dir of [data, evidence, path.join(temp, 'local')]) fs.mkdirSync(dir, {recursive:true});
const stdioLog = path.join(evidence, 'stdio.jsonl');
const result = {passed:false, edition, exe:inputExe, exeSha256:provenance.hashFile(inputExe), identity, temp, checks:[]};
let app, socket, server, page;
const requests = [], mcpCalls = [], serverErrors = [], appLogs = [], responseSockets = new Set();
let releaseTool;
const toolGate = new Promise(resolve => { releaseTool = resolve; });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await fn(); if (value) return value; await sleep(100); }
  throw Error('Timed out: ' + label);
}
async function connect(port) {
  const target = await until(async () => { try { return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.url.includes('chat.html')); } catch { return null; } }, 'chat WebView');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let sequence = 0; const pending = new Map(), exceptions = [];
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params);
    const call = pending.get(message.id); if (!call) return;
    pending.delete(message.id); clearTimeout(call.timer);
    message.error ? call.reject(Error(JSON.stringify(message.error))) : call.resolve(message.result);
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(Error('CDP timeout: ' + method)); }, 20000);
    pending.set(id, {resolve, reject, timer}); socket.send(JSON.stringify({id, method, params}));
  });
  const evaluate = async expression => {
    const response = await call('Runtime.evaluate', {expression, awaitPromise:true, returnByValue:true});
    if (response.exceptionDetails) throw Error(JSON.stringify(response.exceptionDetails));
    return response.result.value;
  };
  await call('Runtime.enable');
  return {evaluate, exceptions, call};
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
const records = () => fs.existsSync(stdioLog) ? fs.readFileSync(stdioLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
(async () => {
  assert.equal(process.platform, 'win32', 'Actual Windows/WebView2 is mandatory');
  server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET') { res.writeHead(204); res.end(); return; }
      let body = ''; for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      if (req.url.startsWith('/mcp-')) {
        mcpCalls.push({path:req.url, ...input});
        if (!input.id) { res.writeHead(202); res.end(); return; }
        res.writeHead(200, {'Content-Type':'application/json', 'mcp-session-id':'free-fixture'});
        let value;
        if (input.method === 'initialize') value = {protocolVersion:'2025-03-26', capabilities:{tools:{}}, serverInfo:{name:'free-fixture', version:'1'}};
        else if (input.method === 'tools/list') value = {tools:[{name:'calculate', description:'Local calculation', inputSchema:{type:'object', properties:{a:{type:'number'}, b:{type:'number'}}, required:['a','b']}}]};
        else if (input.method === 'tools/call') {
          assert.equal(req.headers['mcp-session-id'], 'free-fixture'); assert.equal(input.params.name, 'calculate');
          assert.deepEqual(input.params.arguments, {a:17, b:29}); value = {content:[{type:'text', text:'46 · frozen server'}]};
        } else throw Error('Unexpected RPC ' + input.method);
        res.end(JSON.stringify({jsonrpc:'2.0', id:input.id, result:value})); return;
      }
      assert.equal(req.url, '/v1/chat/completions'); requests.push(input);
      res.writeHead(200, {'Content-Type':'text/event-stream'});
      const event = delta => 'data: ' + JSON.stringify({choices:[{delta}]}) + '\n\n';
      const tool = input.messages.at(-1);
      if (tool.role === 'user' && tool.content.startsWith('Host-required tool result.')) {
        assert.match(tool.content, /夹具回答/);
        const source = JSON.parse(tool.content.split('\n').slice(1).join('\n')).sources[0].sourceId;
        res.end(event({content:'free retrieval answer[[cite:'+source+']]'}) + 'data: [DONE]\n\n');
      } else if (tool.role === 'tool') {
        assert.equal(tool.tool_call_id, 'free-call');
        const payload=JSON.parse(tool.content);assert.equal(payload.text, '46 · frozen server');
        res.end(event({content:'free tool answer: 46[[cite:'+payload.sources[0].sourceId+']]'}) + 'data: [DONE]\n\n');
      } else if (input.tools?.length) {
        assert.deepEqual(input.tools.map(t => t.function.name), ['tool_0']); await toolGate;
        res.end(event({tool_calls:[{index:0, id:'free-call', type:'function', function:{name:'tool_0', arguments:'{"a":17,'}}]}) + event({tool_calls:[{index:0, function:{arguments:'"b":29}'}}]}) + 'data: [DONE]\n\n');
      } else {
        const legacy=input.messages.some(message=>message.content?.includes('legacy authorization'));
        if(!legacy)assert.match(JSON.stringify(input.messages), /夹具回答/, 'Fixed retrieval reaches the model before answering');
        res.end(event({content:legacy?'Text only':'free retrieval answer'}) + 'data: [DONE]\n\n');
      }
    } catch (error) { serverErrors.push(error.stack); if (!res.headersSent) res.writeHead(500); res.end('fixture failure'); }
  });
  server.on('connection', client => { responseSockets.add(client); client.on('close', () => responseSockets.delete(client)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const retrieval = {serverId:'stdio', toolName:'search', arguments:{query:'{{prompt}}'}};
  const directAction = {id:'direct', name:'Direct', enabled:true, prompt:'{{text}}', mcpAnswer:retrieval};
  const retrievalAction = {id:'retrieve', name:'Retrieve', enabled:true, prompt:'{{text}}', mcpServerIds:['stdio'], mcpRetrieval:{...retrieval,arguments:{query:'{{text}}'}}};
  const config = {chatHotkey:'', actionHotkey:'', aiProviders:[{id:'fixture', name:'Local', baseUrl:base+'/v1', model:'fixture'}], defaultProviderId:'fixture', defaultProfileId:'plain', promptProfiles:[{id:'plain', name:'Plain', systemPrompt:''}, {id:'tools', name:'Tools', systemPrompt:'', mcpServerIds:['http'], agentLoop:true}], actionItems:[directAction, retrievalAction], mcpServers:[{id:'stdio', name:'Local stdio', enabled:true, transport:'stdio', command:process.execPath, args:[path.join(root,'tests/fixtures/mcp-stdio.js')], env:{FIXTURE_LOG:stdioLog}}, {id:'http', name:'Local HTTP', enabled:true, transport:'http', url:base+'/mcp-original'}]};
  const advancedMarker = path.join(temp,'must-not-launch.txt');
  const advancedLauncher = path.join(temp,'must-not-launch.cjs');
  fs.writeFileSync(advancedLauncher, `require('node:fs').writeFileSync(${JSON.stringify(advancedMarker)},'launched');process.exit(73);`);
  const advancedProfiles = [
    {id:'private-cli',name:'Private CLI',cli:{launcher:advancedLauncher,nodePath:process.execPath,args:[]}},
    {id:'private-pi',name:'Private Pi',pi:{launcher:advancedLauncher,nodePath:process.execPath}},
    {id:'private-opencode',name:'Private OpenCode',opencode:{launcher:advancedLauncher,nodePath:process.execPath,profileDirectory:temp,model:'fixture'}}
  ];
  config.promptProfiles.push(...advancedProfiles);
  config.actionItems.push(...advancedProfiles.map(({id,name,...backend})=>({id:id+'-action',name,enabled:true,prompt:'{{text}}',...backend})));
  for(const profile of advancedProfiles){const backend=['cli','pi','opencode'].find(key=>profile[key]);assert.ok(config.actionItems.find(action=>action.id===profile.id+'-action')[backend],'Advanced action fixture must retain '+backend);}
  fs.writeFileSync(path.join(data,'config.json'), JSON.stringify(config));
  // Keep the legacy free-MCP preference false to prove it has no authority.
  fs.writeFileSync(path.join(data,'modules.json'), JSON.stringify({schemaVersion:1, enabled:{mcp:false, 'local-agents':false, hermes:false, obsidian:false}}));
  assert.equal(fs.existsSync(path.join(data,'module-license.json')), false);
  const exe = path.join(temp,'Select2AI.exe'); fs.copyFileSync(inputExe, exe);
  const reservation = http.createServer(); await new Promise(resolve => reservation.listen(0,'127.0.0.1',resolve)); const port=reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  const env = {...process.env, APPDATA:path.join(temp,'roaming'), LOCALAPPDATA:path.join(temp,'local'), SELECT2AI_CONTEXT_PORT:'0', TAURI_TEST_HOTKEY:'Control+Shift+F11', WEBVIEW2_USER_DATA_FOLDER:path.join(temp,'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`};
  delete env.TAURI_TEST_SIGNING_KEY;
  app = spawn(exe, [], {env, stdio:['ignore','pipe','pipe']});
  app.stdout.on('data', bytes => appLogs.push(bytes.toString())); app.stderr.on('data', bytes => appLogs.push(bytes.toString()));
  page = await connect(port); const evaluate = page.evaluate;
  const ipc = (command, args = {}) => evaluate(`window.__TAURI__.core.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`);
  await until(() => evaluate('window.Modules?.snapshot'), 'modules initialized');
  const modules = await ipc('get_modules'); assert.equal(modules.edition, edition);
  assert.equal(modules.development, false); assert.equal(modules.modules.find(m=>m.id==='mcp').active, true);
  assert.ok(modules.modules.filter(m=>m.id!=='mcp').every(m=>!m.active && !m.enabled && !m.entitled));
  if (edition === 'pro') { assert.equal(modules.license.state, 'missing'); assert.deepEqual(modules.modules.filter(m=>m.id!=='mcp').map(m=>m.id).sort(), ['hermes','local-agents','obsidian','ocr']); }
  else {
    assert.deepEqual(modules.modules.map(m=>m.id), ['mcp']);
    for (const command of ['import_module_license','set_module_enabled','get_backend_defaults','choose_obsidian_vault','list_bots','start_screenshot']) {
      const rejection = await evaluate(`window.__TAURI__.core.invoke(${JSON.stringify(command)},{}).then(()=>({ok:true}),error=>({ok:false,error:String(error)}))`);
      assert.equal(rejection.ok, false, command); assert.match(rejection.error, /not found|unknown command/i, 'Core handler must be absent: '+command);
    }
    await ipc('show_settings');
    await until(()=>evaluate('!!document.querySelector("#settings-frame")?.contentDocument?.getElementById("tab-ai")'),'Core settings document ready');
    assert.equal(await evaluate('document.querySelector("#settings-frame").contentDocument.querySelector("#tab-modules,#panel-modules,#tab-bots")'), null);
    result.checks.push('Core private command handlers and module/license/Bots settings are absent');
    for(const file of ['pro-upgrade-backup-v1.json','obsidian-writes.sqlite'])assert.equal(fs.existsSync(path.join(data,file)),false,'Core must not initialize private resource '+file);
    const database=new DatabaseSync(path.join(data,'sessions.db'),{readOnly:true});
    try {assert.deepEqual(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('bots','bot_conversations','hermes_connection')").all(),[],'Core must not create private Bot tables');}
    finally {database.close();}
  }
  await evaluate('window.freeEvents=[];window.__TAURI__.event.listen("ai-event",e=>window.freeEvents.push(e.payload))');
  const events = id => evaluate(`window.freeEvents.filter(e=>e.requestId===${JSON.stringify(id)}).map(e=>e.event)`);
  const settled = (id, timeout) => until(async () => { const all=await events(id); return all.some(e=>e.type==='done'||e.type==='error') && all; }, id+' settled', timeout);
  const success = async id => { const all=await settled(id); assert.equal(all.filter(e=>e.type==='done').length,1,JSON.stringify(all)); assert.equal(all.some(e=>e.type==='error'),false,JSON.stringify(all)); return all; };
  const send = (sessionId, requestId, message, extra={}) => ipc('chat_send', {sessionId,requestId,message,...extra});
  const actionContext = action => ({actionId:action.id, actionName:action.name, actionSnapshot:action, selectedText:'fixture', mcpServerIds:action.mcpServerIds||[], mcpAnswer:action.mcpAnswer||null, retrieval:action.mcpRetrieval||null});
  const session = id => ipc('get_session',{id});
  const initialSessions = await ipc('list_sessions');
  for (const profile of advancedProfiles) {
    const id='blocked-'+profile.id;
    const rejected=await evaluate(`window.__TAURI__.core.invoke('chat_send',${JSON.stringify({sessionId:id,requestId:id,message:'must not append',profileId:profile.id})}).then(()=>({ok:true}),error=>({ok:false,error:String(error)}))`);
    assert.equal(rejected.ok,false,'Unavailable inherited backend must reject synchronously: '+profile.id);
    assert.equal(await session(id),null,'Rejected backend must not create history');
    assert.deepEqual(await events(id),[],'Rejected backend has no answer/process events');
    await assert.rejects(ipc('run_action',{actionId:profile.id+'-action',selectedText:'must not run'}));
  }
  assert.deepEqual(await ipc('list_sessions'),initialSessions,'Unavailable backends must not create selection/chat history');
  assert.equal(fs.existsSync(advancedMarker),false,'Unavailable backends must not launch a process');
  assert.equal(requests.length,0);assert.equal(mcpCalls.length,0);assert.equal(records().length,0,'No MCP process is started by advanced requests');
  result.checks.push('Inherited CLI/Pi/OpenCode profiles and actions reject before history, events, process launch or model/MCP network access');
  await send('free-direct','free-direct','free direct',{source:'action',actionContext:actionContext(directAction)});
  const directEvents=await success('free-direct'); assert.ok(directEvents.some(e=>e.type==='replace'&&e.text.includes('夹具回答')));
  assert.match((await session('free-direct')).messages.at(-1).content,/example.org\/evidence/); assert.equal(requests.length,0);
  result.checks.push('No license/all paid modules off: direct stdio MCP answer and sources persist without a model call');
  await send('free-tools','free-tools','free tools',{profileId:'tools'});
  await until(()=>requests.length===1,'held tool model request');
  await ipc('save_config',{config:{...config, mcpServers:config.mcpServers.map(s=>s.id==='http'?{...s,url:base+'/mcp-replaced'}:s), promptProfiles:config.promptProfiles.map(p=>p.id==='tools'?{...p,mcpServerIds:[]}:p)}});
  releaseTool(); const toolEvents=await success('free-tools');
  const cited=(await session('free-tools')).messages.at(-1).content;
  assert.match(cited,/free tool answer: 46/);assert.match(cited,/\[1\]\(#mcp-source-1\)/);assert.match(cited,/引用来源/);assert.doesNotMatch(cited,/\[\[cite:/);
  assert.ok(toolEvents.some(e=>e.type==='executionStatus'&&e.modelRound===2));
  await evaluate('openS("free-tools")');
  assert.ok(await evaluate('!!document.querySelector("[data-source-number]") && !!document.querySelector("[data-mcp-source]")'),'Saved answer restores citation markers and source list in actual WebView');
  assert.equal(requests.length,2); assert.equal(mcpCalls.filter(c=>c.method==='tools/call').length,1); assert.ok(mcpCalls.every(c=>c.path==='/mcp-original'));
  result.checks.push('Profile MCP loop uses frozen server/config snapshot and result-dependent second model round');
  await send('free-retrieval','free-retrieval','fixed evidence',{source:'action',actionContext:actionContext(retrievalAction)}); await success('free-retrieval');
  assert.equal(requests.length,3); assert.match((await session('free-retrieval')).messages.at(-1).content,/free retrieval answer/);
  result.checks.push('Fixed MCP retrieval completes before the single model answer');
  await send('free-failure','free-failure','stdio-rpc-error',{source:'action',actionContext:actionContext(directAction)});
  const failed=await settled('free-failure'); assert.ok(failed.some(e=>e.type==='error')); assert.equal(failed.some(e=>e.type==='done'),false); assert.equal(requests.length,3);
  result.checks.push('MCP tool RPC failure remains an error, with no API fallback');
  for (const [id, cancel] of [['free-cancel',true],['free-timeout',false]]) {
    const start=records().length;
    await send(id,id,'stdio-hang',{source:'action',actionContext:actionContext(directAction)});
    const tree=await until(()=>{const fresh=records().slice(start); const parent=fresh.find(r=>r.pid), descendant=fresh.find(r=>r.descendant); return parent&&descendant&&{pid:parent.pid,descendant:descendant.descendant};},id+' owned process tree');
    assert.ok(alive(tree.pid)&&alive(tree.descendant));
    if(cancel) await ipc('stop_pi',{requestId:id});
    const all=await settled(id,cancel?30000:150000); assert.equal(all.some(e=>e.type==='done'),false);
    assert.match(all.find(e=>e.type==='error').error,cancel?/已停止|取消/:/超时|timed? ?out/i);
    await until(()=>!alive(tree.pid)&&!alive(tree.descendant),id+' process cleanup');
    assert.equal((await session(id)).messages.some(m=>m.role==='assistant'),false);
    result.checks.push(cancel?'Cancellation kills the owned MCP parent and descendant, retaining no assistant answer':'MCP timeout kills the owned parent and descendant, retaining no assistant answer');
  }
  assert.equal(fs.existsSync(path.join(data,'module-license.json')),false,'No license was imported');
  // Legacy saved snapshots must not inherit a later Profile grant.
  const callsBefore=mcpCalls.length;
  await ipc('save_config',{config:{...config,promptProfiles:[...config.promptProfiles,{id:'legacy',name:'Legacy',systemPrompt:'',mcpServerIds:['http']} ]}});
  await send('legacy-session','legacy-initial','legacy authorization',{profileId:'legacy'});await success('legacy-initial');
  assert.equal(requests.at(-1).tools,undefined);assert.equal(mcpCalls.length,callsBefore);
  await ipc('save_config',{config:{...config,promptProfiles:[...config.promptProfiles,{id:'legacy',name:'Legacy',systemPrompt:'',mcpServerIds:['http'],agentLoop:true}]}});
  await evaluate('(async()=>{await openS("legacy-session");showChat()})()');
  assert.equal(await evaluate('document.getElementById("mcp-info").textContent'),'MCP · 0','Legacy snapshot is not authorized by a global edit');
  const capture=async name=>{const shot=await page.call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(evidence,name+'.png'),Buffer.from(shot.data,'base64'));};
  await capture('chat-no-mcp');
  await evaluate('toggleSessionMcp()');
  assert.equal(await evaluate('document.querySelector("#session-mcp-choices input[data-server=http]").checked'),false);
  await evaluate('document.querySelector("#session-mcp-choices input[data-server=http]").click()');
  await until(async()=> (await session('legacy-session')).profileSnapshot.agentLoop===true,'saved session authorization');
  await until(()=>evaluate('!profileSwitching'),'grant UI settled');
  await evaluate('closeSessionMcp()');
  assert.equal(await evaluate('document.getElementById("mcp-info").textContent'),'MCP · 1');
  assert.equal(await evaluate('document.getElementById("mcp-info").title'),'Local HTTP');
  await capture('chat-authorized-mcp');
  const beforeGrant=await session('legacy-session');
  await send('legacy-session','legacy-granted','legacy authorization granted');await success('legacy-granted');
  assert.ok(requests.at(-2).tools?.length,'Explicit grant exposes actual model tools');
  assert.equal(mcpCalls.filter(call=>call.method==='tools/call').length,2);
  await evaluate('(async()=>{await openS("legacy-session");showSettings()})()');
  await until(()=>evaluate('!!document.getElementById("settings-frame").contentDocument?.querySelector("#profiles input[data-server=http]")'),'Profile combined MCP selector');
  assert.equal(await evaluate('document.getElementById("settings-frame").contentDocument.querySelector("#profiles [data-field=agentLoop]")'),null,'No duplicate permission checkbox');
  await evaluate('const settings=document.getElementById("settings-frame").contentWindow;settings.setTab("profiles");settings.selectEntry("profiles","tools");settings.document.querySelector("#profiles [data-id=tools] input[data-server=http]").scrollIntoView({block:"center"})');
  await capture('settings-mcp-authorization');
  await evaluate('showChat();toggleSessionMcp();document.querySelector("#session-mcp-choices input[data-server=http]").click()');
  await until(async()=>!(await session('legacy-session')).profileSnapshot.agentLoop,'saved session revocation');
  await until(()=>evaluate('!profileSwitching'),'revoke UI settled');
  await evaluate('(async()=>{await openS("legacy-session");showChat()})()');
  assert.equal(await evaluate('document.getElementById("mcp-info").textContent'),'MCP · 0');
  const afterRevoke=await session('legacy-session');
  assert.equal(afterRevoke.title,beforeGrant.title);assert.deepEqual(afterRevoke.messages.slice(0,beforeGrant.messages.length),beforeGrant.messages);
  const callsAfterRevoke=mcpCalls.length;
  await send('legacy-session','legacy-revoked','legacy authorization revoked');await success('legacy-revoked');
  assert.equal(requests.at(-1).tools,undefined);assert.equal(mcpCalls.length,callsAfterRevoke);
  await ipc('set_session_mcp_servers',{id:'legacy-session',serverIds:['http']});
  const enabledConfig=await ipc('get_config');enabledConfig.mcpServers.find(server=>server.id==='http').enabled=false;
  await ipc('save_config',{config:enabledConfig});await evaluate('openS("legacy-session")');
  assert.equal(await evaluate('document.getElementById("mcp-info").textContent'),'MCP · 0','Disabled server is not advertised even in an authorized snapshot');
  assert.ok(!(await evaluate('document.getElementById("mcp-info").title')).includes('Local HTTP'));
  result.checks.push('Legacy snapshots stay opt-out; one session selection grants/revokes without global edits, survives reopen, controls real tools and preserves history');
  assert.ok((await ipc('get_modules')).modules.filter(m=>m.id!=='mcp').every(m=>!m.active&&!m.enabled&&!m.entitled));
  assert.deepEqual(serverErrors,[]); assert.deepEqual(page.exceptions,[]);
  assert.equal(provenance.hashFile(inputExe),result.exeSha256,'Tested executable input changed');
  result.passed=true;
})().catch(error=>{result.error=error.stack;process.exitCode=1;}).finally(async()=>{
  releaseTool(); if(socket)socket.close();
  if(app){ const exited=new Promise(resolve=>app.once('exit',resolve)); app.kill(); await Promise.race([exited,sleep(3000)]); }
  // Only fixture PIDs created by this invocation can be cleaned here.
  for(const pid of new Set(records().flatMap(r=>[r.pid,r.descendant]).filter(Boolean))) if(alive(pid)) spawnSync('taskkill.exe',['/PID',String(pid),'/T','/F'],{windowsHide:true,timeout:10000});
  for(const client of responseSockets)client.destroy(); if(server)await new Promise(resolve=>server.close(resolve));
  result.finishedAt=new Date().toISOString(); fs.writeFileSync(path.join(evidence,'app.log'),appLogs.join(''));
  fs.writeFileSync(path.join(evidence,'result.json'),JSON.stringify(result,null,2)+'\n');
  console.log((result.passed?'PASS':'FAIL')+' '+edition+' free MCP: '+path.join(evidence,'result.json'));
});
