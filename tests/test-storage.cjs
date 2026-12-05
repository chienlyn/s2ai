// Real Windows EXE storage acceptance; disposable data, no models or live services.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {spawn, execFileSync} = require('node:child_process');
const {DatabaseSync} = require('node:sqlite');
const root = path.resolve(__dirname, '..');
const scratch = path.join(root, '.amp/in');
const artifacts = path.join(scratch, 'artifacts', require('../package.json').package.version + '-storage');
fs.mkdirSync(artifacts, {recursive:true});
const temp = fs.mkdtempSync(path.join(scratch, 'storage-'));
const pkg = path.join(temp, 'package');
const roaming = path.join(temp, 'roaming');
const local = path.join(temp, 'local');
const portableData = path.join(pkg, 'data/Select2AI');
const normalData = path.join(roaming, 'Select2AI');
const exe = path.join(pkg, 'Select2AI.exe');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let child, page;
async function until(fn, description) {
  for (let i=0;i<200;i++) { const value=await fn(); if(value)return value; await sleep(100); }
  throw new Error('Timed out: '+description);
}
function seed(directory, mode) {
  fs.mkdirSync(directory, {recursive:true});
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify({
    aiProviders:mode==='normal'?[{id:'normal-provider',name:'Normal endpoint',baseUrl:'https://normal.example/v1',apiKey:'fixture-key',model:'normal-model'}]:[],
    mcpServers:[],promptProfiles:[{id:mode,name:mode}],actionItems:[],chatHotkey:'',actionHotkey:'',autoCopyChatSelection:true,future:{mode}
  }));
  const db = new DatabaseSync(path.join(directory, 'sessions.db'));
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,title TEXT NOT NULL DEFAULT '',profile_id TEXT,model TEXT,source TEXT NOT NULL DEFAULT 'chat',messages TEXT NOT NULL DEFAULT '[]')`);
  db.prepare('INSERT INTO sessions(id,created_at,updated_at,title,messages) VALUES(?,1,1,?,?)')
    .run(mode+'-session', mode, JSON.stringify([{role:'user',content:mode}]));
  db.close();
}
function manifest(directory) {
  return Object.fromEntries(fs.readdirSync(directory,{recursive:true,withFileTypes:true})
    .filter(entry=>entry.isFile()).map(entry=>{
      const file=path.join(entry.parentPath,entry.name);
      return [path.relative(directory,file),crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
    }).sort(([a],[b])=>a.localeCompare(b)));
}
async function connect(port) {
  const target=await until(async()=>{
    try{return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t=>t.url.includes('chat.html'));}
    catch{return null;}
  },'chat WebView');
  const ws=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject;});
  let next=0;const waiting=new Map();
  ws.onmessage=event=>{
    const message=JSON.parse(event.data), pending=waiting.get(message.id);
    if(!pending)return;
    waiting.delete(message.id);clearTimeout(pending.timer);
    if(message.error || message.result?.exceptionDetails)pending.reject(new Error(JSON.stringify(message)));
    else pending.resolve(message.result);
  };
  const call=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++next,timer=setTimeout(()=>{waiting.delete(id);reject(new Error(method+' timeout'));},10000);
    waiting.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}));
  });
  return {call,close:()=>ws.close(),
    evaluate:async expression=>(await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true})).result?.value,
    screenshot:async name=>fs.writeFileSync(path.join(artifacts,name+'.png'),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).data,'base64'))};
}
function powershell(script) {
  const source = `[Console]::OutputEncoding=[Text.Encoding]::UTF8;$ProgressPreference='SilentlyContinue';` + script;
  return execFileSync('powershell.exe',['-NoProfile','-EncodedCommand',Buffer.from(source,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true}).trim();
}
async function stop() {
  execFileSync('powershell.exe',['-NoProfile','-File',path.join(__dirname,'test-native-access.ps1'),'-ProcessId',String(child.pid),'-Operation','Menu','-MenuIndex','2'],{windowsHide:true});
  await until(()=>child.exitCode!==null,'tray Exit');
  page.close();page=null;child=null;
}
async function run(mode) {
  const reservation=http.createServer();
  await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
  const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
  const env={...process.env,APPDATA:roaming,LOCALAPPDATA:local,SELECT2AI_CONTEXT_PORT:'0',TAURI_TEST_HOTKEY:'Control+Shift+F11',
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`};
  delete env.WEBVIEW2_USER_DATA_FOLDER;
  // CWD deliberately differs from the executable directory.
  child=spawn(exe,[],{cwd:root,env,stdio:'ignore'});
  page=await connect(port);
  await until(()=>page.evaluate('typeof showSettings === "function"'),'chat scripts ready');
  const storage=await page.evaluate(`window.__TAURI__.core.invoke('get_storage_info')`);
  assert.equal(storage.portable,mode==='portable');
  assert.equal(path.resolve(storage.dataDirectory),mode==='portable'?portableData:normalData);
  assert.equal(path.resolve(storage.webviewDirectory),mode==='portable'?path.join(pkg,'data/webview'):path.join(local,'com.select2ai.app'));
  assert.deepEqual(await page.evaluate(`window.__TAURI__.core.invoke('get_config').then(c=>c.promptProfiles.map(p=>p.id))`),[mode]);
  assert.deepEqual(await page.evaluate(`window.__TAURI__.core.invoke('list_sessions').then(rows=>rows.map(r=>r.id))`),[mode+'-session']);
  // Discovery must still use real roaming npm, even in portable mode.
  const defaults=await page.evaluate(`window.__TAURI__.core.invoke('get_backend_defaults')`);
  assert.equal(path.resolve(defaults.pi.launcher),path.join(roaming,'npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'));
  await page.evaluate(`window.__TAURI__.core.invoke('get_config').then(config=>{config.autoCopyChatSelection=true;return window.__TAURI__.core.invoke('save_config',{config})})`);
  await page.evaluate('showSettings()');
  await until(()=>page.evaluate('!!document.querySelector("#settings-frame").contentWindow.document.querySelector("#storage-mode")'),'settings frame loaded');
  const settings=expression=>page.evaluate(`document.querySelector('#settings-frame').contentWindow.eval(${JSON.stringify(expression)})`);
  await until(()=>settings(`document.querySelector('#storage-mode').textContent==='当前模式：${mode==='portable'?'便携模式':'普通模式'}'`),'settings mode');
  await settings(`setTab('general');document.querySelector('#content').scrollTop=0`);
  assert.equal(await settings(`document.querySelector('#storage-data').textContent`),storage.dataDirectory);
  assert.equal(await settings(`document.querySelector('#storage-webview').textContent`),storage.webviewDirectory);
  assert.equal(await settings(`document.querySelector('#open-data').disabled`),false);
  await page.call('Emulation.setDeviceMetricsOverride',{width:700,height:760,deviceScaleFactor:1,mobile:false});
  await sleep(150);
  await page.screenshot('storage-'+mode);
  if(mode==='portable') {
    await page.call('Emulation.setDeviceMetricsOverride',{width:390,height:700,deviceScaleFactor:1,mobile:false});
    await sleep(200);await page.screenshot('storage-portable-narrow');
    assert.equal(await settings('document.documentElement.scrollWidth<=innerWidth'),true,'narrow settings must not overflow horizontally');
    assert.equal(await settings(`(()=>{const c=document.querySelector('#content');c.scrollTop=c.scrollHeight;const r=document.querySelector('#auto-copy-action').getBoundingClientRect(),v=c.getBoundingClientRect();return c.scrollTop>0&&r.top>=v.top&&r.bottom<=v.bottom})()`),true,'existing lower settings remain reachable by scrolling');
    await settings(`document.querySelector('#content').scrollTop=0`);
    const hint=await page.evaluate(`invoke('config_migration_hint')`);
    assert.equal(hint.currentExists,true);
    assert.equal(hint.currentSummary.providers.length,0);
    assert.equal(hint.normalSummary.providers.length,1,'Missing endpoints are detected in the normal config');
    assert.equal(await settings(`document.querySelector('#migration-hint').hidden`),false,'Settings offers the normal config without importing');
    await settings(`document.querySelector('#migration-folder').value=${JSON.stringify(normalData)};checkMigration()`);
    assert.match(await settings(`document.querySelector('#migration-summary').textContent`),/Profile：1 个/);
    await page.call('Emulation.setDeviceMetricsOverride',{width:700,height:760,deviceScaleFactor:1,mobile:false});
    await settings(`document.querySelector('#migration-summary').scrollIntoView({block:'center'})`);
    await sleep(120);await page.screenshot('storage-portable-import');
    await settings('window.confirm=()=>false;applyMigration()');
    assert.deepEqual(await page.evaluate(`invoke('get_config').then(c=>c.promptProfiles.map(p=>p.id))`),['portable'],'Cancelled import keeps current settings');
    await settings('window.confirm=()=>true;applyMigration()');
    assert.deepEqual(await page.evaluate(`invoke('get_config').then(c=>c.promptProfiles.map(p=>p.id))`),['normal'],'Confirmed import replaces settings');
    const imported=await page.evaluate(`invoke('get_config')`);
    assert.equal(imported.aiProviders.length,1,'AI endpoints are imported');
    assert.equal(imported.aiProviders[0].id,'normal-provider');
    assert.equal(imported.aiProviders[0].baseUrl,'https://normal.example/v1');
    assert.equal(imported.aiProviders[0].model,'normal-model');
    assert.equal(imported.defaultProviderId,null,'Missing optional fields keep their parsed defaults');
    assert.equal(await settings(`cfg.aiProviders[0].id`),'normal-provider','Imported endpoint is visible in the settings draft');
    assert.equal(fs.readdirSync(portableData).filter(name=>name.startsWith('config.backup-')).length,1,'Import backs up the previous portable config');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(normalData,'config.json'),'utf8')).future,{mode:'normal'},'Import source is not modified');
    assert.deepEqual(await page.evaluate(`invoke('list_sessions').then(rows=>rows.map(r=>r.id))`),[mode+'-session'],'Import does not copy chat history');
  }
  await settings(`document.querySelector('#open-data').click()`);
  const opened=powershell(`$shell=New-Object -ComObject Shell.Application;for($i=0;$i -lt 50;$i++){$found=@($shell.Windows()|Where-Object {$_.Document.Folder.Self.Path -eq '${storage.dataDirectory.replaceAll("'","''")}'});if($found.Count){$found|ForEach-Object {$_.Quit()};'opened';break};Start-Sleep -Milliseconds 100}`);
  assert.equal(opened,'opened','actual folder action opens the resolved directory');
  await stop();
  assert.equal(JSON.parse(fs.readFileSync(path.join(storage.dataDirectory,'config.json'),'utf8')).autoCopyChatSelection,true);
  assert.ok(fs.existsSync(storage.webviewDirectory));
  return storage;
}
async function inheritPrevious() {
  const inheritedPackage=path.join(temp,'inherited-package');
  fs.mkdirSync(inheritedPackage,{recursive:true});
  fs.copyFileSync(exe,path.join(inheritedPackage,'Select2AI.exe'));
  fs.writeFileSync(path.join(inheritedPackage,'portable.ini'),'[portable]\n');
  const reservation=http.createServer();
  await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
  const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
  const env={...process.env,APPDATA:roaming,LOCALAPPDATA:local,SELECT2AI_CONTEXT_PORT:'0',TAURI_TEST_HOTKEY:'Control+Shift+F11',
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`};
  delete env.WEBVIEW2_USER_DATA_FOLDER;
  child=spawn(path.join(inheritedPackage,'Select2AI.exe'),[],{cwd:inheritedPackage,env,stdio:'ignore'});
  page=await connect(port);
  await until(()=>page.evaluate('typeof showSettings === "function"'),'inherited chat scripts ready');
  const storage=await page.evaluate(`invoke('get_storage_info')`);
  assert.equal(path.resolve(storage.dataDirectory),path.join(inheritedPackage,'data/Select2AI'),'new package uses its own data directory');
  const config=await page.evaluate(`invoke('get_config')`);
  assert.equal(config.aiProviders.length,1,'first run inherits previous AI endpoints');
  assert.equal(config.aiProviders[0].id,'normal-provider');
  assert.deepEqual(config.promptProfiles.map(p=>p.id),['normal'],'first run inherits previous settings');
  assert.ok(fs.existsSync(path.join(storage.dataDirectory,'config.json')));
  await stop();
  return storage;
}
async function rejectUnwritableRoot() {
  fs.renameSync(portableData,path.join(temp,'saved-portable-data'));
  fs.writeFileSync(portableData,'not a directory');
  const env={...process.env,APPDATA:roaming,LOCALAPPDATA:local,SELECT2AI_CONTEXT_PORT:'0',TAURI_TEST_HOTKEY:'Control+Shift+F11'};
  delete env.WEBVIEW2_USER_DATA_FOLDER;
  child=spawn(exe,[],{cwd:root,env,stdio:['ignore','pipe','pipe']});
  const processOutput={stdout:'',stderr:'',error:null};
  for(const stream of ['stdout','stderr'])child[stream].on('data',chunk=>{
    processOutput[stream]=(processOutput[stream]+chunk.toString('utf8')).slice(-32768);
  });
  child.on('error',error=>{processOutput.error=error.message;});
  const diagnostic={pid:child.pid,processOutput};
  try {
    diagnostic.dialog=JSON.parse(powershell(`
      Add-Type -AssemblyName UIAutomationClient;Add-Type -AssemblyName UIAutomationTypes
      Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class StorageDialog {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc callback, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static string Text(IntPtr h) {
    var text = new StringBuilder(32768); GetWindowText(h, text, text.Capacity); return text.ToString();
  }
  public static IntPtr[] Windows(uint pid) {
    var result = new List<IntPtr>();
    EnumWindows((h, l) => { uint owner; GetWindowThreadProcessId(h, out owner); if(owner == pid) result.Add(h); return true; }, IntPtr.Zero);
    return result.ToArray();
  }
  public static string ChildText(IntPtr h) {
    var result = new List<string>();
    EnumChildWindows(h, (c, l) => { var text = Text(c); if(text.Length > 0) result.Add(text); return true; }, IntPtr.Zero);
    return String.Join("\\n", result);
  }
}
'@
      $result=@{title='';nativeText='';axText='';text='';windows=@();axErrors=@();closed=$false}
      $condition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty,${child.pid})
      $dialogHandle=[IntPtr]::Zero
      for($i=0;$i -lt 100;$i++){
        $handles=@([StorageDialog]::Windows(${child.pid}))
        $result.windows=@($handles|ForEach-Object {@{handle=$_.ToInt64();title=[StorageDialog]::Text($_)}})
        # Do not select FindFirst: hidden diagnostic/host windows can precede the MessageBox.
        foreach($handle in $handles){
          $title=[StorageDialog]::Text($handle)
          if(($title -replace '\\s','') -ne 'Select2AI启动失败'){continue}
          $dialogHandle=$handle;$result.title=$title
          $result.nativeText=[StorageDialog]::ChildText($handle)
        }
        try {
          $windows=[System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,$condition)
          for($w=0;$w -lt $windows.Count;$w++){
            $window=$windows.Item($w)
            if(($window.Current.Name -replace '\\s','') -ne 'Select2AI启动失败'){continue}
            $dialogHandle=[IntPtr]$window.Current.NativeWindowHandle;$result.title=$window.Current.Name
            $found=$window.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
            $result.axText=(@(for($j=0;$j -lt $found.Count;$j++){$found.Item($j).Current.Name}) -join ' ')
          }
        } catch {$result.axErrors=@(($result.axErrors + $_.Exception.Message)|Select-Object -Last 3)}
        $result.text=$result.nativeText+' '+$result.axText
        if($result.text -match '无法写入数据目录' -and $result.text -match '未切换到其他数据目录'){break}
        Start-Sleep -Milliseconds 100
      }
      if($dialogHandle -ne [IntPtr]::Zero){
        $result.closed=[StorageDialog]::PostMessage($dialogHandle,0x10,[IntPtr]::Zero,[IntPtr]::Zero)
      }
      $result|ConvertTo-Json -Depth 6 -Compress
    `));
    const text=diagnostic.dialog.text;
    assert.match(text,/无法写入数据目录/,'unusable portable root shows a native startup error; see startup-failure.json');
    assert.match(text,/未切换到其他数据目录/,'failure explains no fallback');
    await until(()=>child.exitCode!==null,'startup failure exits');
  } finally {
    diagnostic.exitCode=child.exitCode;
    diagnostic.signalCode=child.signalCode;
    fs.writeFileSync(path.join(artifacts,'startup-failure.json'),JSON.stringify(diagnostic,null,2));
  }
  child=null;
}
(async()=>{
  fs.mkdirSync(pkg,{recursive:true});
  fs.copyFileSync(process.env.TAURI_TEST_EXE || path.join(root,'src-tauri/target/release/select2ai-tauri.exe'),exe);
  seed(normalData,'normal');seed(portableData,'portable');
  const launcher=path.join(roaming,'npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
  fs.mkdirSync(path.dirname(launcher),{recursive:true});fs.writeFileSync(launcher,'// discovery only; never executed');
  const portableBefore=manifest(portableData);
  const normal=await run('normal');
  assert.deepEqual(manifest(portableData),portableBefore,'normal EXE leaves existing portable data untouched');
  assert.ok(!fs.existsSync(path.join(pkg,'data/webview')),'normal EXE must not initialize the portable browser profile');
  const normalAfter=manifest(normalData);
  const normalBrowser=manifest(normal.webviewDirectory);
  fs.writeFileSync(path.join(pkg,'portable.ini'),'[portable]\n');
  const portable=await run('portable');
  assert.deepEqual(manifest(normalData),normalAfter,'portable EXE leaves roaming data untouched');
  assert.deepEqual(manifest(normal.webviewDirectory),normalBrowser,'portable EXE leaves normal WebView2 profile untouched');
  const portableManifest=manifest(portableData);
  const inherited=await inheritPrevious();
  await rejectUnwritableRoot();
  assert.deepEqual(manifest(normalData),normalAfter,'startup failure must not fall back to roaming storage');
  const report={passed:true,normal,portable,inherited,normalManifest:normalAfter,portableManifest,folderOpenPassed:true,npmDiscoveryPreserved:true,unwritableRootRejected:true};
  fs.writeFileSync(path.join(artifacts,'acceptance.json'),JSON.stringify(report,null,2));
  console.log('PASS: same EXE / marker selection, automatic first-run config inheritance, legacy data retained, mutual non-writes, browser isolation, explicit settings import with backup, real folder open, settings wide/narrow and native npm discovery.');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  if(page)page.close();
  if(child){child.kill();await sleep(3000);}
  await fs.promises.rm(temp,{recursive:true,force:true,maxRetries:20,retryDelay:500});
});
