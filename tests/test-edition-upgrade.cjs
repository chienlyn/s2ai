'use strict';
// Real embedded WebView2/IPC acceptance. Explicit build inputs only; no real user data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const {DatabaseSync} = require('node:sqlite');
const root = path.resolve(__dirname, '..');
const scratch = path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT || path.join(root, '.amp/in'));
const artifacts = path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR || path.join(scratch, 'artifacts/edition-upgrade'));
fs.mkdirSync(scratch, {recursive:true});
fs.mkdirSync(artifacts, {recursive:true});
const result = {passed:false, startedAt:new Date().toISOString(), steps:[], launches:[]};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const hash = file => fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
const normalizedPath = file => path.resolve(file).replace(/^\\\\\?\\/, '');
let running, sourceDb;
async function until(fn, label, timeout=45000) {
  const end = Date.now()+timeout;
  while (Date.now()<end) { const value=await fn(); if(value)return value; await sleep(100); }
  throw Error('Timed out: '+label);
}
function step(name, evidence={}) { result.steps.push({name, ...evidence}); }
function fixture(label) {
  return {
    aiProviders:[], defaultProviderId:null, chatHotkey:'', actionHotkey:'',
    actionItems:[{id:'plain',name:'Plain',enabled:true,prompt:'Explain {{text}}'},
      {id:'pro-action',name:'Pro action',enabled:true,cli:{launcher:'never-run.exe',args:[],future:{nested:[label,{keep:true}]}},future:{keep:19}}],
    promptProfiles:[{id:'plain',name:'Plain',systemPrompt:'',actionIds:['plain']},
      {id:'pro-profile',name:'Pro profile',pi:{launcher:'never-run.js',future:{nested:{label}}},future:{keep:23}}],
    defaultProfileId:'plain', mcpServers:[], obsidian:{enabled:false,future:{keep:29}},
    future:{label,nested:[{unknown:true},17]}, autoCopyChatSelection:false
  };
}
function seedDb(directory, id, wal=false) {
  const db = new DatabaseSync(path.join(directory, 'sessions.db'));
  db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,title TEXT NOT NULL DEFAULT '',profile_id TEXT,model TEXT,source TEXT NOT NULL DEFAULT 'chat',messages TEXT NOT NULL DEFAULT '[]',profile_snapshot TEXT)");
  if(wal)db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  db.prepare('INSERT INTO sessions(id,created_at,updated_at,title,messages,profile_snapshot) VALUES(?,1,1,?,?,?)')
    .run(id, id+' title', JSON.stringify([{role:'user',content:id+' question'},{role:'assistant',content:id+' answer'}]), JSON.stringify(fixture(id).promptProfiles[1]));
  if(!wal)db.close();
  return wal ? db : null;
}
function dbRows(file) {
  const db=new DatabaseSync(file,{readOnly:true});
  try { assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok'); return db.prepare('SELECT id,messages,profile_snapshot FROM sessions ORDER BY id').all().map(row=>({...row})); }
  finally { db.close(); }
}
function protectedFields(actual, expected, normalized=true) {
  function preserved(value, original, field) {
    if(Array.isArray(original)) {
      assert.ok(Array.isArray(value),field+' remains an array');
      assert.equal(value.length,original.length,field+' preserves array length and order');
      original.forEach((item,index)=>preserved(value[index],item,field+'['+index+']'));
    } else if(original !== null && typeof original === 'object') {
      assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value),field+' remains an object');
      for(const key of Object.keys(original)) {
        assert.ok(Object.hasOwn(value,key),field+'.'+key+' remains present');
        preserved(value[key],original[key],field+'.'+key);
      }
    } else {
      assert.equal(value,original,field+' preserves its original value');
    }
  }
  for(const key of ['actionItems','promptProfiles','obsidian','future'])preserved(actual[key],expected[key],key);
  if(normalized)expected.actionItems.forEach((action,index)=>{
    if(!Object.hasOwn(action,'enabled'))assert.equal(actual.actionItems[index].enabled,true,'actionItems['+index+'].enabled defaults to true when omitted');
  });
  if(normalized)expected.promptProfiles.forEach((profile,index)=>{
    if(!Object.hasOwn(profile,'mcpServerIds'))assert.deepEqual(actual.promptProfiles[index].mcpServerIds,[],'promptProfiles['+index+'].mcpServerIds defaults to [] when omitted');
  });
}
async function reservePort() {
  const server=http.createServer(); await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port; await new Promise(resolve=>server.close(resolve)); return port;
}
async function connect(port, launch) {
  const target=await until(async()=>{
    if(running?.error)throw Error(running.error);
    if(running?.child.exitCode!==null || running?.child.signalCode!==null)throw Error('App exited before CDP: '+JSON.stringify(launch));
    try { return (await(await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(1000)})).json()).find(t=>t.url.includes('chat.html')); } catch { return null; }
  },'chat WebView');
  const socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject});
  let sequence=0;const waiting=new Map();
  socket.onmessage=event=>{
    const message=JSON.parse(event.data);
    if(message.method==='Runtime.exceptionThrown')launch.errors.push({type:message.method,details:message.params});
    if(message.method==='Log.entryAdded') {
      launch.logs.push(message.params.entry);
      if(message.params.entry.level==='error')launch.errors.push({type:message.method,details:message.params.entry});
    }
    if(message.method==='Runtime.consoleAPICalled') {
      launch.logs.push(message.params);
      if(message.params.type==='error' || message.params.type==='assert')launch.errors.push({type:message.method,details:message.params});
    }
    const pending=waiting.get(message.id); if(!pending)return;
    waiting.delete(message.id);clearTimeout(pending.timer);
    message.error ? pending.reject(Error(JSON.stringify(message.error))) : pending.resolve(message.result);
  };
  socket.onclose=()=>{for(const pending of waiting.values()){clearTimeout(pending.timer);pending.reject(Error('CDP socket closed'));}waiting.clear();};
  const call=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++sequence;const timer=setTimeout(()=>{waiting.delete(id);reject(Error('CDP timeout '+method));},20000);
    waiting.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));
  });
  const evaluate=async expression=>{
    const response=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if(response.exceptionDetails){launch.errors.push({type:'Runtime.evaluate',details:response.exceptionDetails});throw Error(JSON.stringify(response.exceptionDetails));}
    return response.result.value;
  };
  await call('Runtime.enable');await call('Log.enable');
  return {socket,call,evaluate,ipc:(command,args={})=>evaluate(`window.__TAURI__.core.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`)};
}
async function start(edition, phase) {
  assert.equal(running,undefined,'prior test child has exited');
  const port=await reservePort();
  const launch={edition,phase,port,logs:[],errors:[],stdout:'',stderr:''};result.launches.push(launch);
  const env={...process.env,APPDATA:result.roaming,LOCALAPPDATA:result.local,SELECT2AI_CONTEXT_PORT:'0',TAURI_TEST_HOTKEY:'Control+Shift+F11',
    WEBVIEW2_USER_DATA_FOLDER:result.webview,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`};
  const child=spawn(result.executables[edition].copy,[],{cwd:result.temp,env,stdio:['ignore','pipe','pipe']});
  running={child,port,launch};launch.pid=child.pid;
  child.on('error',error=>{running && (running.error=error.message);launch.errors.push({type:'process',message:error.message});});
  for(const stream of ['stdout','stderr'])child[stream].on('data',chunk=>{launch[stream]=(launch[stream]+chunk.toString('utf8')).slice(-65536);});
  child.on('exit',(code,signal)=>{launch.exit={code,signal};});
  const page=await connect(port,launch);running.page=page;
  await until(()=>page.evaluate('!!window.__TAURI__?.core?.invoke && !!window.Modules?.snapshot'),'chat initialization');
  const storage=await page.ipc('get_storage_info');assert.equal(storage.portable,false);
  assert.equal(path.resolve(storage.dataDirectory),result.data);assert.equal(path.resolve(storage.webviewDirectory),result.webview);
  const modules=await page.ipc('get_modules');assert.equal(modules.edition,edition);assert.equal(modules.modules.find(module=>module.id==='mcp').active,true);assert.ok(modules.modules.filter(module=>module.id!=='mcp').every(module=>!module.active),'fixture must not execute Pro modules');
  launch.modules=modules;return page;
}
async function stop() {
  if(!running)return;
  const current=running;
  // Never tray-exit or kill by name: only the child PID created by this test.
  if(current.child.exitCode===null && current.child.signalCode===null) {
    assert.equal(current.child.kill(),true,'test child kill accepted');
    await until(()=>current.child.exitCode!==null || current.child.signalCode!==null,'test child exit');
  }
  current.page?.socket.close();
  await until(async()=>{try{await fetch(`http://127.0.0.1:${current.port}/json/list`,{signal:AbortSignal.timeout(500)});return false;}catch{return true;}},'WebView CDP endpoint released');
  // Removing only our disposable WebView directory verifies its descendant handles
  // have gone away before launching another edition against the same data root.
  await until(()=>{try{fs.rmSync(result.webview,{recursive:true,force:true,maxRetries:0});return true;}catch(error){if(['EBUSY','EPERM','ENOTEMPTY','EACCES'].includes(error.code))return false;throw error;}},'isolated WebView handles released');
  running=undefined;
  assert.deepEqual(current.launch.errors,[],'CDP/process error events: '+current.launch.phase);
}
async function assertHistory(page, id) {
  assert.deepEqual((await page.ipc('list_sessions')).map(row=>row.id),[id]);
  const session=await page.ipc('get_session',{id});assert.equal(session.messages.length,2);
  assert.equal(session.messages[1].content,id+' answer');
  assert.deepEqual(dbRows(path.join(result.data,'sessions.db')).map(row=>row.id),[id]);
}
function assertSummary(summary, source) {
  assert.equal(normalizedPath(summary.sourceDirectory),source);
  assert.equal(summary.mode,'replace-present-files');assert.equal(summary.missingDatabaseBehavior,'preserve-current');
  assert.deepEqual(summary.files.map(file=>[file.name,file.kind,file.sourcePresent,file.action]),[
    ['config.json','config',true,'replace'],['sessions.db','sqlite',true,'replace'],['obsidian-writes.sqlite','sqlite',false,'preserve-current']
  ]);
  assert.ok(summary.files[0].bytes>0);assert.ok(summary.files[1].bytes>0);assert.equal(summary.files[2].bytes,0);
  assert.equal(normalizedPath(summary.config.sourcePath),path.join(source,'config.json'));
  assert.equal(summary.config.sourceKind,'folder');assert.equal(summary.config.actionCount,2);assert.equal(summary.config.profileCount,2);
  assert.equal(summary.config.enabledActions,2);assert.equal(summary.config.mcpCount,0);assert.equal(summary.config.obsidianEnabled,false);
  assert.ok(Array.isArray(summary.notes) && summary.notes.length>=4);
  for(const name of ['modules.json','license.json','module-license.json'])assert.ok(summary.excluded.includes(name),name+' explicitly excluded');
}
(async()=>{
  const inputs={core:process.env.TAURI_TEST_CORE_EXE,pro:process.env.TAURI_TEST_PRO_EXE};
  for(const [edition,file] of Object.entries(inputs))assert.ok(file && fs.statSync(path.resolve(file)).isFile(),`TAURI_TEST_${edition.toUpperCase()}_EXE must explicitly identify a freshly built executable`);
  result.temp=fs.mkdtempSync(path.join(scratch,'edition-upgrade-'));
  result.roaming=path.join(result.temp,'roaming');result.local=path.join(result.temp,'local');
  result.data=path.join(result.roaming,'Select2AI');result.webview=path.join(result.temp,'webview');
  for(const directory of [result.data,result.local])fs.mkdirSync(directory,{recursive:true});
  result.executables={};
  for(const [edition,file] of Object.entries(inputs)) {
    const directory=path.join(result.temp,'bin',edition);fs.mkdirSync(directory,{recursive:true});
    const copy=path.join(directory,'Select2AI.exe');fs.copyFileSync(path.resolve(file),copy);
    result.executables[edition]={source:path.resolve(file),copy,sha256:hash(copy)};
  }
  const original=fixture('original');const configPath=path.join(result.data,'config.json');
  const raw=JSON.stringify(original,null,2)+'\n';fs.writeFileSync(configPath,raw);seedDb(result.data,'original-history');
  const moduleIds=['mcp','local-agents','hermes','obsidian','ocr'];
  fs.writeFileSync(path.join(result.data,'modules.json'),JSON.stringify({schemaVersion:1,enabled:Object.fromEntries(moduleIds.map(id=>[id,false]))}));
  fs.writeFileSync(path.join(result.data,'license.json'),'original legacy license sentinel');
  const identityFiles=['modules.json','license.json','module-license.json'];
  const identity=()=>Object.fromEntries(identityFiles.map(file=>[file,hash(path.join(result.data,file))]));
  const beforeIdentity=identity();
  let page=await start('core','initial-core');protectedFields(await page.ipc('get_config'),original);await assertHistory(page,'original-history');
  assert.equal(fs.readFileSync(configPath,'utf8'),raw);assert.equal(fs.existsSync(path.join(result.data,'pro-upgrade-backup-v1.json')),false);
  await stop();step('core reads original raw config and SQLite history');
  page=await start('pro','first-pro');protectedFields(await page.ipc('get_config'),original);await assertHistory(page,'original-history');
  const markerPath=path.join(result.data,'pro-upgrade-backup-v1.json');const marker=readJSON(markerPath);
  assert.equal(marker.schemaVersion,1);assert.match(marker.backup,/^before-pro-[0-9]+-[0-9]+$/);
  const backup=path.join(result.data,'backups',marker.backup);const manifest=readJSON(path.join(backup,'manifest.json'));
  assert.equal(manifest.schemaVersion,1);for(const file of ['config.json','sessions.db','modules.json','license.json'])assert.ok(manifest.files.includes(file));
  assert.equal(fs.readFileSync(path.join(backup,'config.json'),'utf8'),raw);
  assert.equal(fs.readFileSync(configPath,'utf8'),raw);assert.deepEqual(dbRows(path.join(backup,'sessions.db')),dbRows(path.join(result.data,'sessions.db')));
  const markerHash=hash(markerPath);await stop();step('first Pro start creates raw config and SQLite backup',{marker,backup});
  page=await start('core','core-save');
  // A Core-only draft intentionally omits hidden Pro records, as its UI does.
  await page.ipc('save_config',{config:{autoCopyChatSelection:true,actionItems:[original.actionItems[0]],promptProfiles:[original.promptProfiles[0]]}});
  const saved=readJSON(configPath);protectedFields(saved,original,false);assert.equal(saved.autoCopyChatSelection,true);
  await assertHistory(page,'original-history');await stop();step('Core ordinary save retains complete hidden Pro records');
  page=await start('pro','second-pro');protectedFields(await page.ipc('get_config'),saved);await assertHistory(page,'original-history');
  assert.deepEqual(readJSON(configPath),saved);assert.equal(hash(markerPath),markerHash,'upgrade backup is not recreated');assert.deepEqual(identity(),beforeIdentity);
  step('Pro rereads Core save and same history without repeating upgrade backup');
  result.source=fs.mkdtempSync(path.join(scratch,'edition-import-source-'));
  const imported=fixture('imported-WAL');const importedRaw='\uFEFF'+JSON.stringify(imported,null,2)+'\n';
  fs.writeFileSync(path.join(result.source,'config.json'),importedRaw);
  sourceDb=seedDb(result.source,'imported-history',true);
  assert.ok(fs.statSync(path.join(result.source,'sessions.db-wal')).size>0,'committed source record remains in open WAL');
  for(const file of ['license.json','module-license.json'])fs.writeFileSync(path.join(result.source,file),JSON.stringify({maliciousSource:true,modules:moduleIds,signature:'not-a-license'}));
  fs.writeFileSync(path.join(result.source,'modules.json'),JSON.stringify({schemaVersion:1,enabled:Object.fromEntries(moduleIds.map(id=>[id,true]))}));
  const activeConfig=fs.readFileSync(configPath,'utf8');const activeHistory=await page.ipc('get_session',{id:'original-history'});
  const activeModules=await page.ipc('get_modules');
  // Also exercise preserve-current for a missing optional database.
  const optionalPath=path.join(result.data,'obsidian-writes.sqlite');
  if(!fs.existsSync(optionalPath)){const db=new DatabaseSync(optionalPath);db.exec('CREATE TABLE edition_fixture(value TEXT); INSERT INTO edition_fixture VALUES(\'keep-current\')');db.close();}
  const optionalHash=hash(optionalPath);
  const inspected=await page.ipc('inspect_data_import',{folder:result.source});assertSummary(inspected,result.source);
  assert.equal(fs.readFileSync(configPath,'utf8'),activeConfig);assert.deepEqual(await page.ipc('get_session',{id:'original-history'}),activeHistory);
  assert.equal(fs.existsSync(path.join(result.data,'data-import-pending.json')),false);
  const receipt=await page.ipc('stage_data_import',{folder:result.source});assertSummary(receipt.summary,result.source);
  assert.equal(receipt.restartRequired,true);assert.match(receipt.id,/^[0-9]+-[0-9]+-[0-9]+$/);
  const stagePath=path.join(result.data,'data-import-staging',receipt.id);assert.equal(normalizedPath(receipt.stagePath),stagePath);
  assert.deepEqual(readJSON(path.join(result.data,'data-import-pending.json')),{schemaVersion:1,id:receipt.id});
  assert.deepEqual(readJSON(path.join(stagePath,'manifest.json')).files.map(entry=>entry.name),['config.json','sessions.db']);
  assert.equal(fs.readFileSync(path.join(stagePath,'config.json'),'utf8'),importedRaw);
  assert.deepEqual(dbRows(path.join(stagePath,'sessions.db')).map(row=>row.id),['imported-history'],'staged SQLite snapshot includes open committed WAL');
  assert.equal(fs.readFileSync(configPath,'utf8'),activeConfig);protectedFields(await page.ipc('get_config'),saved);
  await assertHistory(page,'original-history');assert.deepEqual(await page.ipc('get_session',{id:'original-history'}),activeHistory);
  assert.deepEqual(await page.ipc('get_modules'),activeModules);assert.deepEqual(identity(),beforeIdentity);assert.equal(hash(optionalPath),optionalHash);
  result.import={inspected,receipt};step('inspect/stage captures committed open WAL without changing active settings/history/license/modules');
  sourceDb.close();sourceDb=undefined;await stop();
  page=await start('pro','apply-pending');
  protectedFields(await page.ipc('get_config'),imported);await assertHistory(page,'imported-history');
  const checked=await page.ipc('prepare_message_action',{profileId:'plain',actionId:'plain',selectedText:'BOM configuration backend check'});
  assert.equal(checked.actionContext.actionId,'plain','BOM config is loaded by the backend, not only returned raw to UI');
  assert.equal(fs.readFileSync(configPath,'utf8'),importedRaw,'import retains exact raw config including unknown nested data');
  assert.equal(fs.existsSync(path.join(result.data,'data-import-pending.json')),false);
  assert.equal(hash(optionalPath),optionalHash,'missing optional database preserves current file');assert.deepEqual(identity(),beforeIdentity);
  const modules=await page.ipc('get_modules');assert.deepEqual(modules.license,activeModules.license);assert.deepEqual(modules.modules,activeModules.modules);
  assert.equal(hash(markerPath),markerHash);
  const journal=fs.readFileSync(path.join(stagePath,'journal.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(journal,[{event:'begin'},{event:'replacing',name:'config.json'},{event:'replacing',name:'sessions.db'},{event:'committed'}]);
  const transactionBackup=path.join(stagePath,'backup');
  assert.equal(fs.readFileSync(path.join(transactionBackup,'originals/config.json'),'utf8'),activeConfig);
  assert.deepEqual(dbRows(path.join(transactionBackup,'sqlite-snapshots/sessions.db')).map(row=>row.id),['original-history']);
  const originalManifest=readJSON(path.join(transactionBackup,'manifest.json'));
  assert.equal(originalManifest.schemaVersion,1);assert.ok(originalManifest.files.some(entry=>entry.name==='sessions.db' && entry.fingerprint));
  for(const entry of originalManifest.files)if(entry.fingerprint)assert.equal(hash(path.join(transactionBackup,'originals',entry.name)),entry.fingerprint.sha256);
  assert.equal(fs.readFileSync(path.join(result.source,'config.json'),'utf8'),importedRaw,'source config remains unchanged');
  assert.deepEqual(dbRows(path.join(result.source,'sessions.db')).map(row=>row.id),['imported-history']);
  const screenshot=await page.call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(artifacts,'imported-history.png'),Buffer.from(screenshot.data,'base64'));
  await stop();step('restart commits pending import, preserves unknown raw config, excludes hostile license/modules and retains transaction backup',{journal,transactionBackup});
  result.passed=true;
})().catch(error=>{result.error={message:error.message,stack:error.stack};process.exitCode=1;console.error(error);}).finally(async()=>{
  if(sourceDb){try{sourceDb.close();}catch(error){result.cleanupError=error.message;result.passed=false;process.exitCode=1;}}
  try{await stop();}catch(error){result.cleanupError=error.stack;result.passed=false;process.exitCode=1;console.error(error);}
  result.finishedAt=new Date().toISOString();fs.writeFileSync(path.join(artifacts,'result.json'),JSON.stringify(result,null,2)+'\n');
  console.log((result.passed?'PASS':'FAIL')+' edition upgrade/import: '+path.join(artifacts,'result.json'));
});
