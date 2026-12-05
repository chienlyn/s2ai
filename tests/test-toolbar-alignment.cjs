'use strict';
// Real EXEs/IPC with an explicitly injected selection at the public controller dependency boundary.
// No production IPC is replaced. Native Ctrl selection and uncertain-write recovery are NOT claimed.
// Required: TAURI_TEST_CORE_EXE, TAURI_TEST_PRO_EXE, TAURI_TEST_SIGNING_KEY (PEM file path).
// Optional: TAURI_TEST_ARTIFACT_DIR, TAURI_TEST_SCRATCH_ROOT. Node 22.13+ / Windows.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {spawn, execFileSync} = require('node:child_process');
const {DatabaseSync} = require('node:sqlite');
const root = path.resolve(__dirname, '..');
const scratch = path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT || path.join(root, '.amp/in'));
const artifact = path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR || path.join(scratch, 'artifacts/toolbar-alignment'));
const checks = [], modes = [], clients = [], processes = [];
const report = {schemaVersion:1, passed:false, checks, modes, exceptions:[], limitations:[
  'Native physical Ctrl acquisition is not exercised: show_toolbar accepts only coordinates and get_selection reads hook-owned state. Successful button paths use ToolbarController.create dependency injection for get_selection only; every other IPC reaches the real EXE.',
  'Refresh race uses real get_config snapshots and save_config IPC, with the first returned snapshot delayed at the controller dependency boundary. This is not a native IPC scheduling test.',
  'No uncertain-write receipt is manufactured. Uncertain close/retry behavior is not covered here; pending-close and successful-write behavior are covered. Neither journal mutation nor path-mismatch preflight errors are used as uncertainty evidence.',
  'Search URL launch is not exercised: it would open the system browser outside this isolated WebView profile. No external model, Obsidian URL, or external search URL is sent.'
]};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let server, temp;
const modelRequests = [];
let heldReply = null, holdCapture = false;
async function until(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(75); }
  throw Error('Timed out: '+label);
}
function check(mode, name, evidence = {}) { checks.push({mode, name, passed:true, ...evidence}); }
async function connect(port, label, mode) {
  const target = await until(async () => {
    try { return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => new URL(t.url).pathname.endsWith('/'+label+'.html')); }
    catch { return null; }
  }, mode+' '+label+' WebView target');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0; const pending = new Map(), exceptions = [];
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails);
    const p = pending.get(message.id); if (!p) return;
    pending.delete(message.id); clearTimeout(p.timer);
    message.error ? p.reject(Error(JSON.stringify(message.error))) : p.resolve(message.result);
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const next = ++id, timer = setTimeout(() => { pending.delete(next); reject(Error(method+' timeout')); }, 30000);
    pending.set(next, {resolve, reject, timer}); ws.send(JSON.stringify({id:next, method, params}));
  });
  const page = {call, exceptions, mode, label, close:() => ws.close(), evaluate:async expression => {
    const result = await call('Runtime.evaluate', {expression, awaitPromise:true, returnByValue:true});
    if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
    return result.result?.value;
  }};
  clients.push(page); await call('Runtime.enable'); await call('Page.enable');
  // Fixtures configure only loopback endpoints. Do not block tauri.localhost asset loading.
  return page;
}
function license() {
  const now = Math.floor(Date.now()/1000);
  const bytes = Buffer.from(JSON.stringify({schemaVersion:1, product:'hupomnema-pro', subject:'isolated toolbar fixture', issuedAt:now-30, expiresAt:now+3600, modules:['obsidian']}));
  return JSON.stringify({payload:bytes.toString('base64url'), signature:crypto.sign(null, bytes, fs.readFileSync(process.env.TAURI_TEST_SIGNING_KEY)).toString('base64url'), keyId:'local-v1'});
}
async function reservePort() {
  const s = http.createServer(); await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
  const port = s.address().port; await new Promise(resolve => s.close(resolve)); return port;
}
function journalRows(data) {
  const db = new DatabaseSync(path.join(data, 'obsidian-writes.sqlite'), {readOnly:true});
  try { return db.prepare('SELECT request_id, state FROM obsidian_writes ORDER BY request_id').all(); }
  finally { db.close(); }
}
async function runMode(mode) {
  const dir = path.join(temp, mode), roaming = path.join(dir, 'roaming'), local = path.join(dir, 'local');
  const data = path.join(roaming, 'Select2AI'), vault = path.join(dir, 'vault'), note = path.join(vault, 'quotes.md');
  fs.mkdirSync(data, {recursive:true}); fs.mkdirSync(local, {recursive:true}); fs.mkdirSync(vault);
  const original = Buffer.from('# Disposable toolbar fixture\r\nExisting bytes retained.\r\n'); fs.writeFileSync(note, original);
  const provider = {id:'fixture', name:'Local fixture', baseUrl:`http://127.0.0.1:${server.address().port}/v1`, apiKey:'', model:'fixture'};
  const actions = [{id:'ordinary', name:'普通动作', enabled:true, prompt:'Explain {{text}}'},
    {id:'search', name:'本地搜索', enabled:true, searchEngine:`Fixture|http://127.0.0.1:${server.address().port}/search?q={{queryString}}`},
    {id:'disabled', name:'禁用动作', enabled:false, prompt:'Never run'},
    {id:'capture', name:'本地摘录', enabled:true, obsidianCapture:{}},
    {id:'capture-ai', name:'AI 摘录', enabled:true, obsidianCapture:{ai:{template:'{{概括这段文字}}\n\n{{text}}',providerId:'fixture'}}}];
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({uiLocale:'zh-CN', aiProviders:[provider], defaultProviderId:'fixture', actionItems:actions,
    promptProfiles:[], mcpServers:[], chatHotkey:'', actionHotkey:'', obsidian:{enabled:true, vaultPath:vault, defaultFolder:'Clippings/AI', captureNotePath:'quotes.md', captureFormat:'plain',createParentFolders:true}}));
  const exe = path.join(dir, 'Select2AI.exe'); fs.copyFileSync(process.env[mode === 'core' ? 'TAURI_TEST_CORE_EXE' : 'TAURI_TEST_PRO_EXE'], exe);
  const port = await reservePort();
  const child = spawn(exe, [], {cwd:dir, stdio:'ignore', env:{...process.env, APPDATA:roaming, LOCALAPPDATA:local,
    SELECT2AI_CONTEXT_PORT:'0', TAURI_TEST_HOTKEY:'Control+Shift+F11', WEBVIEW2_USER_DATA_FOLDER:path.join(dir, 'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port} --no-proxy-server`}});
  let spawnError; child.on('error', error => { spawnError = error; }); processes.push(child);
  const chat = await connect(port, 'chat', mode); if (spawnError) throw spawnError;
  await until(() => chat.evaluate('!!window.Modules?.snapshot && !!window.Extensions'), mode+' shared initialization');
  const ipc = (command, args = {}) => chat.evaluate(`window.__TAURI__.core.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`);
  const snapshot = await ipc('get_modules'); assert.equal(snapshot.edition, mode);
  const contextAddress = await ipc('get_context_status'); assert.match(contextAddress, /^127\.0\.0\.1:\d+$/);
  assert.equal(await (await fetch('http://'+contextAddress+'/ping')).text(), 'ok');
  if (mode === 'pro') {
    await ipc('import_module_license', {licenseText:license()});
    await ipc('set_module_enabled', {id:'obsidian', enabled:true});
    assert.equal((await ipc('get_modules')).modules.find(m => m.id === 'obsidian').active, true);
  }
  await ipc('show_toolbar', {x:40,y:40});
  const toolbarPage = await connect(port, 'toolbar', mode), actionPage = await connect(port, 'action', mode);
  const ev = toolbarPage.evaluate;
  await until(() => ev('typeof ToolbarController !== "undefined" && typeof toolbar !== "undefined" && !!toolbar.state().config'), mode+' toolbar controller');
  await toolbarPage.evaluate('Modules.ready()');
  if(mode==='pro') await until(()=>ev('Modules.active("obsidian")'), 'toolbar Obsidian module propagation');
  await toolbarPage.evaluate('toolbar.refresh()');
  await until(() => actionPage.evaluate('!!window.Modules?.snapshot'), mode+' action modules');
  const nativeButtons = await ev('[...document.querySelectorAll("#bar .action")].map(b=>({id:b.dataset.id,text:b.textContent,disabled:b.disabled}))');
  assert.deepEqual(nativeButtons.filter(b => ['ordinary','search','disabled'].includes(b.id)).map(b=>b.id), ['ordinary','search']);
  assert.ok(nativeButtons.every(b => !b.disabled));
  assert.equal(nativeButtons.some(b => b.id === 'capture'), mode === 'pro');
  const contract = await ev(`(()=>{const d=Object.getOwnPropertyDescriptor(window,'Extensions');const t=Object.getOwnPropertyDescriptor(window,'ToolbarController');return {enabled:Extensions.createAction().enabled,label:Extensions.backendLabel('message',{}),frozen:Object.isFrozen(Extensions)&&Object.isFrozen(ToolbarController),readOnly:!d.writable&&!d.configurable&&!t.writable&&!t.configurable}})()`);
  assert.deepEqual(contract, {enabled:true,label:'API',frozen:true,readOnly:true});
  // Exercise the actual production controller/button once with the real empty selection IPC.
  assert.equal(await ipc('get_selection'), null, 'isolated EXE starts without native selection');
  await ev('window.__toolbarAlerts=[];window.alert=message=>window.__toolbarAlerts.push(String(message));document.querySelector("[data-id=ordinary]").click()');
  await until(() => ev('!toolbar.state().busy && window.__toolbarAlerts.length===1'), mode+' native empty-selection rejection');
  assert.match(await ev('window.__toolbarAlerts[0]'), /选区/);
  await ev('document.querySelector("#bar .close").click()');
  await until(() => ev('window.__TAURI__.window.getCurrentWindow().isVisible().then(v=>!v)'), mode+' close IPC');
  check(mode, 'production button/controller wiring, empty-selection guard, actual close IPC', {selectionFixture:false,nativeButtons,contract});
  // A second controller is deliberately constructed with the public dependency contract.
  // Only selection and delivery timing are fixtures; Modules.invoke itself is never replaced.
  await ev(`window.__toolbarFixture={calls:[],errors:[],selection:{text:'工具栏选区 / literal {{context}} 🙂',x:40,y:40},holdSelection:false};
    window.__fixtureController=ToolbarController.create({onError:error=>window.__toolbarFixture.errors.push(String(error)),invoke:async(command,args)=>{
      const f=window.__toolbarFixture;f.calls.push({command,args});
      if(command==='get_selection'){if(f.holdSelection)await new Promise(resolve=>f.releaseSelection=resolve);return f.selection}
      const value=await Modules.invoke(command,args);
      if(command==='get_config'&&f.holdConfig){f.holdConfig=false;f.configHeld=true;await new Promise(resolve=>f.releaseConfig=resolve)}
      return value;
    }});`);
  const reopen = async () => {
    const generation = await ev('toolbar.state().generation');
    await ipc('show_toolbar',{x:40,y:40});
    await until(() => ev(`toolbar.state().generation>${generation}`), mode+' toolbar-refresh event');
    await ev('toolbar.refresh()');
    await ev('window.__fixtureController.reopen()');
  };
  await reopen();
  const requestStart = modelRequests.length;
  await ev('document.querySelector("[data-id=ordinary]").click()');
  await until(() => ev('window.__toolbarFixture.calls.some(c=>c.command==="run_action") && !window.__fixtureController.state().busy'), mode+' ordinary dispatch');
  await until(() => modelRequests.length > requestStart, mode+' ordinary loopback model request');
  await until(async () => {
    const rows = await ipc('list_sessions');
    for (const row of rows) { const s = await ipc('get_session',{id:row.id}); if(s.messages.some(m=>m.role==='assistant' && String(m.content).includes('toolbar fixture answer'))) return true; }
    return false;
  }, mode+' ordinary persisted API result');
  assert.equal(await ev('window.__TAURI__.window.getCurrentWindow().isVisible()'), false);
  const dispatched = await ev('window.__toolbarFixture.calls.filter(c=>c.command==="run_action")');
  assert.equal(dispatched.length, 1); assert.equal(dispatched[0].args.actionId, 'ordinary');
  assert.equal(dispatched[0].args.selectedText, '工具栏选区 / literal {{context}} 🙂');
  check(mode, 'ordinary UI button dispatch reaches run_action and loopback API, persists answer, hides toolbar', {selectionFixture:true,commands:dispatched});
  // Delay an actual old get_config result; save and fetch the new configuration via actual IPC.
  await ev('window.__toolbarFixture.holdConfig=true;window.__staleRefresh=window.__fixtureController.refresh();void 0');
  await until(() => ev('window.__toolbarFixture.configHeld'), mode+' old config snapshot held');
  await ipc('save_config',{config:{...(await ipc('get_config')),actionItems:actions.map(a=>a.id==='ordinary'?{...a,name:'最新动作'}:a)}});
  await ev('toolbar.refresh()');
  await ev('window.__fixtureController.refresh();');
  await until(() => ev('window.__fixtureController.state().config.actionItems.find(a=>a.id==="ordinary").name==="最新动作"'), mode+' latest config');
  await ev('window.__toolbarFixture.releaseConfig();window.__staleRefresh');
  assert.equal(await ev('document.querySelector("[data-id=ordinary]").textContent'), '最新动作');
  assert.equal(await ev('window.__fixtureController.state().config.actionItems.find(a=>a.id==="ordinary").name'), '最新动作');
  check(mode, 'older refresh cannot overwrite latest configuration', {realConfigIpc:true,delayedDeliveryFixture:true});
  if (mode === 'pro') {
    await reopen();
    await ev('window.__toolbarFixture.holdSelection=true;document.querySelector("[data-id=capture]").click();document.querySelector("[data-id=capture]").click()');
    await until(() => ev('typeof window.__toolbarFixture.releaseSelection==="function"'), 'capture selection pending');
    assert.equal(await ev('window.__fixtureController.state().busy'), true);
    assert.equal(await ev('document.querySelector("#bar .close").disabled'), false);
    await ev('window.__toolbarFixture.holdSelection=false;window.__toolbarFixture.releaseSelection()');
    await until(() => ev('!window.__fixtureController.state().busy'), 'local capture finished');
    await until(() => ev('window.__TAURI__.window.getCurrentWindow().isVisible().then(v=>!v)'), 'same-generation capture success hides toolbar');
    assert.equal(await ev('document.querySelector("#feedback").dataset.state'), '', 'successful capture clears pending state');
    const written = fs.readFileSync(note); assert.deepEqual(written.subarray(0, original.length), original);
    assert.equal(written.subarray(original.length).toString('utf8'), '\r\n工具栏选区 / literal {{context}} 🙂\r\n\r\n', 'append preserves CRLF and inserts a blank separator after the existing single newline');
    const localRows = journalRows(data); assert.equal(localRows.length, 1); assert.equal(localRows[0].state,'written');
    const captureArgs={actionId:'capture',selectedText:'工具栏选区 / literal {{context}} 🙂',requestId:localRows[0].request_id};
    const receipt=await ipc('run_action',captureArgs); assert.equal(receipt.status,'alreadyWritten');
    assert.equal(await ev('document.querySelector("#feedback").hidden'), true);
    await ev('window.__fixtureController.refresh();');
    await ev('document.querySelector("[data-id=capture]").click()');
    await until(() => ev('window.__toolbarFixture.calls.filter(c=>c.command==="get_selection").length>=3 && !window.__fixtureController.state().busy'), 'same-generation completed duplicate capture');
    assert.deepEqual(fs.readFileSync(note), written); assert.equal(journalRows(data).length,1);
    check(mode, 'local capture actual journal/note written exactly once; pending duplicates, successful hide, same-generation completed dedup and real IPC retry', {selectionFixture:true,journal:localRows,retryReceipt:receipt});
    // Hold a genuine loopback AI response, so the adapter has a real in-flight run_action.
    holdCapture=true; await reopen();
    await ev('document.querySelector("[data-id=capture-ai]").click();document.querySelector("[data-id=capture-ai]").click()');
    await until(() => heldReply, 'AI capture loopback response pending');
    assert.equal(await ev('window.__fixtureController.state().busy'), true);
    await ev('document.querySelector("#bar .close").click()');
    await until(() => ev('window.__TAURI__.window.getCurrentWindow().isVisible().then(v=>!v)'), 'close pending AI capture');
    await reopen();
    assert.equal(await ev('window.__fixtureController.state().busy'), true, 'reopen retains real pending write');
    await ev('document.querySelector("[data-id=capture-ai]").click();document.querySelector("[data-id=ordinary]").click()');
    holdCapture=false; heldReply(); heldReply=null;
    await until(() => ev('!window.__fixtureController.state().busy'), 'AI capture completion');
    const aiRequest=modelRequests.filter(r=>r.body.stream===false);
    assert.equal(aiRequest.length,1,'pending duplicate does not call model again');
    const allRows = journalRows(data); assert.equal(allRows.length,2); assert.ok(allRows.every(r=>r.state==='written'));
    assert.equal(await ev('document.querySelector("#feedback").hidden'),true);
    assert.equal(await ev('window.__toolbarFixture.errors.length'),0);
    assert.equal(await ev('window.__TAURI__.window.getCurrentWindow().isVisible()'),true,'late success must not hide a newer toolbar generation');
    check(mode, 'advanced AI adapter pending survives close/reopen, blocks duplicate/ordinary dispatch, writes once and preserves newer window', {selectionFixture:true,loopbackDelay:true,journal:allRows});
  }
  assert.equal(await ev('window.__toolbarFixture.errors.length'),0);
  await toolbarPage.call('Page.captureScreenshot',{format:'png'}).then(result => fs.writeFileSync(path.join(artifact, mode+'-toolbar.png'),Buffer.from(result.data,'base64')));
  for(const client of clients.filter(p=>p.mode===mode)) assert.deepEqual(client.exceptions,[],mode+' '+client.label+' no unhandled JS exceptions');
  check(mode, 'no unhandled JavaScript exceptions in discovered chat/toolbar/action WebViews');
  modes.push({mode,exeSha256:crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex'),contextAddress,selectionFixture:true});
  for (const client of clients.filter(p=>p.mode===mode)) client.close();
  await stop(child);
}
async function stop(child) {
  if (!child?.pid || child.exitCode !== null) return;
  try { execFileSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore'}); } catch { child.kill(); }
  await sleep(500);
}
(async () => {
  fs.mkdirSync(artifact,{recursive:true}); fs.mkdirSync(scratch,{recursive:true});
  for (const key of ['TAURI_TEST_CORE_EXE','TAURI_TEST_PRO_EXE','TAURI_TEST_SIGNING_KEY']) {
    assert.ok(process.env[key],key+' must be explicit (no default EXE/key)');
    assert.ok(fs.statSync(process.env[key]).isFile(),key+' must reference an existing file');
  }
  assert.equal(process.platform,'win32','actual Windows WebView2 EXEs required');
  temp=fs.mkdtempSync(path.join(scratch,'toolbar-alignment-')); report.temp=temp;
  server=http.createServer(async(req,res) => {
    try {
      assert.equal(req.method,'POST'); assert.equal(req.url,'/v1/chat/completions');
      const chunks=[]; for await (const chunk of req) chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8')); modelRequests.push({method:req.method,url:req.url,body});
      assert.equal(body.model,'fixture');
      if (body.stream) {
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: '+JSON.stringify({choices:[{delta:{content:'toolbar fixture answer'}}]})+'\n\n');res.end('data: [DONE]\n\n');
      } else {
        const tasks=JSON.parse(body.messages.find(m=>m.role==='user').content).tasks;
        const send=()=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(Object.fromEntries(Object.keys(tasks).map(k=>[k,'本地工具栏摘要'])))}}]}))};
        if(holdCapture) heldReply=send; else send();
      }
    } catch(error) { report.fixtureError=String(error);res.writeHead(500);res.end('fixture rejected request'); }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  await runMode('core'); await runMode('pro'); assert.ok(!report.fixtureError,report.fixtureError);
  report.modelRequests=modelRequests.map(r=>({method:r.method,url:r.url,stream:r.body.stream,model:r.body.model}));
  report.passed=true;
})().catch(error=>{report.error=error.stack || String(error);process.exitCode=1;}).finally(async()=>{
  if(heldReply){heldReply();heldReply=null;}
  for(const client of clients){try{client.close()}catch{}}
  for(const child of processes)await stop(child);
  if(server?.listening)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections()});
  report.exceptions=clients.flatMap(p=>p.exceptions.map(details=>({mode:p.mode,window:p.label,details})));
  if(report.exceptions.length)report.passed=false;
  fs.mkdirSync(artifact,{recursive:true});fs.writeFileSync(path.join(artifact,'result.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({passed:report.passed,checks:checks.length,result:path.join(artifact,'result.json'),limitations:report.limitations}));
  if(!report.passed)process.exitCode=1;
});
