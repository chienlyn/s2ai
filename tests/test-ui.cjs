// Real Windows Tauri/WebView2 + local SSE fixture; never reads live app data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const scratch = path.join(root, '.amp', 'in');
const artifacts = path.join(scratch, 'artifacts', require('../package.json').package.version + '-ui');
fs.mkdirSync(artifacts, { recursive: true });
const profile = fs.mkdtempSync(path.join(scratch, 'parity-'));
const appDir = path.join(profile, 'Select2AI');
fs.mkdirSync(appDir);
const shortcutDisabled = process.env.TAURI_TEST_DISABLE_HOTKEY === '1';
const answer = '# 阅读视图验证\n\n**重点**与*说明*，包含 `inline code`。\n\n- 中文列表\n- English item\n\n| 项目 | 结果 |\n| --- | --- |\n| Markdown | 正常 |\n\n```js\nconst value = "<safe>";\n```\n\n```mermaid\ngraph LR\n A[选区] --> B[回答]\n```';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, description, timeoutMs) {
  const limit = Math.max(1, Math.ceil((timeoutMs == null ? 15000 : timeoutMs) / 100));
  for (let i = 0; i < limit; i++) { const result = await fn(); if (result) return result; await sleep(100); }
  throw new Error('Timed out: ' + description);
}
async function checkIconControls(page, expected, inputName) {
  const { nodes } = await page.call('Accessibility.getFullAXTree');
  const names = nodes.filter(n => !n.ignored && n.role?.value === 'button').map(n => n.name?.value);
  for (const name of Object.values(expected)) assert.ok(names.includes(name), 'accessible icon button: ' + name);
  const input = nodes.find(n => !n.ignored && n.role?.value === 'textbox' && n.name?.value === inputName);
  assert.ok(input?.description?.value.includes('Shift+Enter'), 'blank input retains accessible keyboard hint');
  assert.equal(await page.evaluate('document.querySelector("#inp").placeholder'), '');
  for (const [id, name] of Object.entries(expected)) {
    assert.deepEqual(await page.evaluate(`(() => {const b=document.getElementById(${JSON.stringify(id)});return {text:b.textContent.trim(),title:b.title}})()`), {text:'',title:name});
  }
}
async function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const events = [];
  const waiting = new Map();
  ws.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (['Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Runtime.executionContextCreated'].includes(msg.method)) { events.push(msg); if (events.length > 100) events.shift(); }
    if (!waiting.has(msg.id)) return;
    const { resolve, reject, timer } = waiting.get(msg.id);
    waiting.delete(msg.id); clearTimeout(timer);
    if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result);
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => { waiting.delete(key); reject(new Error(method + ' timeout at ' + target.url + ': ' + (params.expression || ''))); }, 20000);
    waiting.set(key, { resolve, reject, timer });
    ws.send(JSON.stringify({ id: key, method, params }));
  });
  return {
    call, events, close: () => ws.close(),
    async evaluate(expression) {
      const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result.value;
    },
    async screenshot(name) {
      const r = await call('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(artifacts, name + '.png'), Buffer.from(r.data, 'base64'));
    }
  };
}
let child;
let hotkeyOwner;
let hermesFixture;
let browserChild, browserPage;
let requestCount = 0;
let finishFirstStream;
const firstStreamGate = new Promise(resolve => { finishFirstStream = resolve; });
let finishActionStream;
const actionStreamGate = new Promise(resolve => { finishActionStream = resolve; });
const requests = [];
const mcpCalls = [];
const followAnswer = '# 追问回答\n\nSecond answer, not the first.\n\n' + answer;
const clients = [];
function nativeTray(operation, menuIndex = -1, screenshot) {
  const args = ['-NoProfile','-File',path.join(__dirname,'test-native-access.ps1'),'-ProcessId',String(child.pid),'-Operation',operation,'-MenuIndex',String(menuIndex)];
  if (operation === 'Hotkey') args.push('-Key',process.env.TAURI_TEST_HOTKEY === 'Control+Shift+F11' ? '122' : '32');
  if (operation === 'ActionHotkey') { args[args.indexOf('ActionHotkey')] = 'Hotkey'; args.push('-Modifier','18','-Key',process.env.TAURI_TEST_ACTION_HOTKEY === 'Control+Alt+Space' ? '32' : '123'); }
  if (operation === 'Drag') args.push('-WindowHandle',String(nativeWindows(child.pid).find(w=>w.title==='Select2AI' && w.visible).handle));
  if (screenshot) args.push('-Screenshot',path.join(artifacts,screenshot+'.png'));
  return JSON.parse(execFileSync('powershell.exe', args, {encoding:'utf8',windowsHide:true}));
}
function nativeWindows(pid) {
  const source = `
    Add-Type -TypeDefinition 'using System;using System.Text;using System.Collections.Generic;using System.Runtime.InteropServices;public class Windows{public delegate bool EnumProc(IntPtr h,IntPtr p);[DllImport("user32.dll")]public static extern bool EnumWindows(EnumProc f,IntPtr p);[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern int GetWindowText(IntPtr h,StringBuilder s,int n);[DllImport("user32.dll")]public static extern IntPtr GetWindowLongPtr(IntPtr h,int index);[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr h);[DllImport("user32.dll")]public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);public class Row{public long handle;public string title;public long style;public bool visible;}public static Row[] ForProcess(uint pid){var rows=new List<Row>();EnumWindows((h,p)=>{uint id;GetWindowThreadProcessId(h,out id);var s=new StringBuilder(256);GetWindowText(h,s,256);if(id==pid&&s.ToString().StartsWith("Select2AI"))rows.Add(new Row{handle=h.ToInt64(),title=s.ToString(),style=GetWindowLongPtr(h,-20).ToInt64(),visible=IsWindowVisible(h)});return true;},IntPtr.Zero);return rows.ToArray();}}'
    @( [Windows]::ForProcess(${pid}) ) | ConvertTo-Json -Compress
  `;
  return JSON.parse(execFileSync('powershell.exe', ['-NoProfile','-EncodedCommand', Buffer.from(source,'utf16le').toString('base64')], {encoding:'utf8',windowsHide:true}));
}
function assertSingleTaskbarEntry() {
  const windows = nativeWindows(child.pid);
  assert.equal(windows.length, 4, 'settings is not a fifth native window');
  assert.equal(windows.some(w => w.title === 'Select2AI Settings'), false);
  // tao uses ITaskbarList.DeleteTab, not WS_EX_TOOLWINDOW. Inspect Explorer's
  // actual buttons, matching native handles so other running versions are ignored.
  const ids = windows.map(w => 'Window: 0x' + w.handle.toString(16));
  const source = `
    Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes
    $condition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty,'Shell_TrayWnd')
    $tray=[System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children,$condition)
    if(!$tray){throw 'Explorer taskbar unavailable'}
    $ids=@(${ids.map(id => "'" + id + "'").join(',')})
    $buttons=@($tray.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition) | Where-Object {$ids -contains $_.Current.AutomationId} | ForEach-Object {@{id=$_.Current.AutomationId;name=$_.Current.Name}})
    ConvertTo-Json -InputObject $buttons -Compress
  `;
  const buttons = JSON.parse(execFileSync('powershell.exe', ['-NoProfile','-EncodedCommand', Buffer.from(source,'utf16le').toString('base64')], {encoding:'utf8',windowsHide:true}));
  fs.writeFileSync(path.join(artifacts, 'parity-taskbar-windows.json'), JSON.stringify({windows, buttons}, null, 2));
  assert.equal(buttons.length, 1, 'Explorer displays only one app taskbar button');
  assert.equal(buttons[0].id, 'Window: 0x' + windows.find(w => w.title === 'Select2AI Chat').handle.toString(16));
  assert.match(buttons[0].name, /- 1 running window$/, 'group contains chat only, not hidden auxiliary entries');
}
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/context-fixture') {
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
    res.end('<!doctype html><title>Context parity fixture</title><p>Before: the copper bridge.</p><p><span id="selected">RiverlightChrome选区</span> is a tram stop, not a company.</p><p>After: the river district.</p>'); return;
  }
  if (req.method === 'GET') { res.writeHead(204); res.end(); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.url.startsWith('/mcp')) {
    const rpc=JSON.parse(body); mcpCalls.push({path:req.url,...rpc});
    if (!rpc.id) {res.writeHead(202);res.end();return;}
    res.writeHead(200, {'Content-Type':'application/json','mcp-session-id':'fixture-session'});
    let result;
    if (rpc.method==='initialize') result={protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};
    if (rpc.method==='tools/list') result={tools:[{name:'calculate',description:'Add two numbers',inputSchema:{type:'object',properties:{a:{type:'number'},b:{type:'number'}},required:['a','b']}}]};
    if (rpc.method==='tools/list' && req.url==='/mcp-corpus') result={tools:[{name:'search',description:'Read-only bilingual corpus search',inputSchema:{type:'object',properties:{term:{type:'string'},include_perplexity:{type:'boolean'}},required:['term']}}]};
    if (rpc.method==='tools/call') {
      await sleep(350);
      assert.equal(req.headers['mcp-session-id'],'fixture-session');
      if(req.url==='/mcp-corpus') {
        const {term,include_perplexity}=rpc.params.arguments;
        assert.equal(rpc.params.name,'search'); assert.equal(include_perplexity,false);
        if(term.includes('retrieval-rpc-fail')){res.end(JSON.stringify({jsonrpc:'2.0',id:rpc.id,error:{code:-32000,message:'retrieval fixture offline'}}));return;}
        const payload=term.includes('retrieval-empty')?{success:false,priority:'NONE',hit_count:0,results:[]}:
          term.includes('retrieval-app-fail')?{success:false,error:'invalid corpus',hit_count:0,results:[]}:
          {success:true,hit_count:1,results:[{file:'corpus.md',line:27,match:term,translation:'investment merits'}]};
        result={isError:term.includes('retrieval-tool-fail'),content:[{type:'text',text:JSON.stringify(payload)}]};
        res.end(JSON.stringify({jsonrpc:'2.0',id:rpc.id,result}));return;
      }
      if(rpc.params.arguments.a===-1){res.end(JSON.stringify({jsonrpc:'2.0',id:rpc.id,error:{code:-32000,message:'fixture tool failure'}}));return;}
      result={content:[{type:'text',text:String(rpc.params.arguments.a+rpc.params.arguments.b)+' · 中文'}]};
    }
    res.end(JSON.stringify({jsonrpc:'2.0',id:rpc.id,result})); return;
  }
  requestCount++;
  const request = JSON.parse(body); requests.push(request);
  const lastUser=request.messages.filter(m=>m.role==='user').at(-1)?.content || '';
  if(request.messages.at(-1).tool_call_id==='prerequisite_retrieval' || request.messages.some(m=>m.role==='user' && m.content.includes('retrieval-'))) {
    assert.equal(request.messages.at(-1).role,'tool','prerequisite must complete before the first AI request');
    assert.equal(request.messages.at(-1).tool_call_id,'prerequisite_retrieval');
    const data=JSON.parse(request.messages.at(-1).content.split('\n').slice(1).join('\n'));
    const retrieved=data.structuredContent||JSON.parse(data.content[0].text);
    const text=retrieved.hit_count===0?'未命中语料，不能声称有参考依据':'语料依据：'+(retrieved.results[0].translation||'已收到本地双语语料')+'（'+retrieved.results[0].file+':'+retrieved.results[0].line+'）';
    res.writeHead(200,{'Content-Type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{delta:{content:text}}]})+'\n\ndata: [DONE]\n\n');return;
  }
  if(lastUser.includes('mcp-')) {
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const event = delta => 'data: '+JSON.stringify({choices:[{delta}]})+'\r\n\r\n';
    if (lastUser.includes('mcp-plain')) {assert.equal(request.tools,undefined);res.end(event({content:'普通回答，无工具'})+'data: [DONE]\r\n\r\n');return;}
    if (request.messages.at(-1).role==='tool' && !lastUser.includes('mcp-loop')) {
      const results=request.messages.filter(m=>m.role==='tool').slice(-2).map(m=>JSON.parse(m.content));
      const text=results.some(r=>r.isError) ? '已收到工具失败结果' : results.map(r=>r.content[0].text).join(' / ');
      res.end(event({content:'工具结果：'+text})+'data: [DONE]\r\n\r\n');return;
    }
    const name=lastUser.includes('mcp-unknown')?'not_advertised':'calculate';
    let payload=event({tool_calls:[{index:1,id:'second',type:'function',function:{name,arguments:'{"a":5,'}},{index:0,id:'first',type:'function',function:{name,arguments:'{"a":'+(lastUser.includes('mcp-error')?'-1':'17')+','}}]});
    payload+=event({tool_calls:[{index:0,function:{arguments:'"b":29,"label":"中文"}'}},{index:1,function:{arguments:'"b":8}'}}]});
    payload+='data: [DONE]\r\n\r\n';
    // Cut inside a UTF-8 Chinese character, not just JSON/token boundaries.
    const encoded=Buffer.from(payload), cut=encoded.indexOf(Buffer.from('中文'))+1;
    res.write(encoded.subarray(0,cut)); await sleep(30); res.end(encoded.subarray(cut)); return;
  }
  if (request.messages.at(-1).content === 'fixture-fail') {
    res.writeHead(503); res.end('fixture unavailable'); return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const gate = requestCount === 1 ? firstStreamGate : lastUser.includes('完整来源，不得截断。') ? actionStreamGate : Promise.resolve();
  const response = request.messages.at(-1).content.startsWith('追问') ? followAnswer : answer;
  for (let i = 0; i < response.length; i += 17) {
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: response.slice(i, i + 17) } }] }) + '\n\n');
    await sleep(35);
  }
  await gate;
  res.end('data: [DONE]\n\n');
});
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const configPath = path.join(appDir, 'config.json');
  const config = {
    aiProviders: [{ id: 'fixture', name: 'Local fixture', baseUrl: `http://127.0.0.1:${port}`, model: 'fixture', apiKey: '' }],
    defaultProviderId: 'fixture', mcpServers: [],
    promptProfiles: [{ id: 'keep', name:'普通聊天', systemPrompt:'', userPromptTemplate:null, modelOverride:null, mcpServerIds:[], actionIds:[] }],
    actionItems: [
      {id:'search', name:'Search', enabled:true, isBuiltIn:true, searchEngine:'google|https://www.google.com/search?q={{queryString}}'},
      {id:'keep', name:'研报解释', enabled:true, isBuiltIn:false, prompt:'请解释 {{text}}', future:{keep:11}},
      {id:'freeform', name:'自由指令', enabled:true, isBuiltIn:false, freeform:true},
      {id:'disabled', name:'未启用', enabled:false, isBuiltIn:false, prompt:'Never run'}
    ],
    future: { nested: [1, 7] }, obsidian: { enabled: false, future: { keep: true } }
  };
  if (process.env.TAURI_TEST_HOTKEY !== undefined) config.chatHotkey = process.env.TAURI_TEST_HOTKEY;
  if (shortcutDisabled) config.chatHotkey = '';
  config.actionHotkey = process.env.TAURI_TEST_ACTION_HOTKEY || 'Control+Alt+F12';
  fs.writeFileSync(configPath, JSON.stringify(config));
  if (process.env.TAURI_TEST_CONFLICT === '1') {
    hotkeyOwner = spawn('powershell.exe',['-NoProfile','-Command', `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class Reserve{[DllImport("user32.dll")]public static extern bool RegisterHotKey(IntPtr h,int id,uint mods,uint key);[DllImport("user32.dll")]public static extern bool UnregisterHotKey(IntPtr h,int id);}';if(![Reserve]::RegisterHotKey([IntPtr]::Zero,1,6,32)){throw 'Cannot reserve fixture hotkey'};try{[Console]::WriteLine('ready');[Console]::ReadLine()|Out-Null}finally{[Reserve]::UnregisterHotKey([IntPtr]::Zero,1)|Out-Null}`],{windowsHide:true});
    let ready=''; hotkeyOwner.stdout.on('data',chunk=>ready+=chunk);
    await until(()=>ready.includes('ready'),'fixture owns default shortcut');
  }
  const exe = path.join(profile, 'parity.exe');
  fs.copyFileSync(process.env.TAURI_TEST_EXE || path.join(root, 'src-tauri/target/release/select2ai-tauri.exe'), exe);
  const reservation = http.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const debugPort = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  child = spawn(exe, [], { env: { ...process.env, APPDATA: profile,
    SELECT2AI_CONTEXT_PORT: '0',
    SELECT2AI_TEST_HERMES_TOKEN: 'fixture-token-ui',
    WEBVIEW2_USER_DATA_FOLDER: path.join(profile, 'webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort}` }, stdio: 'ignore' });
  child.on('error', error => console.error(error));
  const targets = await until(async () => {
    try { const rows = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json(); return rows.filter(r => r.type === 'page').length >= 4 && rows; }
    catch { return false; }
  }, 'four WebView2 windows');
  console.log('Targets:', targets.map(t => t.url));
  const page = async name => {
    const t = await until(async () => {
      const rows = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      return rows.find(t => name === 'main' ? /\/$|index\.html/.test(t.url) : t.url.includes(name + '.html'));
    }, name + ' navigation');
    assert.ok(t, name + ' target'); const c = await connect(t); clients.push(c); return c;
  };
  const chat = await page('chat');
  const settings = {
    evaluate: expression => chat.evaluate(`document.querySelector('#settings-frame').contentWindow.eval(${JSON.stringify(expression)})`),
    screenshot: name => chat.screenshot(name)
  };
  await until(() => chat.evaluate('typeof MarkdownView !== "undefined" && !!window.__TAURI__'), 'Markdown loaded');
  const contextAddress = await chat.evaluate('window.__TAURI__.core.invoke("get_context_status")');
  assert.equal(await (await fetch(`http://${contextAddress}/ping`)).text(), 'ok');
  const main = await page('main');
  await until(() => main.evaluate('document.querySelector("#log").textContent.includes("context bridge:")'), 'bridge status visible');
  assert.equal(await chat.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), true, 'chat is shown automatically at startup');
  assert.equal(await main.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), false, 'prototype diagnostics never appear on normal startup');
  await until(() => main.evaluate('document.querySelector("#status").textContent === "hook active — hold Ctrl to test"'), 'hidden diagnostics still initialize the selection hook');
  assert.equal(await chat.evaluate('document.querySelector("#action").hidden'), true, 'do not offer empty action window on startup');
  assert.equal(await chat.evaluate('getComputedStyle(document.querySelector("#action")).display'), 'none', 'icon styling must not unhide empty action control');
  assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".side")).display'), 'none', 'session history sidebar hidden on startup');
  assert.equal(await chat.evaluate('document.querySelector("#progress-text").textContent'), '就绪', 'persistent status is ready on startup');
  assert.equal(await chat.evaluate('!!document.querySelector(".side .history-icon, .side .head")'),false,'history decoration and empty header removed');
  assert.equal(await chat.evaluate('!!document.querySelector("#chat-view .top")'), false, 'header removed for slim titlebar');
  assert.equal(await chat.evaluate('document.querySelector(".titlebar .tb-gesture")?.id'), 'tb-right', 'only the right half keeps gesture clicks');
  assert.equal(await chat.evaluate('document.querySelector("#title-text").previousElementSibling'), null, 'title text anchored to the left edge');
  assert.equal(await chat.evaluate('!!document.querySelector("#tb-close")'), false, 'tray-hide icon removed');
  assert.equal(await chat.evaluate('document.querySelector(".side").parentElement.className'), 'body', 'history panel sits below the titlebar');
  await checkIconControls(chat, {send:'发送',save:'存到 Obsidian'}, '消息');
  assertSingleTaskbarEntry();
  await chat.screenshot('parity-startup-chat');
  const startupToolbar = await page('toolbar');
  await main.evaluate(`window.__TAURI__.event.emit('selection', {text:'startup fixture',x:100,y:100})`);
  await until(() => startupToolbar.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), 'selection event opens menu even with diagnostics hidden');
  await until(() => startupToolbar.evaluate('document.querySelectorAll("button[data-id]").length === 3'), 'startup toolbar actions loaded');
  await startupToolbar.screenshot('parity-startup-menu');
  await startupToolbar.evaluate('hide()');
  assert.equal(await main.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), false);
  await chat.evaluate('window.__TAURI__.core.invoke("show_chat")');
  await chat.evaluate('document.querySelector("#inp").focus(); document.querySelector("#inp").value = "请验证 Markdown"; document.querySelector("#inp").setSelectionRange(document.querySelector("#inp").value.length,document.querySelector("#inp").value.length)');
  await chat.call('Input.dispatchKeyEvent', {type:'keyDown',key:'Enter',code:'Enter',text:'\r',unmodifiedText:'\r',modifiers:8,windowsVirtualKeyCode:13});
  await chat.call('Input.dispatchKeyEvent', {type:'keyUp',key:'Enter',code:'Enter',modifiers:8,windowsVirtualKeyCode:13});
  await chat.call('Input.insertText', {text:'第二行'});
  assert.equal(await chat.evaluate('document.querySelector("#inp").value'), '请验证 Markdown\n第二行', 'Shift+Enter inserts newline');
  await chat.evaluate('document.querySelector("#send").click(); document.querySelector("#inp").value = "下一条草稿"; send()');
  await until(() => chat.evaluate('!!document.querySelector(".assistant h2")'), 'streamed heading');
  assert.equal(await chat.evaluate('document.querySelector("#send").disabled && busy'), true);
  assert.equal(await chat.evaluate('document.querySelector("#stop").hidden'), false, 'active generation shows Stop');
  assert.equal(await chat.evaluate('document.querySelector("#inp").value'), '下一条草稿', 'session allocation must not erase next draft');
  await chat.evaluate(`window.__TAURI__.event.emit('ai-event', {requestId:'foreign',event:{type:'text',text:'MUST NOT APPEAR'}})`);
  await chat.screenshot('parity-chat-streaming');
  assert.equal(await chat.evaluate('!!document.querySelector(".assistant svg")'), false, 'diagram waits for done');
  await chat.evaluate('showSettings()');
  await until(() => chat.evaluate('!document.querySelector("#settings-view").hidden && document.querySelector("#chat-view").hidden'), 'settings switches inside chat while streaming');
  await until(() => settings.evaluate('!!document.querySelector("#provs input")'), 'embedded settings loads via parent IPC');
  assert.equal(await chat.evaluate('document.querySelector("#send").disabled'), true, 'generation still active on settings page');
  await chat.screenshot('parity-settings-during-generation');
  finishFirstStream();
  await until(() => chat.evaluate('!!document.querySelector(".assistant .diagram svg")'), 'generation completes while chat hidden');
  await chat.evaluate('document.querySelector("#back-chat").click()');
  assert.equal(await chat.evaluate('document.querySelector("#inp").value'), '下一条草稿', 'switching pages preserves draft while stream completes');
  assert.equal(await chat.evaluate('document.activeElement.id'), 'inp', 'return restores focus to composer');
  assert.equal(await chat.evaluate('document.querySelector(".assistant").textContent.includes("MUST NOT APPEAR")'), false);
  assert.deepEqual(await chat.evaluate(`({ heading: document.querySelector('.assistant h2').textContent,
    bold: document.querySelector('.assistant strong').textContent,
    cells: [...document.querySelectorAll('.assistant td')].map(e => e.textContent),
    code: document.querySelector('.assistant pre code').textContent })`), {
    heading: '阅读视图验证', bold: '重点', cells: ['Markdown', '正常'], code: 'const value = "<safe>";'
  });
  const sid = await until(() => chat.evaluate('window.__TAURI__.core.invoke("list_sessions").then(s => s[0]?.id)'), 'history saved');
  await until(() => chat.evaluate(`window.__TAURI__.core.invoke('get_session', {id:${JSON.stringify(sid)}}).then(s => s.messages.length === 2)`), 'assistant persisted');
  const stored = await chat.evaluate(`window.__TAURI__.core.invoke('get_session', {id:${JSON.stringify(sid)}})`);
  assert.equal(stored.messages[0].content, '请验证 Markdown\n第二行');
  assert.equal(stored.messages[1].content, answer, 'store raw source, not HTML');
  assert.equal(requestCount, 1, 'duplicate send blocked');
  await chat.evaluate('document.querySelector("#inp").value = ""; updateControls()');
  await until(() => chat.evaluate(`!!document.querySelector('.sitem[data-id="${sid}"]')`), 'saved history entry');
  assert.deepEqual(await chat.evaluate(`(() => {
    document.querySelector('.sitem[data-id="${sid}"]').click();
    return {loading:busy, stopHidden:document.querySelector('#stop').hidden};
  })()`), {loading:true, stopHidden:true}, 'loading saved history must not flash Stop');
  await until(() => chat.evaluate('!busy'), 'history load finished');
  await until(() => chat.evaluate('!!document.querySelector(".assistant .diagram svg")'), 'history diagram');
  await chat.screenshot('history-restored-no-stop');
  const scrollBeforeSettings = await chat.evaluate('document.querySelector("#msgs").scrollTop=70; document.querySelector("#msgs").scrollTop');
  await chat.evaluate('showSettings()');
  await until(() => chat.evaluate('!document.querySelector("#settings-view").hidden'), 'open settings after history load');
  await settings.evaluate('const name=document.querySelectorAll("#provs input")[1]; name.value="Unsaved form draft"; name.dispatchEvent(new Event("change")); document.querySelector("#content").scrollTop=100');
  const settingsScroll = await settings.evaluate('document.querySelector("#content").scrollTop');
  assert.ok(settingsScroll > 0, 'settings form can scroll');
  await chat.evaluate('document.querySelector("#back-chat").click()');
  assert.equal(await chat.evaluate('document.querySelector("#msgs").scrollTop'), scrollBeforeSettings, 'chat reading position survives settings');
  assert.equal(await chat.evaluate('document.querySelector(".sitem.on").dataset.id'), sid, 'same conversation remains selected');
  await chat.evaluate('showSettings()');
  await until(() => chat.evaluate('!document.querySelector("#settings-view").hidden'), 'reopen embedded settings');
  assert.equal(await settings.evaluate('document.querySelectorAll("#provs input")[1].value'), 'Unsaved form draft');
  assert.equal(await settings.evaluate('document.querySelector("#content").scrollTop'), settingsScroll, 'unsaved form and its scroll survive page switching');
  await settings.evaluate('document.querySelector("#tab-actions").click()');
  assert.deepEqual(await settings.evaluate('[...document.querySelectorAll("[role=tabpanel]")].filter(p=>!p.hidden).map(p=>p.id)'), ['panel-actions']);
  await settings.evaluate('document.querySelector("#tab-mcp").click()');
  assert.deepEqual(await settings.evaluate('[...document.querySelectorAll("[role=tabpanel]")].filter(p=>!p.hidden).map(p=>p.id)'), ['panel-mcp']);
  await settings.evaluate('document.querySelector("#tab-ai").click()');
  assert.equal(await settings.evaluate('document.querySelectorAll("#provs input")[1].value'), 'Unsaved form draft', 'category switching keeps edits');
  assert.equal(await settings.evaluate('document.querySelector("#content").scrollTop'), settingsScroll, 'categories keep their reading positions');
  await settings.evaluate('document.querySelector("#provs summary").click()');
  assert.equal(await settings.evaluate('document.querySelector("#provs details").open'), false);
  await settings.screenshot('parity-settings-collapsed');
  await settings.evaluate('document.querySelector("#provs summary").click(); const name=document.querySelectorAll("#provs input")[1]; name.value="Local fixture"; name.dispatchEvent(new Event("change")); document.querySelector("#content").scrollTop=0');
  await chat.evaluate('document.querySelector("#back-chat").click()');
  await chat.evaluate('document.querySelector("#msgs").scrollTop = 0');
  assert.equal(await chat.evaluate('getComputedStyle(document.body).backgroundColor'), 'rgb(255, 255, 255)');
  await chat.screenshot('parity-chat');
  await chat.evaluate('window.__originalAlert=window.alert; window.alert=message=>window.__saveFeedback=message; document.querySelector("#save").click()');
  await until(() => chat.evaluate('window.__saveFeedback?.includes("Obsidian integration disabled")'), 'bookmark icon routes to existing disabled-integration feedback');
  await chat.evaluate('window.alert=window.__originalAlert; delete window.__originalAlert; delete window.__saveFeedback');
  await chat.evaluate('document.querySelector("#inp").focus()');
  await chat.call('Input.dispatchKeyEvent', {type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
  await chat.call('Input.dispatchKeyEvent', {type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
  assert.equal(await chat.evaluate('document.activeElement.id === "save" && document.activeElement.matches(":focus-visible") && getComputedStyle(document.activeElement).outlineStyle !== "none"'), true, 'keyboard can reach enabled icon with visible focus, skipping disabled Send');
  await chat.screenshot('parity-chat-keyboard-focus');
  assert.equal(await chat.evaluate('document.querySelector("#msgs").scrollTop = document.querySelector("#msgs").scrollHeight; document.querySelector("#msgs").scrollTop > 0'), true, 'long chat answer scrolls');
  await chat.screenshot('parity-chat-scrolled');
  await chat.evaluate('document.querySelector("#msgs").scrollTop = 0');
  await chat.call('Emulation.setDeviceMetricsOverride', { width:480, height:640, deviceScaleFactor:1, mobile:false });
  assert.equal(await chat.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'narrow window has no horizontal overflow');
  await chat.screenshot('parity-chat-narrow');
  await chat.call('Emulation.clearDeviceMetricsOverride');
  await chat.call('Input.dispatchKeyEvent', {type:'keyDown',key:'b',code:'KeyB',modifiers:2,windowsVirtualKeyCode:66});
  assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".side")).display'), 'flex', 'Ctrl+B expands the hidden sidebar');
  await chat.screenshot('parity-chat-sidebar');
  await chat.evaluate(`document.querySelector('#tb-left').dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
  assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".side")).display'), 'flex', 'left half of the titlebar is drag-only, no gesture');
  await chat.evaluate(`document.querySelector('#tb-right').dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
  assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".side")).display'), 'none', 'left click on right half hides history');
  await chat.evaluate(`document.querySelector('#tb-right').dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
  assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".side")).display'), 'flex', 'left click on right half shows history');
  await chat.evaluate(`document.querySelector('#title-text').dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
  assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".side")).display'), 'flex', 'drag title text does not toggle history');
  assert.equal(await chat.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), true, 'chat is visible before gesture-zone settings');
  await chat.evaluate(`document.querySelector('#tb-right').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))`);
  await until(() => chat.evaluate('!document.querySelector("#settings-view").hidden'), 'right click on right half opens settings');
  assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".titlebar")).display'), 'flex', 'titlebar stays visible over settings');
  await chat.evaluate(`document.querySelector('#tb-right').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))`);
  await until(() => chat.evaluate('document.querySelector("#settings-view").hidden'), 'right click on right half toggles settings closed');
  assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".side")).display'), 'flex', 'history panel state survives settings round-trip');
  assert.ok(await chat.evaluate('document.querySelector("#tb-right").getBoundingClientRect().width > document.querySelector("#tb-left").getBoundingClientRect().width * 1.5'), 'titlebar right zone is about twice the left');
  const sidBeforeStatus = await chat.evaluate('sid');
  await chat.evaluate(`document.querySelector('#session-status').dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
  assert.equal(await chat.evaluate('sid'), null, 'left click on status bar starts a new session');
  if (sidBeforeStatus) await chat.evaluate(`openS(${JSON.stringify(sidBeforeStatus)})`);
  await chat.evaluate(`document.querySelector('#session-status').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))`);
  await until(() => chat.evaluate('!document.querySelector("#settings-view").hidden'), 'right click on status bar opens settings');
  await chat.call('Input.dispatchKeyEvent', {type:'keyDown',key:',',code:'Comma',modifiers:2,windowsVirtualKeyCode:188});
  await until(() => chat.evaluate('document.querySelector("#settings-view").hidden'), 'Ctrl+, toggles settings closed');
  await chat.evaluate(`document.querySelector('#title-text').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))`);
  await until(() => chat.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible().then(v=>!v)'), 'right click on title text hides chat to tray');
  await chat.evaluate('window.__TAURI__.core.invoke("show_chat")');
  await until(() => chat.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), 'chat restores after titlebar close');
  await chat.evaluate(`document.querySelector('.side').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))`);
  assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".side")).display'), 'none', 'right-click on history panel hides it');
  await chat.evaluate('toggleSide()');
  assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".side")).display'), 'flex', 'sidebar toggles back open');
  await chat.screenshot('parity-chat-collapsed');
  // ---------- Hermes Bots: real tests/fixtures/hermes-ws.js, never the SSE port ----------
  {
    const priorSid = await chat.evaluate('sid');
    const priorScroll = await chat.evaluate('document.querySelector("#msgs").scrollTop');
    const hermesLog = path.join(scratch, 'ui-hermes.jsonl');
    async function bootHermes(flags) {
      if (hermesFixture) { try { hermesFixture.kill(); } catch {} await sleep(200); }
      fs.writeFileSync(hermesLog, '');
      let out = '';
      hermesFixture = spawn(process.execPath, [path.join(root, 'tests/fixtures/hermes-ws.js')], {
        env: { ...process.env, HERMES_FIXTURE_FLAGS: flags, HERMES_FIXTURE_LOG: hermesLog },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      hermesFixture.stdout.on('data', d => { out += d; });
      hermesFixture.stderr.on('data', d => { out += d; });
      return await until(() => { const m = out.match(/\{"port":(\d+)\}/); return m && Number(m[1]); }, 'hermes fixture ' + flags);
    }
    async function pointHermes(fxPort) {
      await chat.evaluate('showSettings()');
      await until(() => chat.evaluate('!document.querySelector("#settings-view").hidden'), 'settings open for bots');
      await until(() => settings.evaluate('!!document.querySelector("#tab-bots")'), 'Bots tab exists');
      await settings.evaluate('document.querySelector("#tab-bots").click()');
      await settings.evaluate(`document.querySelector('#hermes-endpoint').value='ws://127.0.0.1:${fxPort}/api/ws'; document.querySelector('#hermes-envvar').value='SELECT2AI_MISSING_UI_TOKEN'; document.querySelector('#hermes-save').click()`);
      await until(() => settings.evaluate(`document.querySelector('#hermes-state').textContent.includes('需要配置服务') && !document.querySelector('#hermes-error').hidden && document.querySelector('#hermes-error').textContent.includes('SELECT2AI_MISSING_UI_TOKEN')`), 'missing credential actionable status');
      await settings.evaluate('reconnectHermes()');
      assert.equal(await settings.evaluate(`document.querySelector('#hermes-state').textContent.includes('需要配置服务') && !document.querySelector('#hermes-error').hidden && document.querySelector('#hermes-error').textContent.includes('SELECT2AI_MISSING_UI_TOKEN')`), true, 'reconnect must not leave missing credentials connecting');
      await settings.screenshot('bots-missing-credential');
      await settings.evaluate(`document.querySelector('#hermes-endpoint').value='ws://127.0.0.1:${fxPort}/api/ws'; document.querySelector('#hermes-envvar').value='SELECT2AI_TEST_HERMES_TOKEN'; document.querySelector('#hermes-save').click()`);
      try {
        await until(() => settings.evaluate('document.querySelector("#hermes-state").textContent.includes("已连接")'), 'fixture ws connected');
      } catch (error) {
        console.error('Hermes connection diagnostic:', await chat.evaluate(`invoke('hermes_connection_status')`),
          await settings.evaluate(`({state:document.querySelector('#hermes-state').textContent,error:document.querySelector('#hermes-error').textContent})`));
        throw error;
      }
    }
    const submitCount = () => fs.readFileSync(hermesLog, 'utf8').split('\n').filter(l => l.includes('"prompt.submit"')).length;
    const wired = await chat.evaluate(`invoke('hermes_connection_status').then(()=>true).catch(e=>'ERR:'+((e&&e.message)||e))`);
    assert.equal(wired, true, 'hermes IPC must be registered: ' + wired);
    await pointHermes(await bootHermes('inject-approval,hang-turn'));
    await settings.screenshot('bots-settings-connected');
    await settings.evaluate('addBot()');
    await until(() => settings.evaluate('!!document.querySelector("[data-bot-form=\\"new\\"]")'), 'create form');
    assert.match(await settings.evaluate('document.querySelector("[data-bot-form=\\"new\\"]").textContent'), /知情同意/, 'informed consent shown');
    await settings.evaluate(`
      const f=document.querySelector('[data-bot-form="new"]');
      const set=(label,value)=>{for(const l of f.querySelectorAll('label'))if(l.textContent.includes(label)){const i=l.querySelector('input,textarea');i.value=value;i.dispatchEvent(new Event('input'));}};
      set('名称','UIBot');set('SOUL','ui fixture bot');
      f.querySelector('input[type=password]').value='sk-never-persist';f.querySelector('input[type=password]').dispatchEvent(new Event('input'));
      f.scrollIntoView({block:'center'});`);
    await settings.screenshot('bots-settings-create');
    await settings.evaluate('document.querySelector("[data-bot-form=\\"new\\"] button.test:not(.ghost)").click()');
    await until(() => settings.evaluate(`[...document.querySelectorAll('#bots summary')].some(s=>s.textContent==='UIBot')`), 'bot provisioned ready');
    assert.equal(await settings.evaluate(`document.body.innerHTML.includes('sk-never-persist')`), false, 'provider key never in DOM');
    await chat.evaluate('showChat()');
    await until(() => chat.evaluate('document.querySelector("#settings-view").hidden'), 'chat restored');
    await chat.evaluate('setSide(true)');
    await until(() => chat.evaluate(`[...document.querySelectorAll('#slist .sitem')].some(i=>i.textContent.includes('长聊'))`), 'canonical entry');
    assert.equal(await chat.evaluate(`(() => {
      [...document.querySelectorAll('.sitem')].find(i=>i.textContent.includes('长聊')).click();
      return document.querySelector('#stop').hidden;
    })()`), true, 'loading Bot history must not flash Stop');
    await until(() => chat.evaluate(`document.querySelector('#backend-model').textContent.includes('UIBot')`), 'canonical opened');
    const sidebarExpected = await chat.evaluate(`(async () => {
      const bots = await invoke('list_bots');
      return {
        headings: bots.map(b => 'Bot · ' + b.name + (b.archived ? '（已归档）' : '')).sort(),
        conversations: (await Promise.all(bots.map(b => invoke('list_bot_conversations', {botId:b.id})))).flat().map(c => c.id).sort()
      };
    })()`);
    const selectedBotRow = await chat.evaluate(`document.querySelector('#slist .sitem.on')?.dataset.id`);
    await chat.evaluate('Promise.all(Array.from({length:6}, () => loadList()))');
    assert.deepEqual(await chat.evaluate(`[...document.querySelectorAll('#slist .group')].map(el => el.textContent).filter(t => t.startsWith('Bot · ')).sort()`), sidebarExpected.headings, 'concurrent refresh renders each Bot group once');
    assert.deepEqual(await chat.evaluate(`[...document.querySelectorAll('#slist .sitem[data-bot-id]')].map(el => el.dataset.id).sort()`), sidebarExpected.conversations, 'concurrent refresh renders each Bot conversation once');
    assert.deepEqual(await chat.evaluate(`[...document.querySelectorAll('#slist .sitem.on')].map(el => el.dataset.id)`), [selectedBotRow], 'concurrent refresh preserves the selected conversation');
    await chat.screenshot('bots-history-restored-no-stop');
    await chat.evaluate(`document.querySelector('#inp').value='approval-once-distinct'; send()`);
    await until(() => chat.evaluate(`!!document.querySelector('.m.botreq .btns')`), 'approval card from the fixture, not from message text');
    assert.equal(await chat.evaluate('document.querySelector("#stop").hidden'), false, 'active Bot generation shows Stop');
    await chat.evaluate('botHistoryResync()');
    await sleep(200);
    assert.deepEqual(await chat.evaluate(`[...document.querySelectorAll('.m.botreq .btns button')].map(b=>b.textContent)`), ['允许一次', '拒绝'], 'approval offers once/deny only');
    await chat.screenshot('bots-approval');
    await chat.call('Emulation.setDeviceMetricsOverride', { width:480, height:640, deviceScaleFactor:1, mobile:false });
    await chat.screenshot('bots-approval-narrow');
    await chat.call('Emulation.clearDeviceMetricsOverride');
    await chat.evaluate(`[...document.querySelectorAll('.m.botreq .btns button')].find(b=>b.textContent==='允许一次').click()`);
    await until(() => chat.evaluate(`[...document.querySelectorAll('.m.botreq')].some(d=>d.dataset.settled==='1')`), 'once clicked');
    await chat.evaluate('document.querySelector("#stop").click()');
    await until(() => chat.evaluate(`(document.querySelector('#progress-text').textContent||'').includes('interrupted')`), 'stop settles the hanging turn');
    await chat.screenshot('bots-chat-turn');
    await chat.evaluate(`document.querySelector('#inp').value='approval-deny-distinct'; send()`);
    await until(() => chat.evaluate(`[...document.querySelectorAll('.m.botreq')].some(d=>d.dataset.settled!=='1')`), 'deny card');
    await chat.evaluate(`[...document.querySelectorAll('.m.botreq')].find(d=>d.dataset.settled!=='1').querySelectorAll('button')[1].click()`);
    await until(() => chat.evaluate(`[...document.querySelectorAll('.m.botreq')].filter(d=>d.textContent.includes('拒绝')).every(d=>d.dataset.settled==='1')`), 'deny clicked');
    await chat.evaluate('document.querySelector("#stop").click()');
    await until(() => chat.evaluate(`(document.querySelector('#progress-text').textContent||'').includes('interrupted')`), 'deny turn stopped');
    await chat.evaluate('showSettings()');
    await until(() => settings.evaluate('!!document.querySelector("#tab-bots")'), 'settings for archive');
    await settings.evaluate('document.querySelector("#tab-bots").click()');
    assert.equal(await settings.evaluate(`(() => { const card=[...document.querySelectorAll('#bots details')].find(d=>d.textContent.includes('UIBot')); const btn=card&&[...card.querySelectorAll('button.test')].find(b=>b.textContent==='归档'); return btn ? (btn.click(), true) : false; })()`), true, 'archive button');
    await until(() => settings.evaluate(`[...document.querySelectorAll('#bots summary')].some(s=>s.textContent.includes('UIBot') && s.textContent.includes('已归档'))`), 'archived bot stays listed');
    await settings.evaluate(`document.querySelector('#bots').scrollIntoView({block:'center'})`);
    await settings.screenshot('bots-archived');
    await chat.evaluate('showChat()');
    await chat.evaluate(`[...document.querySelectorAll('.sitem')].find(i=>i.textContent.includes('长聊')).click()`);
    await until(() => chat.evaluate(`(document.querySelector('#inp').placeholder||'').includes('只读')`), 'archived composer is readonly');
    const beforeArchivedSend = submitCount();
    await chat.evaluate(`document.querySelector('#inp').value='archived-must-not-send'; send()`);
    await sleep(400);
    assert.equal(submitCount(), beforeArchivedSend, 'archived send does not prompt.submit');
    await pointHermes(await bootHermes('complete-before-response'));
    await settings.evaluate('addBot()');
    await until(() => settings.evaluate('!!document.querySelector("[data-bot-form=\\"new\\"]")'), 'early create form');
    await settings.evaluate(`
      const f=document.querySelector('[data-bot-form="new"]');
      const set=(label,value)=>{for(const l of f.querySelectorAll('label'))if(l.textContent.includes(label)){const i=l.querySelector('input,textarea');i.value=value;i.dispatchEvent(new Event('input'));}};
      set('名称','EarlyBot');set('SOUL','early complete bot');`);
    await settings.evaluate('document.querySelector("[data-bot-form=\\"new\\"] button.test:not(.ghost)").click()');
    await until(() => settings.evaluate(`[...document.querySelectorAll('#bots summary')].some(s=>s.textContent==='EarlyBot')`), 'EarlyBot ready');
    await chat.evaluate('showChat()');
    await until(() => chat.evaluate('document.querySelector("#settings-view").hidden'), 'early chat restored');
    await chat.evaluate('setSide(true)');
    assert.equal(await chat.evaluate(`(() => { const g=[...document.querySelectorAll('#slist .group')].find(el=>el.textContent.includes('EarlyBot')); let el=g&&g.nextElementSibling; while (el && !el.classList.contains('group')) { if (el.classList.contains('sitem') && el.textContent.includes('长聊')) { el.click(); return true; } el=el.nextElementSibling; } return false; })()`), true, 'EarlyBot canonical clicked');
    await until(() => chat.evaluate(`document.querySelector('#backend-model').textContent.includes('EarlyBot')`), 'EarlyBot opened');
    await chat.evaluate(`document.querySelector('#inp').value='early-one-distinct'; send()`);
    await until(() => chat.evaluate(`document.querySelector('#msgs').textContent.includes('fixture answer') && (document.querySelector('#progress-text').textContent||'').includes('已完成')`), 'early turn done');
    await chat.evaluate(`document.querySelector('#inp').value='early-two-distinct'; send()`);
    await until(() => chat.evaluate(`document.querySelector('#msgs').textContent.includes('early-two-distinct') && document.querySelector('#msgs').textContent.split('fixture answer').length>=3`), 'second early send not stuck');
    assert.equal(await chat.evaluate('document.querySelector("#stop").hidden'), true, 'completed Bot turn releases Stop');
    await chat.evaluate(`document.querySelector('#inp').value='composer-ready-check'; document.querySelector('#inp').dispatchEvent(new Event('input'));`);
    assert.equal(await chat.evaluate('!document.querySelector("#send").disabled'), true, 'Send enabled after completion when draft is nonempty');
    await chat.evaluate(`document.querySelector('#inp').value=''; document.querySelector('#inp').dispatchEvent(new Event('input'));`);
    assert.equal(await chat.evaluate('document.querySelector("#send").disabled'), true, 'Send disabled again after clearing draft');
    await chat.screenshot('bots-early-turn');
    async function createBotAndOpenCanonical(name, soul) {
      await settings.evaluate('addBot()');
      await until(() => settings.evaluate('!!document.querySelector("[data-bot-form=\\"new\\"]")'), name + ' create form');
      await settings.evaluate(`
        const f=document.querySelector('[data-bot-form="new"]');
        const set=(label,value)=>{for(const l of f.querySelectorAll('label'))if(l.textContent.includes(label)){const i=l.querySelector('input,textarea');i.value=value;i.dispatchEvent(new Event('input'));}};
        set('名称',${JSON.stringify(name)});set('SOUL',${JSON.stringify(soul)});`);
      await settings.evaluate('document.querySelector("[data-bot-form=\\"new\\"] button.test:not(.ghost)").click()');
      await until(() => settings.evaluate(`[...document.querySelectorAll('#bots summary')].some(s=>s.textContent===${JSON.stringify(name)})`), name + ' ready');
      await chat.evaluate('showChat()');
      await until(() => chat.evaluate('document.querySelector("#settings-view").hidden'), name + ' chat restored');
      await chat.evaluate('setSide(true)');
      assert.equal(await chat.evaluate(`(() => { const g=[...document.querySelectorAll('#slist .group')].find(el=>el.textContent.includes(${JSON.stringify(name)})); let el=g&&g.nextElementSibling; while (el && !el.classList.contains('group')) { if (el.classList.contains('sitem') && el.textContent.includes('长聊')) { el.click(); return true; } el=el.nextElementSibling; } return false; })()`), true, name + ' canonical clicked');
      await until(() => chat.evaluate(`document.querySelector('#backend-model').textContent.includes(${JSON.stringify(name)})`), name + ' opened');
    }
    async function openCanonicalByBotName(name) {
      assert.equal(await chat.evaluate(`(() => { const g=[...document.querySelectorAll('#slist .group')].find(el=>el.textContent.includes(${JSON.stringify(name)})); let el=g&&g.nextElementSibling; while (el && !el.classList.contains('group')) { if (el.classList.contains('sitem') && el.textContent.includes('长聊')) { el.click(); return true; } el=el.nextElementSibling; } return false; })()`), true, name + ' canonical reopen');
      await until(() => chat.evaluate(`document.querySelector('#backend-model').textContent.includes(${JSON.stringify(name)})`), name + ' reopened');
    }
    async function botControls() {
      return await chat.evaluate(`({ stopHidden: document.querySelector('#stop').hidden, sendDisabled: document.querySelector('#send').disabled, progress: document.querySelector('#progress-text').textContent||'', err: document.querySelector('#err').textContent||'' })`);
    }
    const hermesEvents = () => fs.readFileSync(hermesLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    const counterMax = (dir, field) => {
      const vals = hermesEvents().filter(e => e.dir === dir).map(e => e[field] || 0);
      return vals.length ? Math.max(...vals) : 0;
    };
    const upgradeAttempts = () => counterMax('http-reject', 'upgradeAttempts');
    const rpcAuthRejects = () => counterMax('rpc-auth', 'profilesListAuthRejects');
    const submitDrops = () => counterMax('submit-drop', 'promptSubmitDrops');
    async function saveHermesEndpoint(fxPort) {
      await chat.evaluate('showSettings()');
      await until(() => chat.evaluate('!document.querySelector("#settings-view").hidden'), 'settings open');
      await until(() => settings.evaluate('!!document.querySelector("#tab-bots")'), 'Bots tab');
      await settings.evaluate('document.querySelector("#tab-bots").click()');
      await settings.evaluate(`document.querySelector('#hermes-endpoint').value='ws://127.0.0.1:${fxPort}/api/ws'; document.querySelector('#hermes-envvar').value='SELECT2AI_TEST_HERMES_TOKEN'; document.querySelector('#hermes-save').click()`);
    }
    async function connectHealthyHermes(label) {
      const port = await bootHermes('');
      await settings.evaluate(`document.querySelector('#hermes-endpoint').value='ws://127.0.0.1:${port}/api/ws'; document.querySelector('#hermes-save').click()`);
      await until(() => settings.evaluate('document.querySelector("#hermes-state").textContent.includes("已连接")'), label, 30000);
      return port;
    }
    const authFailedVisible = () => settings.evaluate(`document.querySelector('#hermes-state').textContent.includes('连接失败') && !document.querySelector('#hermes-error').hidden && document.querySelector('#hermes-error').textContent.includes('auth rejected')`);
    const dropPort = await bootHermes('drop-after-submit');
    await pointHermes(dropPort);
    await createBotAndOpenCanonical('SwitchBot', 'switch-away anchor');
    await createBotAndOpenCanonical('PendingBot', 'drop-after-submit bot');
    const beforeDrop = submitCount();
    await chat.evaluate(`document.querySelector('#inp').value='drop-after-submit-distinct'; void send()`);
    await until(() => submitDrops() >= 1, 'fixture logged submit-drop', 30000);
    await until(async () => /结果未知/.test((await botControls()).progress), 'drop-after-submit marks uncertain pending', 30000);
    const uncertainControls = await botControls();
    assert.deepEqual({ stopHidden: uncertainControls.stopHidden, sendDisabled: uncertainControls.sendDisabled }, { stopHidden: true, sendDisabled: true }, 'uncertain pending blocks Stop and Send');
    assert.equal(submitCount(), beforeDrop + 1, 'drop-after-submit does not auto-resend');
    await until(() => chat.evaluate(`!busy && invoke('hermes_connection_status').then(s=>s.state==='ready')`), 'submit settled and transport reconnected', 30000);
    await chat.evaluate(`document.querySelector('#inp').value='blocked-after-drop'; send()`);
    await sleep(300);
    assert.equal(submitCount(), beforeDrop + 1, 'second send still blocked after drop');
    assert.match((await botControls()).err, /未完结的发送/, 'blocked send explains uncertain pending');
    await openCanonicalByBotName('SwitchBot');
    await openCanonicalByBotName('PendingBot');
    await until(async () => /发送结果未知|结果未知/.test((await botControls()).progress), 'reopen restores uncertain pending', 30000);
    const reopenedControls = await botControls();
    assert.deepEqual({ stopHidden: reopenedControls.stopHidden, sendDisabled: reopenedControls.sendDisabled }, { stopHidden: true, sendDisabled: true }, 'reopened uncertain conversation keeps controls blocked');
    await chat.screenshot('bots-unknown-pending');
    const auth401Port = await bootHermes('HTTP401');
    await saveHermesEndpoint(auth401Port);
    await until(() => authFailedVisible(), 'HTTP401 terminal auth failed', 30000);
    await settings.screenshot('bots-auth-failed');
    await sleep(800);
    assert.equal(upgradeAttempts(), 1, 'HTTP401 does not auto-redial');
    await settings.evaluate(`document.querySelector('#hermes-reconnect').click()`);
    await until(() => upgradeAttempts() >= 2, 'HTTP401 manual reconnect upgrade', 15000);
    await sleep(800);
    assert.equal(upgradeAttempts(), 2, 'explicit reconnect adds one upgrade attempt');
    await connectHealthyHermes('healthy endpoint recovery after HTTP401');
    const rpc401Port = await bootHermes('JSON-RPC4401');
    await saveHermesEndpoint(rpc401Port);
    await until(() => authFailedVisible(), 'RPC4401 terminal auth failed', 30000);
    await sleep(800);
    assert.equal(rpcAuthRejects(), 1, 'RPC4401 rejects profiles.list once');
    await settings.evaluate(`document.querySelector('#hermes-reconnect').click()`);
    await until(() => rpcAuthRejects() >= 2, 'RPC4401 manual reconnect auth', 15000);
    await sleep(800);
    assert.equal(rpcAuthRejects(), 2, 'explicit reconnect retries RPC auth once');
    await connectHealthyHermes('healthy endpoint recovery after RPC4401');
    if (priorSid) {
      await chat.evaluate(`openS(${JSON.stringify(priorSid)})`);
      await until(() => chat.evaluate(`document.querySelector('.sitem.on')?.dataset.id===${JSON.stringify(priorSid)} && !!document.querySelector('.assistant')`), 'original chat restored');
    }
    await chat.evaluate(`setSide(false); document.querySelector('#inp').value=''; document.querySelector('#msgs').scrollTop=${Number(priorScroll) || 0}`);
    try { hermesFixture.kill(); } catch {}
    hermesFixture = null;
    console.log('Bots segment: ws fixture, create, approval, archive, early turnDone, drop-after-submit pending, auth failed — PASS');
  }
  const action = await page('action');
  nativeTray('ActionHotkey');
  await sleep(300);
  assert.equal(await action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), false, 'shortcut before first action never opens an empty window');
  await checkIconControls(action, {send:'发送',copy:'复制',regen:'重新生成',pin:'置顶'}, '追问');
  async function checkActionPin(expected) {
    assert.equal(await action.evaluate('document.querySelector("#pin").getAttribute("aria-pressed")'),String(expected));
    assert.equal(await action.evaluate('document.querySelector("#pin").title'),expected?'取消置顶':'置顶');
    const windows=nativeWindows(child.pid);
    assert.equal(windows.filter(w=>w.title==='Select2AI' && (w.style & 0x8)).length,expected?1:0,'Windows WS_EX_TOPMOST matches pin');
    assert.equal(!!(windows.find(w=>w.title==='Select2AI Chat').style & 0x8),false,'pin never changes chat');
  }
  await checkActionPin(false);
  assert.equal(await action.evaluate(`Promise.all(Array.from({length:200}, () => window.__TAURI__.core.invoke('new_session'))).then(ids => new Set(ids).size)`), 200, 'rapid session allocation cannot merge independent actions');
  const selected = '原文选区\n' + '完整来源，不得截断。'.repeat(22);
  await action.evaluate(`window.__TAURI__.core.invoke('run_action', {actionId:'keep', selectedText:${JSON.stringify(selected)}})`);
  await until(() => action.evaluate('!!document.querySelector("#out h2")'), 'action streaming');
  assert.equal(await action.evaluate('document.querySelector("#regen").disabled && document.querySelector("#send").disabled'), true);
  await action.evaluate(`window.__TAURI__.event.emit('ai-event', {requestId:'foreign',event:{type:'text',text:'MUST NOT APPEAR'}})`);
  await action.screenshot('parity-action-streaming');
  await until(() => action.evaluate('out.textContent.includes("B[回答]")'), 'action stream received before completion gate');
  await action.evaluate('togglePin()');await checkActionPin(true);
  assert.equal(await action.evaluate('document.querySelector("#pin").hasAttribute("data-tauri-drag-region")'),false);
  const actionPosition = await action.evaluate('window.__TAURI__.window.getCurrentWindow().outerPosition()');
  nativeTray('Drag');
  await until(async () => (await action.evaluate('window.__TAURI__.window.getCurrentWindow().outerPosition()')).x !== actionPosition.x, 'native drag moves frameless action title');
  const draggedPosition = await action.evaluate('window.__TAURI__.window.getCurrentWindow().outerPosition()');
  assert.equal(await action.evaluate('document.querySelector("#copy").hasAttribute("data-tauri-drag-region")'), false, 'buttons excluded from drag region');
  const beforeToggle = requestCount;
  const actionSnapshot = await action.evaluate('({sid,requestId,text:out.textContent})');
  await action.evaluate('document.querySelector("#inp").value="Toggle draft"');
  nativeTray('ActionHotkey');
  await until(() => action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible().then(v=>!v)'), 'action shortcut hides');
  nativeTray('ActionHotkey');
  await until(() => action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), 'action shortcut restores');
  assert.equal(await action.evaluate('sid'), actionSnapshot.sid);
  assert.equal(await action.evaluate('requestId'), actionSnapshot.requestId);
  assert.equal(await action.evaluate('busy'), true, 'generation stays active across hide/show');
  const movedPosition = await action.evaluate('window.__TAURI__.window.getCurrentWindow().outerPosition()');
  assert.deepEqual(movedPosition,draggedPosition, 'toggle retains dragged position');
  assert.equal(await action.evaluate('document.querySelector("#inp").value'), 'Toggle draft');
  assert.equal(requestCount,beforeToggle,'toggle does not generate another answer');
  await checkActionPin(true);
  await action.evaluate('document.querySelector("#inp").value=""');
  assert.equal(await action.evaluate('out.textContent'), actionSnapshot.text);
  finishActionStream();
  await until(() => action.evaluate('!document.querySelector("#regen").disabled'), 'same generation completes after toggle');
  await until(() => action.evaluate('!!document.querySelector("#out .diagram svg")'), 'action diagram after completion');
  console.log('PASS: action native drag and toggle retain position, draft, session and active generation; no extra AI requests; no empty startup action window.');
  assert.equal(await action.evaluate('document.querySelector("#out").textContent.includes("MUST NOT APPEAR")'), false);
  const actionSid = await action.evaluate(`window.__TAURI__.core.invoke('list_sessions').then(rows => rows.find(r => r.source === 'action').id)`);
  const seed = '> ' + selected.replaceAll('\n', '\n> ') + '\n\n请解释 ' + selected;
  assert.deepEqual(requests.at(-1).messages, [{role:'user', content:seed}]);
  assert.deepEqual(await action.evaluate(`window.__TAURI__.core.invoke('get_session', {id:${JSON.stringify(actionSid)}}).then(s => s.messages)`), [{role:'user',content:seed},{role:'assistant',content:answer}]);
  await action.evaluate('document.querySelector("#out").scrollTop = 0');
  assert.equal(await action.evaluate('getComputedStyle(document.body).backgroundColor'), 'rgb(255, 255, 255)');
  await action.screenshot('action-pin-on');
  await action.evaluate('togglePin()');await checkActionPin(false);
  await action.screenshot('action-pin-off');
  await action.evaluate('Promise.all([togglePin(),togglePin()])');await checkActionPin(true);
  await action.screenshot('parity-action');
  await action.call('Emulation.setDeviceMetricsOverride', {width:360,height:480,deviceScaleFactor:1,mobile:false});
  assert.equal(await action.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'narrow action icons do not overflow');
  await action.screenshot('action-pin-narrow');
  await action.screenshot('parity-action-narrow');
  await action.call('Emulation.clearDeviceMetricsOverride');
  assert.equal(await action.evaluate('document.querySelector("#out").scrollTop = document.querySelector("#out").scrollHeight; document.querySelector("#out").scrollTop > 0'), true, 'action answer scrolls');
  await action.screenshot('parity-action-scrolled');
  await action.evaluate(`document.querySelector('#action-status').dispatchEvent(new MouseEvent('click',{bubbles:true})); document.querySelector("#out").scrollTop = 0`);
  assert.equal(await action.evaluate('document.querySelector("#src-panel").hidden'), false, 'status bar left click reveals 原文');
  assert.equal(await action.evaluate('document.querySelector("#src-panel").open'), true, 'revealed 原文 opens expanded');
  await action.evaluate(`document.querySelector('#action-status').dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
  assert.equal(await action.evaluate('document.querySelector("#src-panel").hidden && document.querySelector("#context-panel").hidden'), true, 'second left click hides the source panels');
  await action.evaluate(`document.querySelector('#action-status').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))`);
  assert.equal(await action.evaluate('document.querySelector("#execution-panel").hidden'), false, 'right click reveals 执行记录');
  await action.evaluate(`document.querySelector('#action-status').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))`);
  assert.equal(await action.evaluate('document.querySelector("#execution-panel").hidden'), true, 'second right click hides 执行记录');
  await action.evaluate(`document.querySelector('#action-status').dispatchEvent(new MouseEvent('click',{bubbles:true})); document.querySelector("#out").scrollTop = 0`);
  assert.equal(await action.evaluate('document.querySelector("#sel").textContent'), selected);
  assert.equal(await action.evaluate('document.querySelector("#sel").scrollWidth <= document.querySelector("#sel").clientWidth'), true, 'source wraps without horizontal clipping');
  assert.equal(await action.evaluate('document.querySelector("#sel").scrollTop = document.querySelector("#sel").scrollHeight; document.querySelector("#sel").scrollTop > 0'), true, 'full source can be scrolled');
  await action.evaluate('document.querySelector("#sel").scrollTop = 0');
  await action.screenshot('parity-action-source');
  await action.evaluate('document.querySelector(".src").open = false; document.querySelector("#inp").focus(); document.querySelector("#inp").value="追问第一行"; document.querySelector("#inp").setSelectionRange(5,5)');
  await action.call('Input.dispatchKeyEvent', {type:'keyDown',key:'Enter',code:'Enter',text:'\r',unmodifiedText:'\r',modifiers:8,windowsVirtualKeyCode:13});
  await action.call('Input.dispatchKeyEvent', {type:'keyUp',key:'Enter',code:'Enter',modifiers:8,windowsVirtualKeyCode:13});
  await action.call('Input.insertText', {text:'第二行'});
  assert.equal(await action.evaluate('document.querySelector("#inp").value'), '追问第一行\n第二行');
  const beforeFollow = requestCount;
  await action.call('Input.dispatchKeyEvent', {type:'keyDown',key:'Enter',code:'Enter',text:'\r',unmodifiedText:'\r',windowsVirtualKeyCode:13});
  await action.call('Input.dispatchKeyEvent', {type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  await action.evaluate('document.querySelector("#inp").value="保留草稿"; send(); regenerate()');
  await until(() => action.evaluate('!document.querySelector("#regen").disabled'), 'follow-up complete');
  assert.equal(requestCount, beforeFollow + 1, 'duplicate send and regenerate blocked while streaming');
  assert.equal(await action.evaluate('document.querySelector("#inp").value'), '保留草稿');
  assert.deepEqual(requests.at(-1).messages, [{role:'user',content:seed},{role:'assistant',content:answer},{role:'user',content:'追问第一行\n第二行'}]);
  const originalAction = await action.evaluate(`window.__TAURI__.core.invoke('get_session', {id:${JSON.stringify(actionSid)}})`);
  assert.equal(originalAction.messages.length, 4);
  assert.equal(originalAction.messages[3].content, followAnswer);
  // Keep the original clipboard formats in one STA process and restore them even on failure.
  const clipboard = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', `
    $ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms
    $old=[Windows.Forms.Clipboard]::GetDataObject(); $saved=New-Object Windows.Forms.DataObject
    if($old){foreach($format in $old.GetFormats($false)){$saved.SetData($format,$old.GetData($format,$false))}}
    [Console]::WriteLine('ready')
    try { [Console]::ReadLine()|Out-Null; [Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Windows.Forms.Clipboard]::GetText()))) }
    finally {if($old){[Windows.Forms.Clipboard]::SetDataObject($saved,$true)}else{[Windows.Forms.Clipboard]::Clear()}}
  `]);
  let clipOutput = '', clipError = '';
  clipboard.stdout.on('data', chunk => clipOutput += chunk);
  clipboard.stderr.on('data', chunk => clipError += chunk);
  const clipDone = new Promise((resolve, reject) => { clipboard.on('error', reject); clipboard.on('close', (code, signal) => code === 0 ? resolve() : reject(new Error(`Clipboard worker exited ${code} (${signal}): ${clipError || clipOutput}`))); });
  // Observe early failure while waiting for the snapshot; still rethrow below.
  clipDone.catch(() => {});
  try {
    await until(() => { if (clipboard.exitCode !== null) throw new Error('Clipboard worker stopped before snapshot'); return clipOutput.includes('ready'); }, 'clipboard snapshot');
    const readClipboard=()=>Buffer.from(execFileSync('powershell.exe',['-NoProfile','-STA','-Command',`Add-Type -AssemblyName System.Windows.Forms;[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Windows.Forms.Clipboard]::GetText())))`],{encoding:'utf8',windowsHide:true}).trim(),'base64').toString('utf8');
    const copyConfig=await action.evaluate(`invoke('get_config')`);
    assert.equal(!!copyConfig.autoCopyActionSelection,false);
    await action.evaluate(`invoke('write_clipboard',{text:'alpha17-sentinel'})`);
    await action.evaluate(`(()=>{const el=document.querySelector('.assistant:last-child');el.scrollIntoView({block:'center'});const r=document.createRange();r.selectNodeContents(el);window.getSelection().removeAllRanges();window.getSelection().addRange(r);el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:1}));el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1}))})()`);
    await sleep(150);assert.equal(readClipboard(),'alpha17-sentinel','default-off and synthetic selections do not copy');
    await action.evaluate(`invoke('get_config').then(c=>{c.autoCopyActionSelection=true;return invoke('save_config',{config:c})})`);
    // CDP input is trusted by Chromium; JS-dispatched events are deliberately not.
    await action.call('Input.dispatchMouseEvent',{type:'mouseMoved',x:100,y:100});
    const point=await action.evaluate(`(()=>{const el=document.querySelector('.assistant:last-child p')||document.querySelector('.assistant:last-child');el.scrollIntoView({block:'center'});window.getSelection().removeAllRanges();const r=el.getBoundingClientRect();return {x:r.left+15,y:r.top+10}})()`);
    await action.call('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:2,...point});
    await action.call('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:2,...point});
    const trustedSelection=await action.evaluate('window.getSelection().toString()');
    assert.ok(trustedSelection.trim(),'trusted double click changes message selection');
    await until(()=>readClipboard()===trustedSelection,'trusted changed selection copied');
    await action.screenshot('alpha17-action-auto-copy-selection');
    await action.evaluate(`invoke('write_clipboard',{text:'alpha17-unchanged'})`);
    await action.evaluate(`document.querySelector('.assistant:last-child').dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1}))`);
    await sleep(150);assert.equal(readClipboard(),'alpha17-unchanged','untrusted/unchanged gesture cannot copy');
    await chat.evaluate(`invoke('get_config').then(c=>{c.autoCopyChatSelection=true;c.autoCopyActionSelection=false;return invoke('save_config',{config:c})})`);
    await chat.evaluate('showChat()');
    await until(() => chat.evaluate('document.querySelector("#settings-view").hidden && !!document.querySelector(".assistant p")'), 'chat view visible for chat auto-copy');
    const chatPoint=await chat.evaluate(`(()=>{const el=document.querySelector('.assistant p');el.scrollIntoView({block:'center'});window.getSelection().removeAllRanges();const r=el.getBoundingClientRect();return {x:r.left+15,y:r.top+10}})()`);
    await chat.call('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:2,...chatPoint});
    await chat.call('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:2,...chatPoint});
    const chatSelection=await chat.evaluate('window.getSelection().toString()');
    assert.ok(chatSelection.trim(),'trusted double click changes chat message selection');
    await until(()=>readClipboard()===chatSelection,'chat selection copies independently');
    await chat.screenshot('alpha17-chat-auto-copy-selection');
    await chat.evaluate(`invoke('write_clipboard',{text:'alpha17-keyboard'});document.activeElement.blur()`);
    await chat.call('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39,modifiers:8});
    await chat.call('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39,modifiers:8});
    const keyboardSelection=await chat.evaluate('window.getSelection().toString()');
    assert.notEqual(keyboardSelection,chatSelection);assert.ok(keyboardSelection.trim());
    await until(()=>readClipboard()===keyboardSelection,'keyboard-extended message selection copies');
    await chat.evaluate(`invoke('write_clipboard',{text:'alpha17-input'});const input=document.querySelector('#inp');input.value='input must not auto-copy';input.focus();input.select()`);
    await chat.call('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});
    await chat.call('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2});
    await sleep(150);assert.equal(readClipboard(),'alpha17-input','editable selection preserves clipboard');
    await chat.evaluate(`document.querySelector('#inp').value='';document.querySelector('#inp').blur()`);
    await action.evaluate(`invoke('write_clipboard',{text:'alpha17-action-disabled'})`);
    await action.call('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:2,...point});
    await action.call('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:2,...point});
    await sleep(150);assert.equal(readClipboard(),'alpha17-action-disabled','chat preference never enables action copying');
    await action.evaluate(`invoke('save_config',{config:${JSON.stringify(copyConfig)}})`);
    await action.evaluate('document.querySelector("#copy").click()');
    await until(() => action.evaluate('document.querySelector("#copy").title === "已复制"'), 'copy latest answer');
  } finally { clipboard.stdin.end('\n'); await clipDone; }
  assert.equal(Buffer.from(clipOutput.trim().split(/\r?\n/).at(-1), 'base64').toString('utf8'), followAnswer, 'copy the latest raw answer, not the first answer or rendered HTML');
  await action.evaluate('document.querySelector("#out").scrollTop = document.querySelector("#out").scrollHeight');
  await action.screenshot('parity-action-followup');
  await action.evaluate('document.querySelector("#inp").value="fixture-fail"; send()');
  await until(() => action.evaluate('!document.querySelector("#err").hidden'), 'action error');
  assert.ok(await action.evaluate('document.querySelector("#err").textContent.includes("503")'));
  await action.screenshot('parity-action-error');
  await action.evaluate('document.querySelector("#regen").click()');
  await until(() => action.evaluate('!document.querySelector("#regen").disabled && !!document.querySelector("#out .diagram svg")'), 'regeneration complete');
  await checkActionPin(true);
  const actionRows = await action.evaluate(`window.__TAURI__.core.invoke('list_sessions').then(rows => rows.filter(r => r.source === 'action'))`);
  assert.equal(actionRows.length, 2, 'regeneration creates a new action session');
  assert.deepEqual(requests.at(-1).messages, [{role:'user',content:seed}], 'regeneration starts from original prompt, not follow-ups');
  const oldAction = await action.evaluate(`window.__TAURI__.core.invoke('get_session', {id:${JSON.stringify(actionSid)}})`);
  assert.deepEqual(oldAction.messages.slice(0,4), originalAction.messages, 'old conversation retained unchanged');
  await chat.evaluate(`openS(${JSON.stringify(actionSid)})`);
  await until(() => chat.evaluate('document.querySelectorAll(".assistant .diagram svg").length === 2'), 'action history reopens in chat');
  assert.equal(await action.evaluate('document.querySelector("#inp").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))'), true, 'input keeps native context menu');
  assert.equal(await action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), true);
  assert.equal(await action.evaluate('document.querySelector(".assistant").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))'), false,'message context menu is handled even without associated actions');
  assert.equal(await action.evaluate('document.querySelector(".ma-menu")===null'),true,'no empty menu and no implicit Copy action');
  assert.equal(await action.evaluate('const range=document.createRange(); range.selectNodeContents(document.querySelector("#out h2")); window.getSelection().removeAllRanges(); window.getSelection().addRange(range); document.querySelector("#out").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))'), true, 'selected answer keeps native copy menu');
  assert.equal(await action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), true);
  assert.equal(await action.evaluate('window.getSelection().removeAllRanges(); document.querySelector(".hdr").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))'), true, 'header right click is not a close gesture');
  assert.equal(await action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), true);
  assert.equal(await action.evaluate('document.querySelector("#out").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}))'), false, 'only blank output background closes');
  await until(() => action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible().then(v=>!v)'), 'right click hides action');
  await checkActionPin(true);
  await action.evaluate("invoke('show_action')");await checkActionPin(true);
  await action.evaluate('togglePin()');await checkActionPin(false);
  await action.evaluate('closeAction()');
  assert.equal(await action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), false, 'action close hides without ACL error');

  // ---------- Freeform action: no auto-send, first turn is quoted selection + typed instruction ----------
  {
    const before = requestCount;
    const action = await page('action');
    await action.evaluate(`window.__TAURI__.core.invoke('run_action', {actionId:'freeform', selectedText:'freeform target'})`);
    await until(() => action.evaluate('typeof item !== "undefined" && !!item && item.awaitingInput === true').catch(() => false), 'freeform init defers to input');
    assert.equal(requestCount, before, 'freeform init sends no request');
    assert.equal(await action.evaluate('document.activeElement.id'), 'inp', 'freeform focuses the instruction input');
    assert.equal(await action.evaluate('document.querySelector("#send").disabled'), true, 'empty instruction keeps send disabled');
    assert.equal(await action.evaluate('document.querySelector("#regen").disabled'), true, 'regen unavailable before first send');
    assert.equal(await action.evaluate('!!document.querySelector(".m.user")'), true, 'quoted selection shown as pending context');
    await action.screenshot('freeform-awaiting-input');
    await action.evaluate(`document.querySelector('#inp').value='总结这段文字'; updateControls(); send()`);
    await until(() => action.evaluate('!!document.querySelector(".assistant") && !busy'), 'freeform first turn completes');
    const reqs = await action.evaluate('window.__TAURI__.core.invoke("get_session",{id:sid}).then(s=>s.messages[0].content)');
    assert.equal(reqs, '> freeform target\n\n总结这段文字', 'first message is quoted selection plus instruction');
    await action.evaluate(`document.querySelector('#inp').value='再短一点'; updateControls(); send()`);
    await until(() => action.evaluate('document.querySelectorAll(".assistant").length === 2 && !busy'), 'freeform follow-up reuses session');
    await action.evaluate('closeAction()');
    assert.equal(await action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), false, 'freeform window hides normally');
    console.log('PASS: freeform action defers first send, quotes selection with typed instruction, reuses session for follow-ups.');
  }
  const beforeReopen = requestCount;
  const answerBeforeReopen = await action.evaluate('document.querySelector("#out").textContent');
  await until(() => chat.evaluate('!document.querySelector("#action").hidden'), 'return-to-action entry appears after first action');
  await checkIconControls(chat, {action:'划词回答',send:'发送',save:'存到 Obsidian'}, '消息');
  await chat.screenshot('parity-chat-action-entry');
  await chat.evaluate('document.querySelector("#action").click()');
  await until(() => action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), 'current answer reopened from chat');
  assert.equal(await action.evaluate('document.querySelector("#out").textContent'), answerBeforeReopen);
  assert.equal(requestCount, beforeReopen, 'reopen must not send another AI request');
  await chat.evaluate('document.querySelector("#action").click()');
  await until(() => action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible().then(v=>!v)'), 'second action-icon click hides the action window');
  assert.equal(requestCount, beforeReopen, 'hiding the action window sends no AI request');
  await chat.evaluate('document.querySelector("#action").click()');
  await until(() => action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), 'third action-icon click shows the action window');
  assert.equal(await action.evaluate('document.querySelector("#out").textContent'), answerBeforeReopen, 'toggle preserves the current answer');
  await action.evaluate('document.querySelector("#out").scrollTop=0');
  await action.screenshot('parity-action-reopened');
  const hostile = '<img src=x onerror="window.__markdownAttackExecuted=true">\n\n[jump](javascript:alert(1))';
  await action.evaluate(`MarkdownView.render(document.querySelector('#out'), ${JSON.stringify(hostile)}, true)`);
  assert.deepEqual(await action.evaluate('({active: !!document.querySelector("#out img, #out a"), executed: !!window.__markdownAttackExecuted, text: document.querySelector("#out").textContent})'),
    { active: false, executed: false, text: hostile.replace('\n\n', '\n') });
  for (const source of ['invalid diagram!!!', 'graph LR\n A -->']) {
    await action.evaluate(`MarkdownView.render(document.querySelector('#out'), ${JSON.stringify('```mermaid\n' + source + '\n```')}, true)`);
    assert.equal(await action.evaluate('document.querySelector("#out pre").textContent'), source);
    assert.equal(await action.evaluate('document.body.textContent.includes("Syntax error in text")'), false, 'failed diagrams must not leave visible error layers outside the answer');
  }
  await chat.evaluate('showSettings()');
  await until(() => chat.evaluate('!document.querySelector("#settings-view").hidden'), 'settings accessible in chat');
  await until(() => settings.evaluate('!!document.querySelector("#provs input")'), 'settings form loaded');
  assertSingleTaskbarEntry();
  await chat.evaluate('document.querySelector("#back-chat").click()');
  await main.evaluate('window.__TAURI__.core.invoke("show_settings")');
  await until(() => chat.evaluate('!document.querySelector("#settings-view").hidden'), 'diagnostic settings command routes to chat page');
  assertSingleTaskbarEntry();
  assert.equal(await settings.evaluate('getComputedStyle(document.body).backgroundColor'), 'rgb(255, 255, 255)');
  await settings.evaluate('document.querySelector("#tab-ai").click(); document.querySelector("#content").scrollTop=0');
  await settings.screenshot('parity-settings');
  await chat.call('Emulation.setDeviceMetricsOverride', {width:480,height:640,deviceScaleFactor:1,mobile:false});
  assert.equal(await settings.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'embedded form fits narrow chat');
  await settings.screenshot('parity-settings-narrow');
  await chat.call('Emulation.clearDeviceMetricsOverride');
  await settings.evaluate('document.querySelector("#tab-mcp").click(); addMcp()');
  await settings.screenshot('parity-settings-mcp');
  await chat.evaluate('document.querySelector("#back-chat").click()');
  const toolbar = await page('toolbar');
  assert.equal(await toolbar.evaluate('getComputedStyle(document.body).backgroundColor'), 'rgba(28, 28, 32, 0.9)', 'toolbar stays dark');
  assert.deepEqual(await toolbar.evaluate('[...document.querySelectorAll("button[data-id]")].map(b => b.dataset.id)'), ['search','keep','freeform']);
  await toolbar.evaluate('window.__TAURI__.core.invoke("show_toolbar", {x:100,y:100})');
  await toolbar.screenshot('parity-toolbar-actions');
  await toolbar.evaluate('hide()');
  for (const id of ['disabled', 'missing']) assert.equal(await action.evaluate(`window.__TAURI__.core.invoke('run_action', {actionId:${JSON.stringify(id)},selectedText:'source'}).then(() => false, () => true)`), true);
  assert.equal(await action.evaluate(`window.__TAURI__.core.invoke('run_action', {actionId:'keep',selectedText:'  '}).then(() => false, () => true)`), true);
  assert.equal(await toolbar.evaluate(`window.__TAURI__.core.invoke('open_search', {url:'javascript:alert(1)'}).then(() => false, () => true)`), true);
  // Current-session deletion uses the actual sidebar button and clears the view.
  await chat.evaluate('document.querySelector(".sitem.on .delete").click()');
  await until(() => chat.evaluate(`![...document.querySelectorAll('.sitem')].some(e => e.dataset.id === ${JSON.stringify(actionSid)}) && document.querySelectorAll('.m').length === 0`), 'history deletion');
  await chat.evaluate('document.querySelector("#inp").value="fixture-fail"; send()');
  await until(() => chat.evaluate('!document.querySelector("#err").hidden'), 'HTTP error surfaced');
  await chat.screenshot('parity-chat-error');
  assert.ok(await chat.evaluate('document.querySelector("#err").textContent.includes("503")'));
  await chat.evaluate('document.querySelector("#inp").value="恢复测试"; send()');
  await until(() => chat.evaluate('!!document.querySelector(".assistant .diagram svg")'), 'send after error');
  assert.equal(await chat.evaluate('document.querySelector("#err").hidden'), true);
  await settings.evaluate(`invoke('get_config').then(c => {c.aiProviders[0].name='Edited';return invoke('save_config',{config:c})})`);
  const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(saved.chatHotkey, config.chatHotkey, 'settings never writes a default or overrides disk hotkey');
  for (const key of ['promptProfiles', 'future', 'obsidian']) assert.deepEqual(saved[key], config[key]);
  assert.deepEqual(saved.actionItems.map(({mcpServerIds,mcpRetrieval,...a})=>a),config.actionItems);
  assert.ok(saved.actionItems.every(a=>!a.mcpServerIds.length && !a.mcpRetrieval),'legacy actions remain tool-free');
  // Edit through the actual form, save, and verify toolbar hot reload and disk preservation.
  await chat.evaluate('showSettings()');
  await until(() => chat.evaluate('!document.querySelector("#settings-view").hidden'), 'edit integrated form');
  await settings.evaluate('load()');
  await settings.evaluate(`document.querySelector('#tab-actions').click(); addAction();
    const cards = [...document.querySelectorAll('#actions .prov')], card = cards.at(-1);
    card.querySelector('input').value = '新译法 <safe>'; card.querySelector('input').dispatchEvent(new Event('input'));
    card.querySelector('textarea').value = '请改写 {{text}}'; card.querySelector('textarea').dispatchEvent(new Event('input'));
    document.querySelector('#actions [data-id="keep"]').open=true; document.querySelector('#actions [data-id="keep"] input[type=checkbox]').click();
    [...card.querySelectorAll('button')].find(b=>b.textContent==='上移').click(); document.querySelector('#actions-heading').scrollIntoView(); save();`);
  await until(() => settings.evaluate('document.querySelector("#msg").textContent === "已保存"'), 'actions saved');
  await until(() => toolbar.evaluate('!document.querySelector("button[data-id=keep]") && document.querySelectorAll("button[data-id]").length === 3'), 'toolbar hot reload');
  const actionConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const added = actionConfig.actionItems.find(a => a.name === '新译法 <safe>');
  assert.ok(added); assert.equal(added.prompt, '请改写 {{text}}');
  assert.equal(actionConfig.actionItems.find(a => a.id === 'keep').enabled, false);
  assert.deepEqual(actionConfig.actionItems.find(a => a.id === 'keep').future, {keep:11});
  assert.deepEqual(actionConfig.actionItems.map(a => a.id), ['search','keep','freeform',added.id,'disabled']);
  assert.equal(await settings.evaluate('document.querySelectorAll("#actions safe").length'), 0, 'action names are inert text');
  await settings.screenshot('parity-settings-actions');
  await settings.evaluate(`document.querySelector('#actions [data-id="${added.id}"]').scrollIntoView({block:'start'})`);
  await settings.screenshot('parity-settings-action-custom');
  await toolbar.evaluate('window.__TAURI__.core.invoke("show_toolbar", {x:100,y:100})');
  await toolbar.screenshot('parity-toolbar-actions-edited');
  await toolbar.evaluate('hide()');
  await action.evaluate('togglePin()');
  await action.evaluate(`window.__TAURI__.core.invoke('run_action', {actionId:${JSON.stringify(added.id)},selectedText:'新选区'})`);
  await until(() => action.evaluate('!document.querySelector("#regen").disabled && document.querySelector("#aid").textContent === "新译法 <safe>"'), 'new custom action executes');
  await checkActionPin(true);
  await action.evaluate('togglePin()');await checkActionPin(false);
  console.log('PASS: action pin native topmost on/off, accessible state, rapid clicks, pinned drag/hide/show/regeneration/action change; chat unaffected.');
  assert.deepEqual(requests.at(-1).messages, [{role:'user',content:'> 新选区\n\n请改写 新选区'}]);
  await action.evaluate('document.querySelector("#out").scrollTop = 0');
  await action.call('Emulation.setDeviceMetricsOverride', {width:360,height:500,deviceScaleFactor:1,mobile:false});
  assert.equal(await action.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
  await action.screenshot('parity-action-narrow');
  await action.call('Emulation.clearDeviceMetricsOverride');
  await settings.evaluate(`document.querySelector('#actions [data-id="${added.id}"] .del').click(); save()`);
  await until(() => toolbar.evaluate('document.querySelectorAll("button[data-id]").length === 2'), 'deleted action removed');
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).actionItems.some(a => a.id === added.id), false);
  assert.equal(await settings.evaluate('document.querySelector("#actions [data-id=search] .del").disabled'), true);
  if (process.env.TAURI_CONTEXT_APPS === '1') {
    // The browser uses a disposable profile. CDP creates selections only in this fixture;
    // production context must travel through the real MV3 content/background scripts and HTTP.
    await action.evaluate(`window.__TAURI__.core.invoke('get_config').then(c => {c.actionItems.find(a => a.id==='keep').enabled=true;return window.__TAURI__.core.invoke('save_config',{config:c})})`);
    const extension = path.join(profile, 'extension'); fs.cpSync(path.join(root, 'extension'), extension, {recursive:true});
    const background = path.join(extension, 'background.js');
    fs.writeFileSync(background, fs.readFileSync(background, 'utf8').replaceAll('localhost:9527', contextAddress));
    const browserProfile = path.join(profile, 'chrome');
    browserChild = spawn(process.env.TAURI_TEST_BROWSER || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', [
      '--user-data-dir='+browserProfile, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
      '--disable-sync', '--enable-unsafe-extension-debugging', '--remote-debugging-pipe',
      `http://127.0.0.1:${port}/context-fixture`
    ], {stdio:['ignore','ignore','ignore','pipe','pipe']});
    // Extension installation is deliberately available only on Chrome's pipe transport.
    const loaded = await new Promise((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => reject(new Error('Chrome pipe extension installation timeout')), 20000);
      browserChild.stdio[4].on('data', chunk => {
        buffer += chunk.toString();
        let end;
        while ((end = buffer.indexOf('\0')) !== -1) {
          const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
          if (message.id !== 1) continue;
          clearTimeout(timer);
          if (message.error) reject(new Error(JSON.stringify(message.error))); else resolve(message.result);
        }
      });
      browserChild.stdio[3].write(JSON.stringify({id:1,method:'Extensions.loadUnpacked',params:{path:extension}})+'\0');
    });
    const browserPort = await until(() => {
      try { return Number(fs.readFileSync(path.join(browserProfile, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch { return false; }
    }, 'isolated browser debugging port');
    const browserTargets = () => fetch(`http://127.0.0.1:${browserPort}/json/list`).then(r => r.json());
    const target = await until(async () => (await browserTargets()).find(t => t.url.includes('/context-fixture')), 'isolated browser fixture');
    browserPage = await connect(target); clients.push(browserPage);
    // Built-in Chrome extensions also have workers; require the exact loaded companion ID.
    const workerTarget = await until(async () => (await browserTargets()).find(t => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${loaded.id}/`)), 'real MV3 extension loaded');
    const worker = await connect(workerTarget); clients.push(worker);
    await worker.call('Runtime.enable'); await browserPage.call('Runtime.enable');
    await until(() => worker.evaluate('typeof chrome !== "undefined" && !!chrome.runtime'), 'extension worker runtime initialized');
    assert.equal(await worker.evaluate('chrome.runtime.getManifest().name'), 'Select2AI Context Bridge');
    await browserPage.call('Page.reload');
    await until(() => browserPage.evaluate('!!document.querySelector("#selected")'), 'content script fixture reload');
    await sleep(500);
    await browserPage.evaluate(`const range=document.createRange();range.selectNodeContents(document.querySelector('#selected'));getSelection().removeAllRanges();getSelection().addRange(range)`);
    let pushed;
    try {
      pushed = await until(async () => {
        const snapshot = await (await fetch(`http://${contextAddress}/context`)).json();
        return snapshot.selectedText === 'RiverlightChrome选区' && snapshot;
      }, 'Chrome content → background → Tauri HTTP push');
    } catch (error) {
      const diagnostics = {page:await browserPage.evaluate('({selected:getSelection().toString(),url:location.href})'),
        worker:await worker.evaluate('({manifest:chrome.runtime.getManifest().name,url:typeof SELECT2AI_URL === "undefined" ? null:SELECT2AI_URL,latest:typeof lastContext === "undefined" ? null:lastContext})'),
        ping:await worker.evaluate(`fetch(${JSON.stringify('http://'+contextAddress+'/ping')}).then(async r => ({status:r.status,body:await r.text()})).catch(e=>String(e))`),
        pageEvents:browserPage.events, workerEvents:worker.events};
      fs.writeFileSync(path.join(artifacts,'context-chrome-diagnostics.json'), JSON.stringify(diagnostics,null,2));
      console.error(JSON.stringify(diagnostics)); throw error;
    }
    assert.equal(pushed.source, 'chrome-extension');
    assert.equal(pushed.contextText, 'RiverlightChrome选区 is a tram stop, not a company.\n\nBefore: the copper bridge.\n\nAfter: the river district.');
    await browserPage.call('Page.bringToFront');
    const ps = source => execFileSync('powershell.exe', ['-NoProfile','-EncodedCommand', Buffer.from("$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;"+source,'utf16le').toString('base64')], {encoding:'utf8',windowsHide:true}).trim();
    // Click only the disposable source window's title bar, without synthetic Alt menus.
    const focusNative = `
      Add-Type -AssemblyName System.Windows.Forms
      Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class Focus{[StructLayout(LayoutKind.Sequential)]public struct Rect{public int Left,Top,Right,Bottom;}[DllImport("user32.dll")]public static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int hgt,uint flags);[DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out Rect r);[DllImport("user32.dll")]public static extern void mouse_event(uint flags,uint x,uint y,uint data,UIntPtr extra);[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();}'
      $saved=[Windows.Forms.Cursor]::Position;$rect=New-Object Focus+Rect
      try {
        [Focus]::SetWindowPos($target,[IntPtr](-1),0,0,0,0,0x43)|Out-Null
        [Focus]::GetWindowRect($target,[ref]$rect)|Out-Null
        [Windows.Forms.Cursor]::Position=New-Object Drawing.Point(($rect.Left+($rect.Right-$rect.Left)/2),($rect.Top+12))
        [Focus]::mouse_event(2,0,0,0,[UIntPtr]::Zero);[Focus]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
        Start-Sleep -Milliseconds 200
        [Focus]::GetForegroundWindow() -eq $target
      } finally {[Focus]::SetWindowPos($target,[IntPtr](-2),0,0,0,0,3)|Out-Null;[Windows.Forms.Cursor]::Position=$saved}
    `;
    const focusBrowser = () => ps(`$target=(Get-Process -Id ${browserChild.pid}).MainWindowHandle;`+focusNative);
    assert.equal(focusBrowser(), 'True', 'source browser must really be foreground, not merely its active tab');
    let beforeContext = requestCount;
    await action.evaluate(`window.__TAURI__.core.invoke('run_action', {actionId:'keep',selectedText:'RiverlightChrome选区'})`);
    await until(() => requestCount > beforeContext, 'Chrome contextual request started');
    await until(() => action.evaluate('!document.querySelector("#regen").disabled'), 'Chrome contextual action completed');
    assert.equal(await action.evaluate('document.querySelector("#context-source").textContent'), 'chrome-extension');
    assert.equal(await action.evaluate('document.querySelector("#context-text").textContent'), pushed.contextText);
    assert.equal(requests.at(-1).messages[0].content, '> RiverlightChrome选区\n\n请解释 RiverlightChrome选区\n\n上下文（用于理解选中内容）：\n'+pushed.contextText);
    await action.evaluate('document.querySelector("#context-panel").hidden===false || document.querySelector(\'#action-status\').dispatchEvent(new MouseEvent("click",{bubbles:true}))');
    await action.evaluate('document.querySelector("#context-panel").open=false; document.querySelector("#out").scrollTop=0');
    await action.screenshot('parity-context-default');
    await action.evaluate('document.querySelector("#context-panel").open=true; document.querySelector("#out").scrollTop=0');
    await action.screenshot('parity-context-chrome');
    assert.equal(await action.evaluate('document.querySelector("#out").scrollTop=document.querySelector("#out").scrollHeight; document.querySelector("#out").scrollTop>0 && document.querySelector("#out").getBoundingClientRect().bottom <= document.querySelector(".in").getBoundingClientRect().top'), true, 'expanded context leaves a separate scrollable answer above composer');
    await action.screenshot('parity-context-scrolled');
    await action.call('Emulation.setDeviceMetricsOverride', {width:360,height:500,deviceScaleFactor:1,mobile:false});
    assert.equal(await action.evaluate('document.documentElement.scrollWidth<=innerWidth && document.querySelector("#out").clientHeight>100 && document.querySelector("#send").getBoundingClientRect().bottom<=innerHeight'), true, 'expanded context fits narrow window with accessible answer and composer');
    await action.screenshot('parity-context-narrow');
    await action.call('Emulation.clearDeviceMetricsOverride');
    await browserPage.call('Page.bringToFront');
    assert.equal(focusBrowser(), 'True');
    beforeContext = requestCount;
    await action.evaluate(`window.__TAURI__.core.invoke('run_action', {actionId:'keep',selectedText:'unrelated selection'})`);
    await until(() => requestCount > beforeContext, 'mismatched selection request started');
    await until(() => action.evaluate('!document.querySelector("#regen").disabled'), 'mismatched context rejected');
    assert.equal(await action.evaluate('document.querySelector("#context-panel").hidden'), true);
    assert.equal(requests.at(-1).messages[0].content, '> unrelated selection\n\n请解释 unrelated selection');
    await browserPage.call('Browser.close'); browserPage = null;

    const wordSetup = JSON.parse(ps(`
      $created=$false;try{$w=[Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application')}catch{$w=New-Object -ComObject Word.Application;$created=$true}
      $w.Visible=$true;$oldName='';$start=0;$end=0
      if($w.Documents.Count -gt 0){$oldName=$w.ActiveDocument.Name;$start=$w.Selection.Start;$end=$w.Selection.End}
      $doc=$w.Documents.Add();$doc.Content.Text="Unrelated first paragraph.\rRiverlightWord选区 is a tram stop beside the copper bridge.\rUnrelated last paragraph."
      @{name=$doc.Name;oldName=$oldName;start=$start;end=$end;created=$created;index=$doc.Content.Text.IndexOf('RiverlightWord选区')}|ConvertTo-Json -Compress`));
    const name = wordSetup.name.replaceAll("'", "''"), old = wordSetup.oldName.replaceAll("'", "''");
    try {
      await action.evaluate(`window.__TAURI__.core.invoke('get_config').then(c => {c.actionItems.find(a=>a.id==='keep').prompt=${JSON.stringify('选区：{{text}}\n语境：{{context}}\n请解释。')};return window.__TAURI__.core.invoke('save_config',{config:c})})`);
      assert.equal(ps(`$w=[Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application');$doc=$w.Documents.Item('${name}');$doc.Activate();$doc.Range(${wordSetup.index},${wordSetup.index+'RiverlightWord选区'.length}).Select();$target=[IntPtr]$w.ActiveWindow.Hwnd;`+focusNative), 'True', 'Word source document must be foreground');
      beforeContext = requestCount;
      await action.evaluate(`window.__TAURI__.core.invoke('run_action', {actionId:'keep',selectedText:'RiverlightWord选区'})`);
      await until(() => requestCount > beforeContext, 'Word contextual request started');
      await until(() => action.evaluate('!document.querySelector("#regen").disabled'), 'Word contextual action completed');
      assert.equal(await action.evaluate('document.querySelector("#context-source").textContent'), 'word-paragraph');
      assert.equal(requests.at(-1).messages[0].content, '> RiverlightWord选区\n\n选区：RiverlightWord选区\n语境：RiverlightWord选区 is a tram stop beside the copper bridge.\n请解释。');
      await action.evaluate('document.querySelector(\'#action-status\').dispatchEvent(new MouseEvent("click",{bubbles:true}))');
      await action.evaluate('document.querySelector("#context-panel").open=true; document.querySelector("#out").scrollTop=0');
      await action.screenshot('parity-context-word');
      await action.evaluate('regenerate()');
      await until(() => action.evaluate('!document.querySelector("#regen").disabled'), 'context retained during regeneration');
      assert.ok(requests.at(-1).messages[0].content.includes('tram stop beside the copper bridge.'));
    } finally {
      ps(`$w=[Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application');$w.Documents.Item('${name}').Close(0);if('${old}'){$doc=$w.Documents.Item('${old}');$doc.Activate();$doc.Range(${wordSetup.start},${wordSetup.end}).Select()};if($${wordSetup.created}){$w.Quit(0)}`);
    }
    console.log('PASS: real Chrome MV3 push → Tauri contextual action; mismatched selection rejected; real Word paragraph → prompt → answer; regeneration retains captured context.');
  }
  // Profile → tool advertisement → real local MCP execution → result-fed answer.
  await chat.evaluate(`invoke('get_config').then(c=>{c.mcpServers=[
    {id:'math',name:'本地计算',enabled:true,transport:'http',url:'http://127.0.0.1:${port}/mcp-math'},
    {id:'other',name:'未关联服务器',enabled:true,transport:'http',url:'http://127.0.0.1:${port}/mcp-other'},
    {id:'off',name:'停用服务器',enabled:false,transport:'http',url:'http://127.0.0.1:${port}/mcp-off'}
  ];return invoke('save_config',{config:c})})`);
  await chat.evaluate('showSettings()');
  await settings.evaluate(`load().then(()=>{setTab('profiles');addProfile();const card=document.querySelector('#profiles > details:last-child');
    for(const [key,value] of Object.entries({name:'MCP 研究',systemPrompt:'Use only configured tools.',userPromptTemplate:'任务：{{text}}',modelOverride:'tool-model'})){
      const input=card.querySelector('[data-field='+key+']');input.value=value;input.dispatchEvent(new Event('input'));
    }
    card.querySelector('[data-server=math]').click();card.querySelector('input[type=radio]').click();return save();})`);
  const mcpProfile=JSON.parse(fs.readFileSync(configPath,'utf8')).promptProfiles.at(-1);
  assert.deepEqual(mcpProfile.mcpServerIds,['math']);
  await settings.evaluate('load().then(()=>setTab("profiles"))');
  assert.equal(await settings.evaluate('document.querySelector("#profiles > details:last-child [data-server=math]").checked'),true,'association survives saved reload');
  await settings.evaluate('document.querySelector("#profiles > details:first-child").open=false;document.querySelector("#profiles > details:last-child").open=true;document.querySelector("#profiles > details:last-child [data-group=resources]").open=true');
  await settings.screenshot('mcp-profile-settings');
  await settings.evaluate('document.querySelector("#profiles > details:last-child [data-server=math]").scrollIntoView({block:"center"})');
  await settings.screenshot('mcp-profile-association');
  await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:640,deviceScaleFactor:1,mobile:false});
  assert.equal(await settings.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
  await settings.screenshot('mcp-profile-settings-narrow');
  await chat.call('Emulation.clearDeviceMetricsOverride');
  await chat.evaluate('showChat();newSession()');
  assert.equal(await chat.evaluate('document.querySelector("#profile").value'),mcpProfile.id);
  assert.equal(await chat.evaluate('document.querySelector("#mcp-info").textContent'),'MCP：本地计算');
  await chat.screenshot('chat-icons-default');
  assert.equal(await chat.evaluate('document.querySelector("#profile-button, #profile-menu")===null'),true,'chat no longer exposes a Profile icon/popover');
  const configBeforeQuick=fs.readFileSync(configPath,'utf8');
  const nameBeforeQuick=await settings.evaluate('document.querySelectorAll("#provs input")[1].value');
  await settings.evaluate('document.querySelectorAll("#provs input")[1].value="Unsaved quick-choice draft";document.querySelectorAll("#provs input")[1].dispatchEvent(new Event("change"))');
  await chat.evaluate('showSettings()');
  await until(()=>chat.evaluate('!document.querySelector("#settings-view").hidden'),'first click opens settings with immediately visible choices');
  assert.equal(await chat.evaluate('document.querySelector("#profile-choices button").getBoundingClientRect().height>0'),true);
  await settings.evaluate('setTab("ai");document.querySelector("#content").scrollTop=0');
  await chat.screenshot('settings-profile-quick');
  await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:640,deviceScaleFactor:1,mobile:false});
  assert.equal(await chat.evaluate('document.documentElement.scrollWidth<=innerWidth && document.querySelector("#settings-frame").clientHeight>150'),true,'quick choices leave usable narrow settings content');
  await chat.screenshot('settings-profile-quick-narrow');
  await chat.call('Emulation.clearDeviceMetricsOverride');
  await chat.evaluate('document.querySelector("#profile-choices button").click()');
  await until(()=>chat.evaluate('!profileSwitching && document.querySelector("#profile").value==="keep" && document.querySelector("#msgs").children.length===0 && document.querySelector("#settings-view").hidden'),'second click starts a fresh conversation and returns to chat');
  assert.equal(await chat.evaluate('sid===null && document.activeElement.id==="inp"'),true,'fresh chat focuses composer');
  assert.equal(fs.readFileSync(configPath,'utf8'),configBeforeQuick,'quick choice never saves configuration/drafts');
  assert.equal(await settings.evaluate('document.querySelectorAll("#provs input")[1].value'),'Unsaved quick-choice draft','settings draft survives choice');
  await settings.evaluate(`document.querySelectorAll('#provs input')[1].value=${JSON.stringify(nameBeforeQuick)};document.querySelectorAll('#provs input')[1].dispatchEvent(new Event('change'))`);
  assert.equal(await chat.evaluate('document.querySelector("#profile").value'),'keep');
  await chat.evaluate('showSettings();document.querySelector("#profile-choices button:last-child").focus()');
  assert.equal(await chat.evaluate('document.activeElement===document.querySelector("#profile-choices button:last-child")'),true);
  await chat.call('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',text:'\r',unmodifiedText:'\r',windowsVirtualKeyCode:13});
  await chat.call('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  await until(()=>chat.evaluate(`!profileSwitching && document.querySelector('#profile').value===${JSON.stringify(mcpProfile.id)} && document.querySelector('#settings-view').hidden`),'keyboard-activated research profile selection');
  assert.equal(await chat.evaluate('document.querySelector("#profile").value'),mcpProfile.id);
  const startMcp=mcpCalls.length;
  await chat.evaluate('document.querySelector("#inp").value="mcp-success";send()');
  assert.equal(await chat.evaluate('[...document.querySelectorAll("#profile-choices button")].every(b=>b.disabled)'),true,'quick choices disabled while generating');
  const busyProfile=await chat.evaluate('document.querySelector("#profile").value');
  await chat.evaluate('showSettings();document.querySelector("#profile-choices button").click()');
  assert.equal(await chat.evaluate('document.querySelector("#profile").value'),busyProfile,'disabled choice cannot change running session');
  await chat.screenshot('settings-profile-quick-busy');
  await chat.evaluate('showChat()');
  await until(()=>chat.evaluate('document.querySelector("#session-status #progress-text").textContent.includes("调用中")'),'tool execution appears in the unified status bar');
  assert.equal(await chat.evaluate('document.querySelectorAll("#chat-view [role=status]").length'),1,'only one chat live status during tool execution');
  await chat.screenshot('mcp-tool-running');
  await until(()=>chat.evaluate('!document.querySelector("#profile").disabled'),'MCP final answer saved');
  assert.equal(await chat.evaluate('document.querySelector(".assistant").answerText'),'工具结果：46 · 中文 / 13 · 中文');
  assert.equal(requests.at(-1).model,'tool-model');
  assert.deepEqual(requests.at(-1).tools.map(t=>t.function.name),['calculate']);
  assert.deepEqual(requests.at(-1).messages[0],{role:'system',content:'Use only configured tools.'});
  assert.equal(requests.at(-1).messages.find(m=>m.role==='user').content,'任务：mcp-success');
  assert.deepEqual(requests.at(-1).messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['first','second']);
  assert.deepEqual(mcpCalls.slice(startMcp).filter(c=>c.method==='tools/call').map(c=>c.params.arguments),[{a:17,b:29,label:'中文'},{a:5,b:8}]);
  assert.ok(mcpCalls.every(c=>c.path==='/mcp-math'),'unselected and disabled servers are never contacted');
  const toolSession=await chat.evaluate('sid');
  const toolHistory=await chat.evaluate(`invoke('get_session',{id:${JSON.stringify(toolSession)}})`);
  assert.deepEqual(toolHistory.profileSnapshot,mcpProfile,'first send freezes the complete Profile');
  assert.equal(toolHistory.profileId,mcpProfile.id);assert.equal(toolHistory.messages.length,2);assert.equal(toolHistory.messages[1].content,'工具结果：46 · 中文 / 13 · 中文');
  await chat.screenshot('mcp-tool-complete');
  await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:640,deviceScaleFactor:1,mobile:false});
  assert.equal(await chat.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
  await chat.screenshot('mcp-chat-narrow');await chat.call('Emulation.clearDeviceMetricsOverride');
  await chat.evaluate(`invoke('get_config').then(c=>{const p=c.promptProfiles.find(p=>p.id===${JSON.stringify(mcpProfile.id)});p.systemPrompt='EDITED must not enter history';p.modelOverride='edited-model';p.mcpServerIds=['off'];return invoke('save_config',{config:c})})`);
  await chat.evaluate('newSession()');await chat.evaluate(`openS(${JSON.stringify(toolSession)})`);
  assert.equal(await chat.evaluate('document.querySelector("#profile").value'),mcpProfile.id);
  await chat.evaluate('document.querySelector("#inp").value="mcp-followup";send()');
  await until(()=>chat.evaluate('!document.querySelector("#profile").disabled'),'MCP follow-up');
  assert.equal(requests.at(-1).model,'tool-model','history retains frozen model and tool authorization');
  assert.deepEqual((await chat.evaluate(`invoke('get_session',{id:${JSON.stringify(toolSession)}})`)).profileSnapshot,toolHistory.profileSnapshot);
  await chat.evaluate(`invoke('get_config').then(c=>{Object.assign(c.promptProfiles.find(p=>p.id===${JSON.stringify(mcpProfile.id)}),${JSON.stringify(mcpProfile)});return invoke('save_config',{config:c})})`);
  assert.equal((await chat.evaluate(`invoke('get_session',{id:${JSON.stringify(toolSession)}})`)).messages.length,4);
  await action.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='keep').enabled=true;return invoke('save_config',{config:c})}).then(()=>invoke('run_action',{actionId:'keep',selectedText:'Action remains tool-free'}))`);
  await until(()=>action.evaluate('!document.querySelector("#regen").disabled'),'action remains unassociated in stage 1');
  assert.equal(requests.at(-1).tools,undefined,'default chat Profile must not implicitly authorize action tools');
  for(const [text,expected] of [['mcp-error',null],['mcp-unknown','未授权工具'],['mcp-loop','8 轮上限']]){
    await chat.evaluate('newSession()');const before=mcpCalls.filter(c=>c.method==='tools/call').length;
    await chat.evaluate(`document.querySelector('#inp').value=${JSON.stringify(text)};send()`);
    await until(()=>chat.evaluate('!document.querySelector("#profile").disabled'),text);
    if(expected) assert.ok(await chat.evaluate(`document.querySelector('#err').textContent.includes(${JSON.stringify(expected)})`));
    else assert.equal(await chat.evaluate('document.querySelector(".assistant").answerText'),'工具结果：已收到工具失败结果');
    if(text==='mcp-unknown') assert.equal(mcpCalls.filter(c=>c.method==='tools/call').length,before);
    if(text==='mcp-loop') assert.equal(mcpCalls.filter(c=>c.method==='tools/call').length-before,14);
  }
  await chat.evaluate('newSession()');
  await chat.evaluate(`document.querySelector('#profile').value='keep';profileInfo();document.querySelector('#inp').value='mcp-plain';send()`);
  await until(()=>chat.evaluate('!document.querySelector("#profile").disabled'),'plain profile remains tool-free');
  assert.equal(await chat.evaluate('document.querySelector(".assistant").answerText'),'普通回答，无工具');
  await chat.evaluate(`invoke('get_config').then(c=>{c.promptProfiles.find(p=>p.id===${JSON.stringify(mcpProfile.id)}).mcpServerIds=['off'];return invoke('save_config',{config:c})})`);
  const beforeOff=requestCount;
  await chat.evaluate('newSession()');await chat.evaluate('document.querySelector("#inp").value="mcp-disabled";send()');
  await until(()=>chat.evaluate('!document.querySelector("#profile").disabled'),'disabled association reports error');
  assert.ok(await chat.evaluate('document.querySelector("#err").textContent.includes("disabled")'));
  assert.equal(requestCount,beforeOff,'disabled MCP never reaches model');
  await chat.screenshot('mcp-disabled-error');
  // Restore a plain default so the remaining save/tray regression remains isolated.
  await chat.evaluate(`invoke('get_config').then(c=>{c.defaultProfileId='keep';return invoke('save_config',{config:c})})`);
  await chat.evaluate('newSession()');
  console.log('PASS: Profile association UI, tool routing and UTF-8/interleaved fragments, result-dependent answer, history/follow-up, RPC failure, unauthorized tools, 8-round limit, no tools and disabled association.');
  // Action tools are independent of chat Profiles; prerequisite retrieval is not
  // merely a prompt instruction or a model-decided tool call.
  await chat.evaluate(`invoke('get_config').then(c=>{c.mcpServers.push({id:'corpus',name:'本地双语语料',enabled:true,transport:'http',url:'http://127.0.0.1:${port}/mcp-corpus'});return invoke('save_config',{config:c})})`);
  await chat.evaluate('showSettings()');
  await settings.evaluate(`load().then(()=>{setTab('actions');const card=document.querySelector('#actions [data-id=keep]');card.open=true;card.querySelector('[data-server=math]').click();return save()})`);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath,'utf8')).actionItems.find(a=>a.id==='keep').mcpServerIds,['math']);
  const previousAction=await action.evaluate('sid');
  await action.evaluate(`invoke('run_action',{actionId:'keep',selectedText:'mcp-action-demand'})`);
  await until(()=>action.evaluate(`sid!==${JSON.stringify(previousAction)} && !busy`),'on-demand action tool loop');
  assert.equal(await action.evaluate('document.querySelector(".assistant").answerText'),'工具结果：46 · 中文 / 13 · 中文');
  assert.equal(requests.at(-1).model,'fixture','action must not inherit Profile model override');
  await action.screenshot('action-mcp-on-demand');
  await settings.evaluate(`load().then(()=>{setTab('actions');const card=document.querySelector('#actions [data-id=keep]');card.open=true;card.querySelector('[data-server=math]').click();card.querySelector('[data-server=corpus]').click();const mode=card.querySelector('[data-field=mcp-mode]');mode.value='retrieve';mode.dispatchEvent(new Event('change'));card.querySelector('button.test').click()})`);
  await until(()=>settings.evaluate('document.querySelector("#actions [data-id=keep] [data-field=retrieval-tool] option[value=search]")!==null'),'discover prerequisite search tool');
  const retrievalArgs={term:'{{text}}',mcp:'all',include_perplexity:false,max_hits:2,stop_on_first:false};
  await settings.evaluate(`(()=>{const card=document.querySelector('#actions [data-id=keep]');const tool=card.querySelector('[data-field=retrieval-tool]');tool.value='search';tool.dispatchEvent(new Event('change'));const args=card.querySelector('[data-field=retrieval-arguments]');args.value='broken JSON';args.dispatchEvent(new Event('input'));return save()})()`);
  assert.ok(await settings.evaluate('document.querySelector("#msg").textContent.includes("JSON")'),'invalid arguments must not save');
  await settings.evaluate(`(()=>{const args=document.querySelector('#actions [data-id=keep] [data-field=retrieval-arguments]');args.value=${JSON.stringify(JSON.stringify(retrievalArgs,null,2))};args.dispatchEvent(new Event('input'));return save()})()`);
  const retrievalAction=JSON.parse(fs.readFileSync(configPath,'utf8')).actionItems.find(a=>a.id==='keep');
  assert.deepEqual(retrievalAction.mcpServerIds,['corpus']);assert.deepEqual(retrievalAction.mcpRetrieval,{serverId:'corpus',toolName:'search',arguments:retrievalArgs});
  await settings.evaluate('load().then(()=>{setTab("actions");const card=document.querySelector("#actions [data-id=keep]");card.open=true;card.querySelector("[data-server=corpus]").scrollIntoView({block:"center"})})');
  await settings.screenshot('action-mcp-association');
  await settings.evaluate('document.querySelector("#actions [data-id=keep] [data-field=mcp-mode]").closest("label").scrollIntoView({block:"start"})');
  await settings.screenshot('action-mcp-settings');
  await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:700,deviceScaleFactor:1,mobile:false});
  await settings.screenshot('action-mcp-settings-narrow');
  assert.equal(await settings.evaluate('document.querySelector("#content").scrollWidth<=document.querySelector("#content").clientWidth'),true,'settings content must not scroll horizontally');
  await chat.call('Emulation.clearDeviceMetricsOverride');
  const retrievalText='retrieval-hit "投资价值"\n路径 C:\\语料 {{text}}';
  const beforeRetrieval=requestCount, beforeSearch=mcpCalls.filter(c=>c.method==='tools/call'&&c.path==='/mcp-corpus').length;
  await action.evaluate(`invoke('run_action',{actionId:'keep',selectedText:${JSON.stringify(retrievalText)}})`);
  await until(()=>action.evaluate('document.querySelector("#tool-status").textContent==="正在检索"'),'prerequisite progress');
  assert.equal(requestCount,beforeRetrieval,'no model call while retrieval is pending');
  await action.screenshot('action-retrieval-running');
  await until(()=>action.evaluate('!busy'),'prerequisite answer');
  const retrievalSid=await action.evaluate('sid');
  assert.equal(requestCount,beforeRetrieval+1,'one answer request, after prerequisite');
  assert.equal(mcpCalls.filter(c=>c.method==='tools/call'&&c.path==='/mcp-corpus').length,beforeSearch+1);
  assert.deepEqual(mcpCalls.filter(c=>c.method==='tools/call'&&c.path==='/mcp-corpus').at(-1).params.arguments,{...retrievalArgs,term:retrievalText});
  assert.equal(await action.evaluate('document.querySelector(".assistant").answerText'),'语料依据：investment merits（corpus.md:27）');
  assert.ok(await action.evaluate('document.querySelector("#retrieval-text").textContent.includes("corpus.md")'));
  await action.evaluate('document.querySelector("#retrieval-panel").open=true');await action.screenshot('action-retrieval-complete');
  await action.call('Emulation.setDeviceMetricsOverride',{width:360,height:580,deviceScaleFactor:1,mobile:false});
  await action.screenshot('action-retrieval-narrow');await action.call('Emulation.clearDeviceMetricsOverride');
  const persistedAction=await action.evaluate(`invoke('get_session',{id:${JSON.stringify(retrievalSid)}})`);
  const {future:ignoredFuture,...retrievalSnapshot}=retrievalAction;
  assert.deepEqual(persistedAction.actionContext,{actionId:'keep',actionName:retrievalAction.name,actionSnapshot:retrievalSnapshot,selectedText:retrievalText,mcpServerIds:['corpus'],retrieval:retrievalAction.mcpRetrieval});
  assert.equal(persistedAction.messages.length,2,'tool IO is not stored as conversation messages');
  // Edit the action after invocation: all continuations must use the saved snapshot.
  await action.evaluate(`invoke('get_config').then(c=>{const a=c.actionItems.find(a=>a.id==='keep');a.mcpServerIds=[];a.mcpRetrieval=null;return invoke('save_config',{config:c})})`);
  await action.evaluate('document.querySelector("#inp").value="换一个表述";send()');await until(()=>action.evaluate('!busy'),'retrieval follow-up');
  assert.equal(mcpCalls.filter(c=>c.method==='tools/call'&&c.path==='/mcp-corpus').at(-1).params.arguments.term,retrievalText);
  await action.evaluate('regenerate()');await until(()=>action.evaluate('!busy'),'retrieval regeneration');
  assert.notEqual(await action.evaluate('sid'),retrievalSid);assert.equal(mcpCalls.filter(c=>c.method==='tools/call'&&c.path==='/mcp-corpus').at(-1).params.arguments.term,retrievalText);
  await chat.evaluate(`showChat();openS(${JSON.stringify(retrievalSid)})`);
  assert.equal(await chat.evaluate('document.querySelector("#profile").hidden'),true,'action history cannot silently switch to a chat Profile');
  await chat.evaluate('document.querySelector("#inp").value="从历史继续";send()');await until(()=>chat.evaluate('!busy'),'retrieval from reopened history');
  assert.equal(await chat.evaluate('document.querySelector(".assistant:last-child").answerText'),'语料依据：investment merits（corpus.md:27）');
  await chat.screenshot('action-retrieval-history');
  await action.evaluate(`invoke('get_config').then(c=>{const a=c.actionItems.find(a=>a.id==='keep');a.mcpServerIds=['corpus'];a.mcpRetrieval=${JSON.stringify(retrievalAction.mcpRetrieval)};return invoke('save_config',{config:c})})`);
  for(const text of ['retrieval-empty','retrieval-rpc-fail','retrieval-app-fail','retrieval-tool-fail']) {
    const oldSid=await action.evaluate('sid'), count=requestCount;
    await action.evaluate(`invoke('run_action',{actionId:'keep',selectedText:${JSON.stringify(text)}})`);
    await until(()=>action.evaluate(`sid!==${JSON.stringify(oldSid)} && !busy`),text);
    if(text==='retrieval-empty') {
      assert.equal(requestCount,count+1);assert.equal(await action.evaluate('document.querySelector("#tool-status").textContent'),'未检索到匹配语料');
      assert.equal(await action.evaluate('document.querySelector(".assistant").answerText'),'未命中语料，不能声称有参考依据');await action.screenshot('action-retrieval-empty');
    } else {
      assert.equal(requestCount,count,'retrieval failures must prevent AI requests');assert.equal(await action.evaluate('document.querySelector("#err").hidden'),false);
      assert.equal(await action.evaluate('document.querySelectorAll(".assistant").length'),0);await action.screenshot('action-'+text);
    }
  }
  const countBeforeInvalid=requestCount, callsBeforeInvalid=mcpCalls.filter(c=>c.method==='tools/call').length;
  await action.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='keep').mcpRetrieval.serverId='other';return invoke('save_config',{config:c})}).then(()=>invoke('run_action',{actionId:'keep',selectedText:'retrieval-unlinked'}))`);
  await until(()=>action.evaluate('document.querySelector("#err").textContent.includes("未关联")'),'unlinked prerequisite rejection');
  assert.equal(requestCount,countBeforeInvalid);assert.equal(mcpCalls.filter(c=>c.method==='tools/call').length,callsBeforeInvalid);
  if(process.env.TAURI_REAL_UNIFIED === '1') {
    await action.evaluate(`invoke('get_config').then(c=>{c.mcpServers.find(s=>s.id==='corpus').url='http://127.0.0.1:8765/mcp';c.actionItems.find(a=>a.id==='keep').mcpRetrieval=${JSON.stringify(retrievalAction.mcpRetrieval)};return invoke('save_config',{config:c})})`);
    const oldSid=await action.evaluate('sid');
    await action.evaluate(`invoke('run_action',{actionId:'keep',selectedText:'投资价值'})`);
    await until(()=>action.evaluate(`sid!==${JSON.stringify(oldSid)} && !busy`),'real local corpus prerequisite');
    assert.equal(await action.evaluate('document.querySelector("#err").hidden'),true);
    const result=JSON.parse(requests.at(-1).messages.at(-1).content.split('\n').slice(1).join('\n'));
    const data=result.structuredContent||JSON.parse(result.content[0].text);
    assert.equal(data.success,true);assert.ok(data.hit_count>0);assert.ok(data.results.every(r=>r.file && Number.isInteger(r.line)));
    assert.ok(await action.evaluate('document.querySelector(".assistant").answerText.includes("已收到本地双语语料")'));
    console.log('PASS: real unified-search prerequisite retrieved '+data.hit_count+' local hits with sources; results reached local AI fixture only, no external model or Perplexity fallback.');
  }
  await chat.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='keep').mcpRetrieval=null;return invoke('save_config',{config:c})})`);
  await chat.evaluate('newSession()');await settings.evaluate('load()');
  console.log('PASS: action on-demand tools and prerequisite settings/save/discovery, retrieval before AI, escaped JSON arguments, source/result presentation, zero hits versus RPC/tool/application failures, unlinked tool rejection, follow-up/regeneration/history snapshots.');
  // Real subprocess + WebView integration, but never an AI CLI/model call.
  const beforePi=await chat.evaluate("invoke('get_config')"), apiBeforePi=requestCount, mcpBeforePi=mcpCalls.length;
  const piConfig={launcher:path.join(root,'tests/fixtures/pi-rpc.js'),nodePath:process.execPath,agentDirectory:path.join(appDir,'pi-agent'),provider:'fixture',model:'text-only',timeoutSeconds:5,research:false};
  await chat.evaluate(`invoke('get_config').then(c=>{c.aiProviders=[];c.actionItems.push({id:'pi-demo',name:'Pi 文本演示',enabled:true,prompt:'解释选中的术语 {{text}}',mcpServerIds:['missing'],pi:null});return invoke('save_config',{config:c})})`);
  await chat.evaluate('showSettings()');
  await settings.evaluate(`load().then(()=>{setTab('actions');const card=document.querySelector('#actions [data-id=pi-demo]');card.open=true;const backend=card.querySelector('[data-field=backend]');backend.value='pi';backend.dispatchEvent(new Event('change'));return save()})`);
  assert.ok(await settings.evaluate('document.querySelector("#msg").textContent.includes("启动文件")'),'empty launcher rejected');
  await settings.evaluate(`(()=>{const card=document.querySelector('#actions [data-id=pi-demo]');for(const [key,value] of Object.entries(${JSON.stringify(piConfig)})){const field=card.querySelector('[data-field=pi-'+key+']');field.value=value;field.dispatchEvent(new Event('input'))}return save()})()`);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath,'utf8')).actionItems.find(a=>a.id==='pi-demo').pi,piConfig);
  await settings.evaluate('load().then(()=>{setTab("actions");const card=document.querySelector("#actions [data-id=pi-demo]");card.open=true;card.querySelector("[data-field=backend]").scrollIntoView({block:"start"})})');
  await settings.screenshot('pi-settings');
  await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:700,deviceScaleFactor:1,mobile:false});
  assert.equal(await settings.evaluate('document.querySelector("#content").scrollWidth<=document.querySelector("#content").clientWidth'),true);
  await settings.screenshot('pi-settings-narrow');
  await settings.evaluate('document.querySelector("#actions [data-id=pi-demo] [data-field=pi-timeoutSeconds]").scrollIntoView({block:"center"})');
  assert.equal(await settings.evaluate('(()=>{const field=document.querySelector("#actions [data-id=pi-demo] [data-field=pi-timeoutSeconds]").getBoundingClientRect();return field.bottom<=document.querySelector(".bar").getBoundingClientRect().top})()'),true,'lower Pi fields scroll above fixed footer');
  await settings.screenshot('pi-settings-narrow-end');await chat.call('Emulation.clearDeviceMetricsOverride');
  await settings.screenshot('pi-settings-end');
  async function runPi(text) {
    const old=await action.evaluate('sid');
    await action.evaluate(`invoke('run_action',{actionId:'pi-demo',selectedText:${JSON.stringify(text)}})`);
    await until(()=>action.evaluate(`sid && sid!==${JSON.stringify(old)}`),'new Pi session');
    return action.evaluate('sid');
  }
  const piSid=await runPi('pi-success 中文 "quoted" & | $');
  await until(()=>action.evaluate('busy && !document.querySelector("#stop").disabled && document.querySelector(".assistant").textContent.includes("流式预览")'),'Pi preview and accessible Stop');
  assert.notEqual(await action.evaluate('getComputedStyle(document.querySelector("#stop")).display'),'none');
  await action.screenshot('pi-action-streaming');
  await action.evaluate('closeAction()');
  await until(()=>action.evaluate('!busy'),'hidden Pi generation completes');
  assert.equal(await action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'),false,'hiding does not cancel');
  await action.evaluate("invoke('show_action')");
  assert.equal(await action.evaluate('document.querySelector(".assistant").answerText'),'# Pi 演示\n\n**最终回答**：语料与译法。\n\n历史消息数：1');
  assert.equal(await action.evaluate('document.querySelector(".assistant strong").textContent'),'最终回答');
  assert.equal(await action.evaluate('getComputedStyle(document.querySelector("#stop")).display'),'none');
  await action.screenshot('pi-action-complete');
  // An edited action must not reroute saved history or follow-up to API/MCP.
  await action.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='pi-demo').pi=null;return invoke('save_config',{config:c})})`);
  await action.evaluate('document.querySelector("#inp").value="换一个英译";send()');await until(()=>action.evaluate('!busy'),'Pi follow-up');
  assert.ok(await action.evaluate('document.querySelector(".assistant:last-child").answerText.endsWith("历史消息数：3")'));
  const piStored=await action.evaluate(`invoke('get_session',{id:${JSON.stringify(piSid)}})`);
  assert.equal(piStored.messages.length,4);assert.deepEqual(piStored.actionContext.pi,piConfig);
  await action.evaluate('regenerate()');await until(()=>action.evaluate('!busy'),'Pi regeneration');
  assert.notEqual(await action.evaluate('sid'),piSid);
  assert.ok(await action.evaluate('document.querySelector(".assistant").answerText.endsWith("历史消息数：1")'));
  await chat.evaluate(`showChat();openS(${JSON.stringify(piSid)})`);
  await chat.evaluate('document.querySelector("#inp").value="从 Pi 历史继续";send()');
  await until(()=>chat.evaluate('!busy'),'Pi reopened history continuation');
  assert.ok(await chat.evaluate('document.querySelector(".assistant:last-child").answerText.endsWith("历史消息数：5")'));
  await chat.screenshot('pi-chat-history');
  await chat.evaluate('document.querySelector("#inp").value="pi-hang";send()');
  await until(()=>chat.evaluate('busy && !document.querySelector("#stop").disabled && document.querySelector(".assistant:last-child").textContent.includes("流式预览")'),'history Stop ready');
  await chat.screenshot('pi-chat-streaming');await chat.evaluate('stopPi()');
  await until(()=>chat.evaluate('!busy'),'history stopped');
  assert.ok(await chat.evaluate('document.querySelector("#err").textContent.includes("已停止")'));
  assert.equal((await chat.evaluate(`invoke('get_session',{id:${JSON.stringify(piSid)}})`)).messages.length,7,'stopped preview never saved');
  await chat.screenshot('pi-chat-stopped');
  // Persistent per-session process: the first turn replays the transcript, and
  // follow-ups send only the new user message on the same spawned process.
  const piRpcLog=fs.readFileSync(path.join(appDir,'pi-agent','fixture.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const spawns=piRpcLog.filter(r=>r.followup===false),followups=piRpcLog.filter(r=>r.followup===true);
  assert.ok(followups.length>=3,'follow-up turns reuse the live Pi process');
  assert.ok(followups.every(r=>spawns.some(p=>p.pid===r.pid)),'every follow-up reuses a spawned process');
  await action.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='pi-demo').pi=${JSON.stringify(piConfig)};return invoke('save_config',{config:c})})`);
  for(const [text,expected] of [['pi-hang','已停止'],['pi-timeout','超时'],['pi-model-error','fixture provider failure'],['pi-exit','提前退出'],['pi-malformed','JSON']]) {
    await action.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='pi-demo').pi.timeoutSeconds=${text==='pi-timeout'?1:5};return invoke('save_config',{config:c})})`);
    const testSid=await runPi(text);
    if(text==='pi-hang') {
      await until(()=>action.evaluate('!document.querySelector("#stop").disabled && document.querySelector(".assistant").textContent.includes("流式预览")'),'action Stop ready');
      await action.evaluate('document.querySelector("#stop").click()');
    }
    await until(()=>action.evaluate('!busy'),text);
    assert.ok(await action.evaluate(`document.querySelector('#err').textContent.includes(${JSON.stringify(expected)})`),text);
    assert.equal(await action.evaluate('document.querySelectorAll(".assistant").length'),0,'failed preview removed');
    assert.equal((await action.evaluate(`invoke('get_session',{id:${JSON.stringify(testSid)}})`)).messages.length,1,'failed answer not persisted');
    if(text==='pi-timeout') await action.screenshot('pi-action-timeout');
  }
  await action.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='pi-demo').pi.launcher='C:\\missing-pi.js';return invoke('save_config',{config:c})})`);
  await runPi('startup failure');await until(()=>action.evaluate('!busy'),'missing Pi launcher');
  assert.ok(await action.evaluate('document.querySelector("#err").textContent.includes("绝对路径")'));
  assert.equal(requestCount,apiBeforePi,'Pi never calls application AI endpoint');assert.equal(mcpCalls.length,mcpBeforePi,'Pi ignores dormant MCP associations');
  await chat.evaluate('showSettings()');
  await settings.evaluate(`load().then(()=>{setTab('actions');const card=document.querySelector('#actions [data-id=pi-demo]');card.open=true;const mode=card.querySelector('[data-field=pi-research]');mode.value='true';mode.dispatchEvent(new Event('input'));const launcher=card.querySelector('[data-field=pi-launcher]');launcher.value=${JSON.stringify(piConfig.launcher)};launcher.dispatchEvent(new Event('input'));return save()})`);
  assert.equal(JSON.parse(fs.readFileSync(configPath,'utf8')).actionItems.find(a=>a.id==='pi-demo').pi.research,true);
  await settings.evaluate('document.querySelector("#actions [data-id=pi-demo] [data-field=backend]").scrollIntoView({block:"start"})');
  await settings.screenshot('pi-research-settings');
  await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:700,deviceScaleFactor:1,mobile:false});
  await settings.screenshot('pi-research-settings-narrow');await chat.call('Emulation.clearDeviceMetricsOverride');
  await chat.evaluate('showChat()');
  const researchSid=await runPi('pi-research-success');
  await until(()=>action.evaluate('busy && document.querySelector("#tool-status").textContent.includes("search")'),'research tool status');
  await action.screenshot('pi-research-running');
  await until(()=>action.evaluate('!busy'),'research complete');
  assert.ok(await action.evaluate('document.querySelector(".assistant").answerText.startsWith("# 研究综述")'));
  assert.equal(await action.evaluate('document.querySelector(".assistant").textContent.includes("not the final")'),false);
  assert.equal(await action.evaluate('document.querySelector("#status").textContent'),'已完成');
  assert.equal(await action.evaluate('document.querySelector("#execution-log").textContent.includes("夹具：来源已读取")'),false,'extension notification bodies are not retained');
  await action.screenshot('pi-research-complete');
  await chat.evaluate(`openS(${JSON.stringify(researchSid)})`);
  assert.ok(await chat.evaluate('document.body.textContent.includes("研究")'));
  await chat.evaluate('document.querySelector("#inp").value="研究追问";send()');
  await until(()=>chat.evaluate('!busy'),'research history follow-up');
  assert.ok(await chat.evaluate('document.querySelector(".assistant:last-child").answerText.endsWith("历史消息数：3")'));
  await chat.screenshot('pi-research-history');

  // OpenCode protocol fixture only: never launch the installed AI CLI.
  const ocSource=path.join(appDir,'opencode-source');fs.mkdirSync(path.join(ocSource,'config'),{recursive:true});
  const ocProfile={providers:{fixture:{models:{'text-only':{}}}},plugins:['must-not-load'],permissions:[{action:'*',resource:'*',effect:'allow'}],mcp:{servers:{
    docs:{type:'local',command:[process.execPath,path.join(root,'tests/fixtures/mcp-stdio.js')],environment:{USER:'{env:USERNAME}'}},
    remote:{type:'remote',url:'https://example.invalid/mcp',oauth:false,headers:{Authorization:'PRIVATE-MCP'}},
    unselected:{type:'remote',url:'https://example.invalid/private',oauth:false},
    disabled:{type:'remote',url:'https://example.invalid/off',oauth:false,disabled:true}
  }}};
  fs.writeFileSync(path.join(ocSource,'config/opencode.json'),JSON.stringify(ocProfile));
  const ocConfig={launcher:path.join(root,'tests/fixtures/opencode-jsonl.js'),nodePath:process.execPath,profileDirectory:ocSource,model:'fixture/text-only',timeoutSeconds:5,tools:false};
  await chat.evaluate(`invoke('get_config').then(c=>{c.actionItems.push({id:'oc-demo',name:'OpenCode 文本演示',enabled:true,prompt:'解释 {{text}}',mcpServerIds:['missing']});return invoke('save_config',{config:c})});`);
  await chat.evaluate('showSettings()');
  await settings.evaluate(`load().then(()=>{setTab('actions');const card=document.querySelector('#actions [data-id=oc-demo]');card.open=true;const b=card.querySelector('[data-field=backend]');b.value='opencode';b.dispatchEvent(new Event('change'));return save()})`);
  assert.ok(await settings.evaluate('document.querySelector("#msg").textContent.includes("OpenCode 启动文件")'));
  await settings.evaluate(`(()=>{const card=document.querySelector('#actions [data-id=oc-demo]');for(const [key,value] of Object.entries(${JSON.stringify(ocConfig)})){const field=card.querySelector('[data-field=opencode-'+key+']');field.value=value;field.dispatchEvent(new Event('input'))}return save()})()`);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath,'utf8')).actionItems.find(a=>a.id==='oc-demo').opencode,ocConfig);
  // Discovery reuses known fixture configurations; it never executes their launchers.
  const defaults=await chat.evaluate(`invoke('get_backend_defaults')`);
  assert.equal(defaults.opencode.launcher,ocConfig.launcher);assert.equal(defaults.opencode.model,ocConfig.model);
  await settings.evaluate(`load().then(()=>{setTab('actions');addAction();const card=document.querySelector('#actions details:last-child');card.querySelector('input[type=checkbox]').checked=false;card.querySelector('input[type=checkbox]').dispatchEvent(new Event('change'));const b=card.querySelector('[data-field=backend]');b.value='opencode';return b.onchange()})`);
  assert.equal(await settings.evaluate(`document.querySelector('#actions details:last-child [data-field=opencode-launcher]').value`),ocConfig.launcher);
  assert.equal(await settings.evaluate(`document.querySelector('#actions details:last-child [data-field=opencode-model]').value`),ocConfig.model);
  await settings.evaluate(`(()=>{const card=document.querySelector('#actions details:last-child');card.querySelector('[data-field=backend]').scrollIntoView({block:'start'})})()`);
  await settings.screenshot('backend-autofill-opencode');
  await settings.evaluate(`(()=>{const card=document.querySelector('#actions details:last-child');const m=card.querySelector('[data-field=opencode-model]');m.value='custom/preserved';m.dispatchEvent(new Event('input'));const b=card.querySelector('[data-field=backend]');return b.onchange()})()`);
  assert.equal(await settings.evaluate(`document.querySelector('#actions details:last-child [data-field=opencode-model]').value`),'custom/preserved');
  await settings.evaluate(`(()=>{const b=document.querySelector('#actions details:last-child [data-field=backend]');b.value='pi';return b.onchange()})()`);
  assert.equal(await settings.evaluate(`document.querySelector('#actions details:last-child [data-field=pi-launcher]').value`),defaults.pi.launcher);
  await settings.evaluate(`document.querySelector('#actions details:last-child [data-field=backend]').scrollIntoView({block:'start'})`);
  await settings.screenshot('backend-autofill-pi');
  await settings.evaluate(`cfg.actionItems.pop();renderActions()`);
  await settings.evaluate('load().then(()=>{setTab("actions");const card=document.querySelector("#actions [data-id=oc-demo]");card.open=true;card.querySelector("[data-field=backend]").closest("label").scrollIntoView({block:"start"})})');
  await settings.screenshot('opencode-settings');
  await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:700,deviceScaleFactor:1,mobile:false});
  assert.equal(await settings.evaluate('document.querySelector("#content").scrollWidth<=document.querySelector("#content").clientWidth'),true);
  await settings.screenshot('opencode-settings-narrow');
  await settings.evaluate('document.querySelector("#actions [data-id=oc-demo] [data-field=opencode-timeoutSeconds]").scrollIntoView({block:"center"})');
  assert.equal(await settings.evaluate('document.querySelector("[data-field=opencode-timeoutSeconds]").getBoundingClientRect().bottom<=document.querySelector(".bar").getBoundingClientRect().top'),true);
  await settings.screenshot('opencode-settings-narrow-end');await chat.call('Emulation.clearDeviceMetricsOverride');
  await settings.screenshot('opencode-settings-end');
  await chat.evaluate('showChat()');
  async function runOpenCode(text){
    const old=await action.evaluate('sid');
    await action.evaluate(`invoke('run_action',{actionId:'oc-demo',selectedText:${JSON.stringify(text)}})`);
    await until(()=>action.evaluate(`sid && sid!==${JSON.stringify(old)}`),'new OpenCode action');return action.evaluate('sid');
  }
  const ocSid=await runOpenCode('TC-7391 中文 "quoted" & | $');
  await until(()=>action.evaluate('busy && !document.querySelector("#stop").disabled && document.querySelector(".assistant")?.textContent.includes("OpenCode 演示")'),'OpenCode preview/Stop');
  await action.screenshot('opencode-streaming');
  await until(()=>action.evaluate('!busy'),'OpenCode final');
  assert.equal(await action.evaluate('document.querySelector(".assistant strong").textContent'),'最终回答');
  assert.ok(await action.evaluate('document.querySelector(".assistant").answerText.endsWith("完成。")'));
  const ocFirst=await action.evaluate(`invoke('get_session',{id:${JSON.stringify(ocSid)}})`);
  assert.equal(ocFirst.opencodeSession.syncedMessages,2);
  await action.screenshot('opencode-action-complete');
  // Editing/removing the source action must not reroute a saved conversation.
  await action.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='oc-demo').opencode=null;return invoke('save_config',{config:c})})`);
  await action.evaluate('document.querySelector("#inp").value="还记得标记吗？";send()');await until(()=>action.evaluate('!busy'),'OpenCode native follow-up');
  assert.ok(await action.evaluate('document.querySelector(".assistant:last-child").answerText.includes("原生用户轮数：2 · 记忆：TC-7391")'));
  const ocNext=await action.evaluate(`invoke('get_session',{id:${JSON.stringify(ocSid)}})`);
  assert.notEqual(ocNext.opencodeSession.id,ocFirst.opencodeSession.id);assert.equal(ocNext.opencodeSession.directory,ocFirst.opencodeSession.directory);
  await action.evaluate('regenerate()');await until(()=>action.evaluate('!busy'),'OpenCode regeneration');
  assert.notEqual(await action.evaluate('sid'),ocSid);
  assert.ok(await action.evaluate('document.querySelector(".assistant").answerText.includes("原生用户轮数：1")'));
  await chat.evaluate(`openS(${JSON.stringify(ocSid)})`);
  await chat.evaluate('document.querySelector("#inp").value="从历史继续";send()');await until(()=>chat.evaluate('!busy'),'OpenCode saved-history continuation');
  assert.ok(await chat.evaluate('document.querySelector(".assistant:last-child").answerText.includes("原生用户轮数：3 · 记忆：TC-7391")'));
  await chat.screenshot('opencode-chat-history');
  const ocBeforeStop=await chat.evaluate(`invoke('get_session',{id:${JSON.stringify(ocSid)}})`);
  await chat.evaluate('document.querySelector("#inp").value="oc-hang";send()');
  await until(()=>chat.evaluate('busy && !document.querySelector("#stop").disabled && document.querySelector(".assistant:last-child")?.textContent.includes("OpenCode 演示")'),'OpenCode history Stop');
  await chat.evaluate('stopPi()');await until(()=>chat.evaluate('!busy'),'OpenCode stopped');
  const ocStopped=await chat.evaluate(`invoke('get_session',{id:${JSON.stringify(ocSid)}})`);
  assert.equal(ocStopped.messages.length,ocBeforeStop.messages.length+1);assert.deepEqual(ocStopped.opencodeSession,ocBeforeStop.opencodeSession);
  assert.ok(await chat.evaluate('document.querySelector("#err").textContent.includes("已停止")'));
  assert.match(await chat.evaluate('document.querySelector("#progress-text").textContent'),/^已停止/);
  await chat.screenshot('opencode-chat-stopped');
  await chat.evaluate('document.querySelector("#inp").value="停止后继续";send()');await until(()=>chat.evaluate('!busy'),'OpenCode recovery uses committed parent');
  assert.ok(await chat.evaluate('document.querySelector(".assistant:last-child").answerText.includes("原生用户轮数：5 · 记忆：TC-7391")'));
  await action.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='oc-demo').opencode=${JSON.stringify(ocConfig)};return invoke('save_config',{config:c})})`);
  const reconciledId=await runOpenCode('oc-reconcile');
  await until(()=>action.evaluate('!busy'),'OpenCode reconciled completion without live finish');
  assert.ok(await action.evaluate('document.querySelector(".assistant").answerText.endsWith("**已完成**：最终文本。")'));
  assert.equal(await action.evaluate('document.querySelector("#err").textContent'),'');
  const reconciled=await action.evaluate(`invoke('get_session',{id:${JSON.stringify(reconciledId)}})`);
  assert.equal(reconciled.messages.length,2);assert.equal(reconciled.opencodeSession.syncedMessages,2);
  for(const [text,expected] of [['oc-error','回答失败'],['oc-timeout','超时'],['oc-exit','异常退出']]){
    await action.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='oc-demo').opencode.timeoutSeconds=${text==='oc-timeout'?1:5};return invoke('save_config',{config:c})})`);
    const id=await runOpenCode(text);await until(()=>action.evaluate('!busy'),text);
    const saved=await action.evaluate(`invoke('get_session',{id:${JSON.stringify(id)}})`);
    assert.equal(saved.messages.length,1);assert.equal(saved.opencodeSession,null);
    assert.equal(await action.evaluate('document.querySelectorAll(".assistant").length'),0);
    assert.ok(await action.evaluate(`document.querySelector('#err').textContent.includes(${JSON.stringify(expected)})`));
    assert.equal(await action.evaluate('document.body.textContent.includes("SECRET-FIXTURE-KEY")'),false);
  }
  assert.equal(requestCount,apiBeforePi,'OpenCode never falls back to API');assert.equal(mcpCalls.length,mcpBeforePi,'OpenCode never calls application MCP');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ocSource,'config/opencode.json'),'utf8')),ocProfile,'source profile unchanged');
  await chat.evaluate('showSettings()');
  await settings.evaluate(`load().then(()=>{setTab('actions');const card=document.querySelector('#actions [data-id=oc-demo]');card.open=true;const field=card.querySelector('[data-field=opencode-tools]');field.value='true';field.dispatchEvent(new Event('input'));card.querySelector('[data-field=opencode-timeoutSeconds]').value=5;card.querySelector('[data-field=opencode-timeoutSeconds]').dispatchEvent(new Event('input'));return save()})`);
  const taskBriefing='检索资料 → 综合分析 → 输出带来源的结论。\nBRIEFING-ONLY-7391：这是预期流程，不是实时进度。';
  await settings.evaluate(`(()=>{const field=document.querySelector('#actions [data-id=oc-demo] [data-field=briefing]');field.value=${JSON.stringify(taskBriefing)};field.dispatchEvent(new Event('input'));return save()})()`);
  const toolsConfig={...ocConfig,tools:true};
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath,'utf8')).actionItems.find(a=>a.id==='oc-demo').opencode,toolsConfig);
  assert.equal(JSON.parse(fs.readFileSync(configPath,'utf8')).actionItems.find(a=>a.id==='oc-demo').briefing,taskBriefing);
  await settings.evaluate(`load().then(()=>{setTab('actions');const card=document.querySelector('#actions [data-id=oc-demo]');card.open=true;card.querySelector('[data-field=briefing]').scrollIntoView({block:'center'})})`);
  assert.equal(await settings.evaluate(`document.querySelector('#actions [data-id=oc-demo] [data-field=briefing]').value`),taskBriefing);
  await settings.screenshot('task-briefing-settings');
  await settings.evaluate(`load().then(()=>{setTab('actions');const card=document.querySelector('#actions [data-id=oc-demo]');card.open=true;card.querySelector('[data-field=opencode-tools]').closest('label').scrollIntoView({block:'start'})})`);
  await settings.screenshot('opencode-tools-settings');
  await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:700,deviceScaleFactor:1,mobile:false});
  assert.equal(await settings.evaluate('document.querySelector("#content").scrollWidth<=document.querySelector("#content").clientWidth'),true);
  await settings.screenshot('opencode-tools-settings-narrow');await chat.call('Emulation.clearDeviceMetricsOverride');
  await chat.evaluate('showChat()');
  const toolsSid=await runOpenCode('oc-tools-progress');
  await until(()=>action.evaluate('busy && document.querySelector("#execution-log").textContent.includes("read · 完成")'),'real terminal tool before final answer');
  const oldToolRequest=await action.evaluate('requestId');
  assert.equal(await action.evaluate('document.querySelector("#status").textContent'),'执行中','tool completion is not task completion');
  assert.equal(await action.evaluate('document.querySelector("#execution-panel").open'),false);
  assert.equal(await action.evaluate('document.querySelector("#briefing-panel").open'),false);
  assert.equal(await action.evaluate('document.querySelector("#briefing-text").textContent'),taskBriefing);
  await action.screenshot('execution-running-collapsed');
  await action.evaluate('document.querySelector("#execution-panel summary").click()');
  await action.screenshot('execution-running-expanded');
  await until(()=>action.evaluate('!busy'),'OpenCode tools final');
  assert.equal(await action.evaluate('document.querySelector(".assistant").answerText'),'最终工具回答。');
  assert.equal(await action.evaluate('document.querySelector("#status").textContent'),'已完成');
  assert.ok(await action.evaluate('document.querySelector("#execution-log").textContent.includes("read · 完成")'));
  assert.ok(await action.evaluate('document.querySelector("#execution-log").textContent.includes("grep · 完成")'));
  assert.equal(await action.evaluate('document.body.textContent.includes("PRIVATE-TOOL-IO")'),false);
  const taskStored=await action.evaluate(`invoke('get_session',{id:${JSON.stringify(toolsSid)}})`);
  assert.equal(taskStored.actionContext.opencode.tools,true);assert.equal(taskStored.actionContext.briefing,taskBriefing);
  assert.ok(taskStored.messages.every(m=>!m.content.includes('BRIEFING-ONLY-7391')),'description is not a prompt or tool log');
  await action.screenshot('opencode-tools-complete');
  await action.evaluate('document.querySelector("#briefing-panel summary").click()');
  await action.call('Emulation.setDeviceMetricsOverride',{width:360,height:500,deviceScaleFactor:1,mobile:false});
  assert.equal(await action.evaluate('document.documentElement.scrollWidth<=innerWidth && document.querySelector("#out").clientHeight>=60'),true,'expanded task area preserves narrow reading space');
  await action.screenshot('execution-complete-narrow');await action.call('Emulation.clearDeviceMetricsOverride');
  await runOpenCode('oc-tools-fail-after-tool');await until(()=>action.evaluate('!busy'),'tool success followed by task failure');
  assert.equal(await action.evaluate('document.querySelector("#status").textContent'),'失败');
  assert.equal(await action.evaluate('document.querySelectorAll(".assistant").length'),0);
  await action.evaluate('document.querySelector("#execution-panel summary").click()');
  await action.screenshot('execution-failed');
  await runOpenCode('oc-tools-many');await until(()=>action.evaluate('!busy'),'bounded execution event list');
  const eventRows=await action.evaluate('[...document.querySelectorAll("#execution-log li")].map(e=>e.textContent)');
  assert.equal(eventRows.length,50);assert.equal(eventRows.at(-1),'任务 · 已完成');assert.ok(eventRows.some(s=>s.includes('lookup-59')));
  await chat.evaluate('showSettings()');
  await settings.evaluate(`load().then(()=>{const field=document.querySelector('#actions [data-id=oc-demo] [data-field=briefing]');field.value='';field.dispatchEvent(new Event('input'));return save()})`);
  assert.equal(JSON.parse(fs.readFileSync(configPath,'utf8')).actionItems.find(a=>a.id==='oc-demo').briefing,undefined);
  assert.equal((await action.evaluate(`invoke('get_session',{id:${JSON.stringify(toolsSid)}})`)).actionContext.briefing,taskBriefing,'saved description is immutable');
  await chat.evaluate('showChat()');
  await runOpenCode('oc-tools-final');await until(()=>action.evaluate('!busy'),'new task has cleared description');
  assert.equal(await action.evaluate('document.querySelector("#briefing-panel").hidden'),true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ocSource,'config/opencode.json'),'utf8')),ocProfile,'tools mode leaves source profile unchanged');
  await chat.evaluate(`invoke('get_config').then(c=>{c.actionItems=c.actionItems.filter(a=>a.id!=='oc-demo');return invoke('save_config',{config:c})})`);
  console.log('PASS: OpenCode fixture settings/narrow layout, Markdown, native fork/history/regeneration, Stop/recovery, errors not saved, private diagnostics and no API/MCP fallback. No AI CLI/model executed.');

  // Generic CLI contract in the real app, using only a model-free Node fixture.
  await chat.evaluate('showSettings()');
  await settings.evaluate(`load().then(()=>{setTab('actions');document.querySelector('#add-cli').click();return save()})`);
  const cliExample=JSON.parse(fs.readFileSync(configPath,'utf8')).actionItems.at(-1), cliId=cliExample.id;
  assert.equal(cliExample.enabled,false);assert.equal(cliExample.cli.launcher,'');
  const cliCard=`document.querySelector('#actions [data-id="${cliId}"]')`;
  await settings.evaluate(`(()=>{const card=${cliCard};card.querySelector('input[type=checkbox]').click();return save()})()`);
  assert.ok(await settings.evaluate('document.querySelector("#msg").textContent.includes("CLI 启动文件")'));
  const cliConfig={launcher:path.join(root,'tests/fixtures/cli-stdio.js'),nodePath:process.execPath,args:['markdown'],workingDirectory:appDir,model:'fixture-model',timeoutSeconds:5};
  await settings.evaluate(`(()=>{const card=${cliCard};for(const [key,value] of Object.entries(${JSON.stringify(cliConfig)})){const field=card.querySelector('[data-field=cli-'+key+']');field.value=key==='args'?JSON.stringify(value):value;field.dispatchEvent(new Event('input'))}return save()})()`);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath,'utf8')).actionItems.find(a=>a.id===cliId).cli,cliConfig);
  assert.equal(await settings.evaluate(`${cliCard}.querySelector('[data-field=cli-model]').value`),cliConfig.model,'CLI model field bound');
  for (const invalid of ['[1]','not json']) {
    await settings.evaluate(`(()=>{const field=${cliCard}.querySelector('[data-field=cli-args]');field.value=${JSON.stringify(invalid)};field.dispatchEvent(new Event('input'));return save()})()`);
    assert.ok(await settings.evaluate('document.querySelector("#msg").textContent.includes("CLI 参数无效")'));
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath,'utf8')).actionItems.find(a=>a.id===cliId).cli.args,['markdown']);
  }
  await settings.evaluate(`load().then(()=>{setTab('actions');const card=${cliCard};card.open=true;card.querySelector('[data-field=backend]').closest('label').scrollIntoView({block:'start'});return save()})`);
  await settings.screenshot('cli-settings');
  await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:700,deviceScaleFactor:1,mobile:false});
  assert.equal(await settings.evaluate('document.querySelector("#content").scrollWidth<=document.querySelector("#content").clientWidth'),true);
  await settings.screenshot('cli-settings-narrow');
  await settings.evaluate(`${cliCard}.querySelector('[data-field=cli-args]').scrollIntoView({block:'center'})`);
  assert.equal(await settings.evaluate(`${cliCard}.querySelector('[data-field=cli-args]').getBoundingClientRect().bottom<=document.querySelector('.bar').getBoundingClientRect().top`),true,'CLI args scroll above fixed footer');
  await settings.screenshot('cli-settings-narrow-end');await chat.call('Emulation.clearDeviceMetricsOverride');
  await chat.evaluate('showChat()');
  async function runCli(text){const old=await action.evaluate('sid');await action.evaluate(`invoke('run_action',{actionId:${JSON.stringify(cliId)},selectedText:${JSON.stringify(text)}})`);await until(()=>action.evaluate(`sid && sid!==${JSON.stringify(old)}`),'new CLI action');return action.evaluate('sid');}
  const cliSid=await runCli('中文 "quoted" & | $');
  await until(()=>action.evaluate('busy && !document.querySelector("#stop").disabled && document.querySelector(".assistant")?.textContent.includes("CLI 演示")'),'CLI preview');
  await action.evaluate(`window.__TAURI__.event.emit('ai-event',{requestId:${JSON.stringify(oldToolRequest)},event:{type:'tool',name:'STALE-TOOL',status:'完成'}})`);
  assert.equal(await action.evaluate('document.querySelector("#execution-log").textContent.includes("STALE-TOOL")'),false,'late event does not enter new action');
  await until(()=>action.evaluate('!busy'),'CLI final');
  assert.equal(await action.evaluate('document.querySelector(".assistant strong").textContent'),'最终回答');
  assert.deepEqual(await action.evaluate('[...document.querySelectorAll("#execution-log li")].map(e=>e.textContent)'),['任务 · 准备中','任务 · 执行中','任务 · 已完成'],'generic CLI has lifecycle only, not invented steps');
  await action.screenshot('cli-action-complete');
  await chat.evaluate('showSettings()');
  await settings.evaluate(`load().then(()=>{setTab('actions');const card=${cliCard};card.open=true;const b=card.querySelector('[data-field=backend]');b.value='api';b.dispatchEvent(new Event('change'));return save()})`);
  assert.equal(JSON.parse(fs.readFileSync(configPath,'utf8')).actionItems.find(a=>a.id===cliId).cli,undefined,'switch clears CLI backend');
  await chat.evaluate('showChat()');
  await action.evaluate('document.querySelector("#inp").value="CLI 追问";send()');await until(()=>action.evaluate('!busy'),'CLI snapshot follow-up');
  assert.ok(await action.evaluate('document.querySelector(".assistant:last-child").answerText.endsWith("用户轮数：2")'));
  assert.deepEqual((await action.evaluate(`invoke('get_session',{id:${JSON.stringify(cliSid)}})`)).actionContext.cli,cliConfig);
  await action.evaluate('regenerate()');await until(()=>action.evaluate('!busy'),'CLI regeneration');
  assert.notEqual(await action.evaluate('sid'),cliSid);assert.ok(await action.evaluate('document.querySelector(".assistant").answerText.endsWith("用户轮数：1")'));
  assert.equal(await action.evaluate('document.querySelectorAll("#execution-log li").length'),3,'regeneration resets event log');
  await chat.evaluate(`openS(${JSON.stringify(cliSid)})`);
  await chat.evaluate('document.querySelector("#inp").value="CLI 历史追问";send()');await until(()=>chat.evaluate('!busy'),'CLI reopened history');
  assert.ok(await chat.evaluate('document.querySelector(".assistant:last-child").answerText.endsWith("用户轮数：3")'));
  await chat.screenshot('cli-chat-history');
  await chat.evaluate('document.querySelector("#inp").value="cli-hang";send()');
  await until(()=>chat.evaluate('busy && !document.querySelector("#stop").disabled && document.querySelector(".assistant:last-child")?.textContent.includes("CLI 演示")'),'CLI history Stop');
  await chat.evaluate('stopPi()');await until(()=>chat.evaluate('!busy'),'CLI history stopped');
  assert.ok(await chat.evaluate('document.querySelector("#err").textContent.includes("已停止")'));
  assert.equal((await chat.evaluate(`invoke('get_session',{id:${JSON.stringify(cliSid)}})`)).messages.length,7);
  await chat.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id===${JSON.stringify(cliId)}).cli=${JSON.stringify(cliConfig)};return invoke('save_config',{config:c})})`);
  for(const [text,error] of [['cli-error','非零'],['cli-hang','已停止']]) {
    const id=await runCli(text);
    if(text==='cli-hang'){
      await until(()=>action.evaluate('busy && !document.querySelector("#stop").disabled && document.querySelector(".assistant")?.textContent.includes("CLI 演示")'),'CLI action Stop');
      assert.equal(await action.evaluate('document.querySelector("#stop").click();document.querySelector("#status").textContent'),'停止中');
    }
    await until(()=>action.evaluate('!busy'),text);
    assert.ok(await action.evaluate(`document.querySelector('#err').textContent.includes(${JSON.stringify(error)})`));
    assert.equal(await action.evaluate('document.querySelectorAll(".assistant").length'),0);
    assert.equal((await action.evaluate(`invoke('get_session',{id:${JSON.stringify(id)}})`)).messages.length,1);
    assert.equal(await action.evaluate('document.body.textContent.includes("PRIVATE_SECRET")'),false);
    assert.equal(await action.evaluate('document.querySelector("#status").textContent'),text==='cli-hang'?'已停止':'失败');
    if(text==='cli-hang') {await action.evaluate('document.querySelector("#execution-panel summary").click()');await action.screenshot('execution-stopped');}
  }
  assert.equal(requestCount,apiBeforePi,'CLI never falls back to API');assert.equal(mcpCalls.length,mcpBeforePi,'CLI never calls application MCP');
  await chat.evaluate(`invoke('get_config').then(c=>{c.actionItems=c.actionItems.filter(a=>a.id!==${JSON.stringify(cliId)});return invoke('save_config',{config:c})})`);
  console.log('PASS: generic CLI settings/validation, narrow layout, Markdown, saved backend routing, history/regeneration, Stop in both windows and no saved partial answer/fallback. Only model-free Node fixture executed.');

  // Direct stdio MCP: no AI provider and no browser/model dependency.
  const direct={serverId:'perplexity',toolName:'search',arguments:{query:'{{prompt}}',mode:'auto',answer_only:false,language:'zh-CN'}};
  const stdioServer={id:'perplexity',name:'Perplexity 本地夹具',enabled:true,transport:'stdio',command:process.execPath,args:[path.join(root,'tests/fixtures/mcp-stdio.js')],env:{FIXTURE_LOG:path.join(artifacts,'mcp-stdio.jsonl')}};
  await chat.evaluate(`invoke('get_config').then(c=>{c.mcpServers.push(${JSON.stringify(stdioServer)});const a=c.actionItems.find(a=>a.id==='search');delete a.searchEngine;a.prompt='简明综述 {{text}}';a.mcpAnswer=${JSON.stringify(direct)};return invoke('save_config',{config:c})})`);
  await chat.evaluate('showSettings()');
  await settings.evaluate(`load().then(()=>{setTab('mcp');const field=document.querySelector('[data-field=stdio-config]');field.value=${JSON.stringify(JSON.stringify({command:stdioServer.command,args:stdioServer.args,env:stdioServer.env},null,2))};field.dispatchEvent(new Event('input'));return save()})`);
  await settings.evaluate(`document.querySelector('[data-field=stdio-config]').closest('details').querySelector('button.test').click()`);
  await until(() => settings.evaluate(`document.querySelector('[data-field=stdio-config]').closest('details').querySelector('.models').textContent === '✓ 1 tools'`), 'stdio MCP connection probe lists the fixture tool');
  await settings.evaluate('const field=document.querySelector("[data-field=stdio-config]");field.closest("details").open=true;field.scrollIntoView({block:"center"})');
  await settings.screenshot('perplexity-stdio-settings');
  await settings.evaluate(`setTab('actions');const card=document.querySelector('#actions [data-id=search]');card.open=true;const prompt=card.querySelector('textarea');prompt.value='请简明综述：{{text}}';prompt.dispatchEvent(new Event('input'));card.querySelector('[data-field=backend]').scrollIntoView({block:'start'});save()`);
  assert.equal(JSON.parse(fs.readFileSync(configPath,'utf8')).actionItems.find(a=>a.id==='search').prompt,'请简明综述：{{text}}');
  await settings.screenshot('perplexity-search-settings');
  await settings.evaluate('document.querySelector("#actions [data-id=search] [data-field=answer-arguments]").scrollIntoView({block:"center"})');
  assert.equal(await settings.evaluate('document.querySelector("#actions [data-id=search] [data-field=answer-arguments]").getBoundingClientRect().bottom<=document.querySelector(".bar").getBoundingClientRect().top'),true,'direct MCP parameters scroll above footer');
  await settings.screenshot('perplexity-search-parameters');
  await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:700,deviceScaleFactor:1,mobile:false});
  assert.equal(await settings.evaluate('document.querySelector("#content").scrollWidth<=document.querySelector("#content").clientWidth'),true);
  await settings.screenshot('perplexity-search-settings-narrow');await chat.call('Emulation.clearDeviceMetricsOverride');
  await chat.evaluate('showChat()');
  async function runSearch(text){const old=await action.evaluate('sid');await action.evaluate(`invoke('run_action',{actionId:'search',selectedText:${JSON.stringify(text)}})`);await until(()=>action.evaluate(`sid && sid!==${JSON.stringify(old)}`),'new Search session');return action.evaluate('sid');}
  const directSid=await runSearch('中文 "quoted"\n{{prompt}} & | $');
  await until(()=>action.evaluate('!busy'),'direct MCP answer');
  assert.ok(await action.evaluate(`document.querySelector('.assistant').answerText.includes(${JSON.stringify('中文 "quoted"\n{{prompt}} & | $')})`));
  assert.equal(await action.evaluate('document.querySelector(".assistant a").href'),'https://example.org/evidence');
  await action.evaluate('document.querySelector("#out").scrollTop=0');
  await action.screenshot('perplexity-search-complete');
  await action.call('Emulation.setDeviceMetricsOverride',{width:360,height:500,deviceScaleFactor:1,mobile:false});
  await action.screenshot('perplexity-search-narrow');await action.call('Emulation.clearDeviceMetricsOverride');
  await action.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='search').mcpAnswer=null;return invoke('save_config',{config:c})})`);
  await action.evaluate('document.querySelector("#inp").value="进一步解释";send()');await until(()=>action.evaluate('!busy'),'direct follow-up snapshot');
  assert.equal((await action.evaluate(`invoke('get_session',{id:${JSON.stringify(directSid)}})`)).messages.length,4);
  await action.evaluate('regenerate()');await until(()=>action.evaluate('!busy'),'direct regeneration');
  assert.notEqual(await action.evaluate('sid'),directSid);
  await chat.evaluate(`openS(${JSON.stringify(directSid)})`);
  await chat.evaluate('document.querySelector("#inp").value="历史追问";send()');await until(()=>chat.evaluate('!busy'),'direct history continuation');
  assert.ok(await chat.evaluate('document.querySelector(".assistant:last-child").answerText.includes("历史追问")'));
  await chat.screenshot('perplexity-search-history');
  await chat.evaluate('document.querySelector("#inp").value="stdio-hang";send()');
  await until(()=>chat.evaluate('busy && !document.querySelector("#stop").disabled'),'direct history Stop ready');await chat.evaluate('stopPi()');await until(()=>chat.evaluate('!busy'),'direct history stopped');
  assert.ok(await chat.evaluate('document.querySelector("#err").textContent.includes("已停止")'));
  await action.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='search').mcpAnswer=${JSON.stringify(direct)};return invoke('save_config',{config:c})})`);
  for(const text of ['stdio-auth-error','stdio-rpc-error','stdio-malformed','stdio-exit','stdio-hang']){
    const failureSid=await runSearch(text);
    if(text==='stdio-hang'){await until(()=>action.evaluate('busy && !document.querySelector("#stop").disabled'),'direct action Stop ready');await action.evaluate('document.querySelector("#stop").click()');}
    await until(()=>action.evaluate('!busy'),text);assert.equal(await action.evaluate('document.querySelector("#err").hidden'),false,text);
    assert.equal(await action.evaluate('document.querySelectorAll(".assistant").length'),0);
    assert.equal((await action.evaluate(`invoke('get_session',{id:${JSON.stringify(failureSid)}})`)).messages.length,1);
  }
  await action.screenshot('perplexity-search-stopped');
  assert.equal(requestCount,apiBeforePi,'direct MCP never falls back to application AI');
  assert.equal(mcpCalls.length,mcpBeforePi,'direct MCP never calls unrelated HTTP MCP');
  console.log('PASS: research tool/intermediate/final UI and history; direct stdio Search settings/prompt, Markdown sources, follow-up/regenerate/history snapshots, Stop/errors without fallback. Model-free fixtures only.');
  await chat.evaluate(`invoke('get_config').then(c=>{c.mcpServers=c.mcpServers.filter(s=>s.id!=='perplexity');c.actionItems.find(a=>a.id==='search').mcpAnswer=null;return invoke('save_config',{config:c})})`);
  await chat.evaluate(`invoke('get_config').then(c=>{c.aiProviders=${JSON.stringify(beforePi.aiProviders)};c.actionItems=c.actionItems.filter(a=>a.id!=='pi-demo');return invoke('save_config',{config:c})})`);
  await chat.evaluate('newSession()');await settings.evaluate('load()');
  console.log('PASS: Pi settings persistence/narrow layout, no API configured, UTF-8 preview versus authoritative Markdown, hide without cancel, follow-up/regeneration/history routing snapshots, Stop in both windows, timeout/protocol/startup/process failures without saved partial answers, no API/MCP traffic. Model-free RPC fixture only.');
  // Alpha17/18: public Profile routing and message-task contracts; chat-window
  // message actions dispatch to the action window (model-free launchers only).
  const alphaConfig=await chat.evaluate(`invoke('get_config')`);
  assert.equal(!!alphaConfig.autoCopyChatSelection,false);
  assert.equal(!!alphaConfig.autoCopyActionSelection,false);
  const taskAction={id:'a17-task',name:'消息夹具',enabled:true,prompt:'{{text}}',cli:cliConfig};
  const fixtureProfiles=[['pi',piConfig],['opencode',{...ocConfig,tools:true,mcpServers:['docs','remote'],websearch:false}],['cli',cliConfig]].map(([kind,config])=>({id:'a17-'+kind,name:'Profile '+kind,systemPrompt:'',userPromptTemplate:null,modelOverride:null,mcpServerIds:[],actionIds:['a17-task','a17-off','a17-browser','missing'],[kind]:config}));
  await chat.evaluate(`invoke('get_config').then(c=>{c.promptProfiles.push(...${JSON.stringify(fixtureProfiles)});c.actionItems.push(${JSON.stringify(taskAction)},{id:'a17-off',name:'Disabled',enabled:false,prompt:'{{text}}'},{id:'a17-browser',name:'Browser',enabled:true,searchEngine:'Browser|https://example.org/?q={{queryString}}'});return invoke('save_config',{config:c})})`);
  await chat.evaluate('showSettings()');await settings.evaluate(`load().then(()=>setTab('profiles'))`);
  for(const p of fixtureProfiles){
    assert.equal(await settings.evaluate(`document.querySelector('#profiles [data-id="${p.id}"] [data-field=backend]')?.value`),p.id.slice(4));
  }
  await settings.evaluate(`document.querySelectorAll('#profiles > details').forEach(c=>c.open=c.dataset.id==='a17-opencode');const c=document.querySelector('#profiles [data-id=a17-opencode]');c.querySelector('[data-group=backend]').open=true;c.querySelector('[data-group=backend]').scrollIntoView({block:'start'})`);
  await settings.screenshot('alpha17-profile-opencode-backend');
  const nativeNames=await chat.evaluate(`invoke('list_opencode_mcp',{profileDirectory:${JSON.stringify(ocSource)}})`);
  assert.deepEqual(nativeNames,[{name:'disabled',disabled:true},{name:'docs',disabled:false},{name:'remote',disabled:false},{name:'unselected',disabled:false}]);
  await settings.evaluate(`document.querySelector('#profiles [data-id=a17-opencode] [data-field=opencode-read-mcp]').click()`);
  await until(()=>settings.evaluate(`!!document.querySelector('#profiles [data-id=a17-opencode] [data-native-mcp=unselected]')`),'native names-only MCP discovery');
  assert.equal(await settings.evaluate(`document.querySelector('#profiles [data-id=a17-opencode] [data-native-mcp=disabled]').disabled`),true);
  await settings.evaluate(`const c=document.querySelector('#profiles [data-id=a17-opencode]');c.querySelector('[data-native-mcp=remote]').click();c.querySelector('[data-native-mcp=remote]').click();c.querySelector('[data-field=opencode-websearch]').click();c.querySelector('[data-field=opencode-websearch]').click();c.querySelector('fieldset').scrollIntoView({block:'center'});save()`);
  // Checkbox round-trip preserves explicit selection, never imports the other servers.
  const expectedNative={...fixtureProfiles[1].opencode,mcpServers:['docs','remote']};
  fixtureProfiles[1].opencode=expectedNative;
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath,'utf8')).promptProfiles.find(p=>p.id==='a17-opencode').opencode,expectedNative);
  await settings.screenshot('native-mcp-settings');
  await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:640,deviceScaleFactor:1,mobile:false});
  assert.equal(await settings.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
  await settings.screenshot('native-mcp-settings-narrow');await chat.call('Emulation.clearDeviceMetricsOverride');
  await settings.evaluate(`const c=document.querySelector('#profiles [data-id=a17-opencode]');c.querySelector('[data-group=backend]').open=false;c.querySelector('[data-group=resources]').open=true;c.querySelector('[data-group=actions]').open=true;c.querySelector('[data-group=resources]').scrollIntoView({block:'start'})`);
  await settings.screenshot('alpha17-profile-backends-actions');
  await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:640,deviceScaleFactor:1,mobile:false});
  assert.equal(await settings.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
  await settings.screenshot('alpha17-profile-actions-narrow');await chat.call('Emulation.clearDeviceMetricsOverride');
  await settings.evaluate(`setTab('general')`);await settings.screenshot('alpha17-general-copy-settings');
  await chat.evaluate('showChat()');
  const apiBeforeProfiles=requestCount;
  for(const p of fixtureProfiles){
    await chat.evaluate(`newSession(${JSON.stringify(p.id)})`);
    const model=await chat.evaluate('document.querySelector("#backend-model").textContent');
    assert.ok(model.includes(p.id==='a17-opencode'?'fixture/text-only':p.id==='a17-cli'?'fixture-model':piConfig.model));
    if(p.id==='a17-opencode')await chat.screenshot('chat-status-idle');
    await chat.evaluate(`document.querySelector('#inp').value=${JSON.stringify(p.id==='a17-opencode'?'oc-mcp profile fixture':'profile fixture')};document.querySelector('#inp').dispatchEvent(new Event('input'));document.querySelector('#send').click()`);
    if (p.id==='a17-cli') await until(()=>chat.evaluate('busy && !document.querySelector("#progress").hidden && getComputedStyle(document.querySelector("#progress")).display==="flex" && document.querySelector("#progress-text").textContent.length>0'),'dynamic progress status visible during slow CLI send');
    if(p.id==='a17-cli')await chat.screenshot('chat-status-running');
    await until(()=>chat.evaluate('!busy && !!document.querySelector(".assistant")'),'Profile '+p.id+' fixture answer');
    assert.match(await chat.evaluate('document.querySelector("#progress-text").textContent'),/^已完成 · \d+s$/);
    assert.equal(await chat.evaluate('document.querySelector("#backend-model").textContent'),model,'backend/model stays fixed through request');
    assert.equal(await chat.evaluate('document.querySelectorAll("#chat-view [role=status]").length'),1,'each backend has a single chat live status');
    const saved=await chat.evaluate(`invoke('get_session',{id:sid})`);
    assert.deepEqual(saved.profileSnapshot,p);
    assert.equal(saved.messages.length,2);
    await chat.screenshot('alpha17-'+p.id+'-complete');
    if(p.id==='a17-opencode'){
      await chat.evaluate('toggleSide()');await chat.screenshot('chat-status-history');await chat.evaluate('toggleSide()');
      await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:640,deviceScaleFactor:1,mobile:false});
      assert.equal(await chat.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
      await chat.screenshot('chat-status-narrow');await chat.call('Emulation.clearDeviceMetricsOverride');
    }
  }
  assert.equal(requestCount,apiBeforeProfiles,'non-API Profiles never fall back to API');
  const parentId=await chat.evaluate('sid');
  const parentBefore=await chat.evaluate(`invoke('get_session',{id:sid})`);
  async function messageMenu(page,selector,selected=false){
    await page.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.scrollIntoView({block:'center'});window.getSelection().removeAllRanges();${selected?"const r=document.createRange();r.selectNodeContents(el);window.getSelection().addRange(r);":""}el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:180,clientY:180}))})()`);
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.ma-menu button')].map(b=>b.textContent)`),['消息夹具'],'only associated enabled non-browser actions, no Copy');
  }
  await messageMenu(chat,'.assistant > .c',true);await chat.screenshot('alpha18-chat-message-menu');
  const selectedChildText=await chat.evaluate('window.getSelection().toString()');
  const previousActionSid=await action.evaluate('sid');
  await chat.evaluate(`document.querySelector('.ma-menu button').click()`);
  await until(()=>action.evaluate(`sid && sid!==${JSON.stringify(previousActionSid)}`),'chat message action dispatches to the action window');
  await until(()=>action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible().then(v=>v&&busy)'),'action window shown and running');
  assert.equal(await chat.evaluate('document.querySelector(".ma-card")===null'),true,'chat never renders an inline task card');
  await until(()=>action.evaluate('!busy'),'dispatched action complete');
  assert.equal(await action.evaluate('document.querySelector("#aid").textContent'),'消息夹具');
  const childId=await action.evaluate('sid');
  assert.notEqual(childId,parentId);
  const childSaved=await chat.evaluate(`invoke('get_session',{id:${JSON.stringify(childId)}})`);
  assert.equal(childSaved.actionContext.selectedText,selectedChildText,'selection, not Markdown source, passed to child');
  assert.equal(childSaved.actionContext.parentSessionId,parentId,'dispatched child keeps its parent link');
  assert.deepEqual((await chat.evaluate(`invoke('get_session',{id:${JSON.stringify(parentId)}})`)).messages,parentBefore.messages,'child never mutates parent messages');
  await action.screenshot('alpha18-action-from-chat');
  await chat.evaluate('newSession()');await chat.evaluate(`openS(${JSON.stringify(parentId)})`);
  await until(()=>chat.evaluate(`document.querySelector('.ma-card')?.dataset.sessionId===${JSON.stringify(childId)}`),'child restored with parent');
  await chat.screenshot('alpha18-inline-restored');
  // Whole-message fallback; cancellation and preview live in the action window.
  await chat.evaluate(`document.querySelector('#inp').value='cli-hang';document.querySelector('#inp').dispatchEvent(new Event('input'));document.querySelector('#send').click()`);
  await until(()=>chat.evaluate('busy && !document.querySelector("#stop").disabled'),'parent fixture Stop');
  await chat.evaluate(`document.querySelector('#stop').click()`);await until(()=>chat.evaluate('!busy'),'parent stopped');
  await messageMenu(chat,'.m.user:last-of-type > .c');
  const beforeHangSid=await action.evaluate('sid');
  await chat.evaluate(`document.querySelector('.ma-menu button').click()`);
  await until(()=>action.evaluate(`sid && sid!==${JSON.stringify(beforeHangSid)} && !document.querySelector('#stop').disabled && document.querySelector('.assistant')?.textContent.includes('CLI 演示')`),'dispatched action Stop ready');
  await action.screenshot('alpha18-action-dispatched-streaming');
  await action.evaluate('document.querySelector("#stop").click()');
  await until(()=>action.evaluate('!busy'),'dispatched action stopped');
  assert.equal(await action.evaluate('document.querySelector("#status").textContent'),'已停止');
  assert.equal(await action.evaluate('document.querySelectorAll(".assistant").length'),0,'stopped preview is cleared');
  const stoppedChildId=await action.evaluate('sid');
  const stoppedChild=await chat.evaluate(`invoke('get_session',{id:${JSON.stringify(stoppedChildId)}})`);
  assert.equal(stoppedChild.actionContext.selectedText,'cli-hang','without selection the entire user message is used');
  assert.equal(stoppedChild.messages.filter(m=>m.role==='assistant').length,0,'stopped child does not persist preview');
  await action.screenshot('alpha18-action-dispatched-stopped');
  await chat.evaluate('newSession()');await chat.evaluate(`openS(${JSON.stringify(parentId)})`);
  await until(()=>chat.evaluate(`document.querySelectorAll('.ma-card').length===2`),'completed and stopped children restored');
  assert.equal(await chat.evaluate(`document.querySelector('.ma-card[data-session-id="${stoppedChildId}"] .ma-status').textContent`),'未完成');
  // A different Profile opens a blank conversation, leaving saved history untouched.
  await chat.evaluate(`showSettings();[...document.querySelectorAll('#profile-choices button')].find(b=>b.textContent.includes('普通聊天')).click()`);
  await until(()=>chat.evaluate(`!profileSwitching && document.querySelector('#profile').value==='keep' && document.querySelector('#msgs').children.length===0 && document.querySelector('#settings-view').hidden`),'switch Profile clears view, not history');
  assert.equal((await chat.evaluate(`invoke('get_session',{id:${JSON.stringify(parentId)}})`)).messages.length,3);
  const previousActionId=await action.evaluate('sid');
  await chat.evaluate(`invoke('get_config').then(c=>{c.defaultProfileId='a17-cli';return invoke('save_config',{config:c})}).then(()=>invoke('run_action',{actionId:'a17-task',selectedText:'action parent'}))`);
  await until(()=>action.evaluate(`sid!==${JSON.stringify(previousActionId)}`),'new action parent session');
  await until(()=>action.evaluate('!busy && !!document.querySelector(".assistant")'),'action message parent');
  // Default Profile supplies action-window associations when no Profile snapshot exists.
  await chat.evaluate(`invoke('get_config').then(c=>{c.defaultProfileId='a17-cli';return invoke('save_config',{config:c})})`);
  await messageMenu(action,'.assistant');await action.screenshot('alpha17-action-message-menu');
  await action.evaluate(`document.querySelector('.ma-menu button').click()`);
  await until(()=>action.evaluate(`document.querySelector('.ma-card .ma-status')?.textContent==='已完成'`),'action inline complete');
  await action.evaluate(`window.getSelection().removeAllRanges();out.scrollTop=out.scrollHeight`);
  await action.screenshot('alpha17-action-inline-complete');
  await action.call('Emulation.setDeviceMetricsOverride',{width:360,height:640,deviceScaleFactor:1,mobile:false});
  await action.evaluate('out.scrollTop=out.scrollHeight');
  assert.equal(await action.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
  await action.screenshot('alpha17-action-inline-narrow');await action.call('Emulation.clearDeviceMetricsOverride');
  // Replacing the floating action must settle its active child before clearing the view.
  await action.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='a17-task').prompt='cli-hang';return invoke('save_config',{config:c})})`);
  await messageMenu(action,'.assistant');await action.evaluate(`document.querySelector('.ma-menu button').click()`);
  await until(()=>action.evaluate(`document.querySelectorAll('.ma-card').length===2 && !document.querySelector('.ma-card:last-child .ma-stop').disabled`),'action child cancellation ready');
  const replacedChildId=await action.evaluate(`document.querySelector('.ma-card:last-child').dataset.sessionId`), replacedParentId=await action.evaluate('sid');
  await action.evaluate(`invoke('get_config').then(c=>{c.actionItems.find(a=>a.id==='a17-task').prompt='{{text}}';return invoke('save_config',{config:c})}).then(()=>invoke('run_action',{actionId:'a17-task',selectedText:'replacement parent'}))`);
  await until(()=>action.evaluate(`sid!==${JSON.stringify(replacedParentId)} && !busy && !!document.querySelector('.assistant')`),'new action waits for stopped child then completes');
  assert.equal((await action.evaluate(`invoke('get_session',{id:${JSON.stringify(replacedChildId)}})`)).messages.filter(m=>m.role==='assistant').length,0);
  assert.equal(await action.evaluate(`document.querySelectorAll('.ma-card').length`),0,'new action clears settled child cards only');
  // Alpha.22: real files written by protocol fixtures, never AI path claims.
  const artifactProfiles=[
    {id:'art-pi',name:'Pi 研究产物',pi:{...piConfig,research:true}},
    {id:'art-oc',name:'OpenCode 产物',opencode:{...ocConfig,tools:true,mcpServers:['docs','remote'],websearch:false}},
    {id:'art-cli',name:'CLI 产物',cli:{...cliConfig,workingDirectory:''}},
    {id:'art-shared',name:'共享目录',cli:cliConfig}
  ].map(p=>({systemPrompt:'',mcpServerIds:[],actionIds:[],...p}));
  await chat.evaluate(`invoke('get_config').then(c=>{c.promptProfiles.push(...${JSON.stringify(artifactProfiles)});return invoke('save_config',{config:c})})`);
  await chat.evaluate('showChat();newSession("art-cli")');
  assert.equal(await chat.evaluate('document.querySelector("#artifacts-button").hidden && document.querySelector("#artifact-panel").hidden'),true,'no files means no artifact UI');
  await chat.screenshot('artifacts-default');
  async function artifactSend(text){await chat.evaluate(`document.querySelector('#inp').value=${JSON.stringify(text)};send()`);await until(()=>chat.evaluate('!busy'),'artifact request settled');}
  const artifactSessions=[];
  for(const p of artifactProfiles){
    await chat.evaluate(`newSession(${JSON.stringify(p.id)})`);
    await artifactSend('artifact-fixture');
    const id=await chat.evaluate('sid');artifactSessions.push(id);
    const rows=await chat.evaluate(`invoke('list_artifacts',{sessionId:sid})`);
    if(p.id==='art-shared'){assert.equal(rows.length,0,'shared working directory is never scanned');continue;}
    assert.equal(rows.length,2,p.id+' discovers Markdown and PNG');
    await until(()=>chat.evaluate('!!document.querySelector(".artifact-preview h2") && document.querySelector(".artifact-preview img")?.naturalWidth===960'),'rendered Markdown with confined relative PNG');
    assert.equal(await chat.evaluate('window.artifactInjected===undefined && !document.querySelector(".artifact-preview img[onerror]")'),true,'raw HTML stays inert');
    const md=rows.find(r=>r.path.endsWith('.md'));
    assert.match((await chat.evaluate(`invoke('read_artifact',{sessionId:sid,id:${md.id}})`)).text,/研究产物/);
    assert.match(await chat.evaluate(`invoke('read_artifact',{sessionId:'other-session',id:${md.id}}).then(()=>'',String)`),/不属于/);
    assert.ok(await chat.evaluate(`invoke('read_artifact_image',{sessionId:sid,id:${md.id},relative:'../../outside.png'}).then(()=>false,()=>true)`),'relative image escape denied');
    if(p.id==='art-pi'){
      await chat.call('Emulation.setDeviceMetricsOverride',{width:1200,height:820,deviceScaleFactor:1,mobile:false});
      assert.equal(await chat.evaluate('document.querySelector(".conversation").getBoundingClientRect().right<=document.querySelector("#artifact-panel").getBoundingClientRect().left && getComputedStyle(document.querySelector(".conversation")).display!=="none"'),true,'wide split keeps conversation visible');
      await chat.screenshot('artifacts-markdown-wide');
      await chat.evaluate('document.querySelector(".artifact-raw").click()');
      await until(()=>chat.evaluate('document.querySelector(".artifact-preview > pre")?.textContent.startsWith("# 研究产物")'),'raw Markdown toggle');
      await chat.screenshot('artifacts-raw-wide');
      const image=rows.find(r=>r.path.endsWith('.png'));
      await chat.evaluate(`(()=>{const files=document.querySelector('.artifact-files');files.value='${image.id}';files.dispatchEvent(new Event('change'))})()`);
      await until(()=>chat.evaluate('document.querySelector(".artifact-picture")?.naturalWidth===960'),'standalone raster preview');
      assert.equal(await chat.evaluate('document.querySelector(".artifact-preview").scrollWidth===document.querySelector(".artifact-preview").clientWidth'),true,'default image fits panel');
      await chat.screenshot('artifacts-image-wide');
      await chat.evaluate('document.querySelector(".artifact-zoom").click()');
      assert.equal(await chat.evaluate('document.querySelector(".artifact-picture").clientWidth===960 && document.querySelector(".artifact-preview").scrollWidth>document.querySelector(".artifact-preview").clientWidth'),true,'zoom displays actual image pixels with horizontal scrolling');
      assert.equal(await chat.evaluate('document.querySelector(".artifact-zoom").getAttribute("aria-pressed")'),'true','zoom state is accessible');
      await chat.screenshot('artifacts-image-zoom');
      await chat.evaluate(`artifacts.load(sid)`);
      await until(()=>chat.evaluate('document.querySelector(".artifact-picture")?.naturalWidth===960'),'image reloaded');
      assert.equal(await chat.evaluate('document.querySelector(".artifact-zoom").getAttribute("aria-pressed")'),'false','reload resets accessible zoom state');
      await chat.evaluate(`(()=>{const files=document.querySelector('.artifact-files');files.value='${md.id}';files.dispatchEvent(new Event('change'))})()`);
      await until(()=>chat.evaluate('!!document.querySelector(".artifact-preview h2")'),'back to rendered view');
      await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:640,deviceScaleFactor:1,mobile:false});
      assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".conversation")).display==="none" && document.documentElement.scrollWidth<=innerWidth'),true,'narrow artifact view does not squeeze chat or overflow');
      await chat.screenshot('artifacts-markdown-narrow');
      await chat.evaluate('document.querySelector(".artifact-close").click()');
      assert.equal(await chat.evaluate('document.querySelector("#artifact-panel").hidden && getComputedStyle(document.querySelector(".conversation")).display==="flex"'),true,'close returns to chat');
      await chat.screenshot('artifacts-closed-narrow');
      await chat.evaluate('document.querySelector("#artifacts-button").click()');
      assert.equal(await chat.evaluate('document.querySelector("#artifacts-button").getAttribute("aria-expanded")'), 'true');
      await chat.call('Emulation.clearDeviceMetricsOverride');
      await chat.evaluate('document.querySelector(".artifact-close").click()');
      await artifactSend('artifact-fixture update');
      assert.equal(await chat.evaluate('document.querySelector("#artifact-panel").hidden'),true,'follow-up respects user-closed panel');
      const updated=await chat.evaluate(`invoke('list_artifacts',{sessionId:sid})`);assert.equal(updated.length,2,'same path updates without duplicate');
      assert.match((await chat.evaluate(`invoke('read_artifact',{sessionId:sid,id:${md.id}})`)).text,/\| 版本 \| 2 \|/,'same-size content change detected');
    }
    await chat.evaluate('newSession()');
    assert.equal(await chat.evaluate('document.querySelector("#artifacts-button").hidden'),true,'session reset clears artifacts');
    await chat.evaluate(`openS(${JSON.stringify(id)})`);
    await until(()=>chat.evaluate('!document.querySelector("#artifact-panel").hidden && !!document.querySelector(".artifact-preview h2")'),'history restores artifact records');
  }
  for(const mode of ['cli-error','cli-hang']){
    await chat.evaluate('newSession("art-cli")');
    if(mode==='cli-hang'){
      await chat.evaluate('document.querySelector("#inp").value="artifact-fixture cli-hang";send()');
      await until(()=>chat.evaluate('piReady && document.querySelector("#msgs").textContent.includes("自定义 CLI")'),'files written before Stop');
      await chat.evaluate('stopPi()');await until(()=>chat.evaluate('!busy'),'artifact Stop settled');
    }else await artifactSend('artifact-fixture '+mode);
    assert.equal((await chat.evaluate(`invoke('list_artifacts',{sessionId:sid})`)).length,2,'retain real outputs after '+mode);
    assert.equal((await chat.evaluate(`invoke('get_session',{id:sid})`)).messages.filter(m=>m.role==='assistant').length,0,'failed partial answer not persisted');
  }
  const piArtifactSid=artifactSessions[0];
  const piOutput=fs.readdirSync(appDir,{recursive:true}).find(file=>file.includes('research-'+piArtifactSid)&&file.endsWith('研究笔记.md'));
  assert.ok(piOutput,'fixture output exists in Pi research workspace');fs.unlinkSync(path.join(appDir,piOutput));
  await chat.evaluate('newSession()');await chat.evaluate(`openS(${JSON.stringify(piArtifactSid)})`);
  await until(()=>chat.evaluate('document.querySelector(".artifact-preview").textContent.includes("文件已移动或删除")'),'history missing file state');
  await chat.screenshot('artifacts-missing');
  await chat.evaluate(`invoke('delete_session',{id:${JSON.stringify(piArtifactSid)}})`);
  assert.equal((await chat.evaluate(`invoke('list_artifacts',{sessionId:${JSON.stringify(piArtifactSid)}})`)).length,0,'delete removes metadata');
  assert.ok(fs.existsSync(path.join(appDir,path.dirname(path.dirname(piOutput)),'images','chart.png')),'session deletion never deletes output files');
  console.log('PASS: alpha22 Pi/OpenCode/CLI actual artifacts, no shared-directory scan, Markdown/raw and inert HTML, relative images and escapes, wide/narrow/zoom/close, history/missing/isolation/deletion, same-size updates, failure and Stop.');
  await chat.evaluate(`invoke('get_config').then(c=>{c.promptProfiles=Array.from({length:18},(_,i)=>({id:'quick-'+i,name:'研究 Profile '+i+' · 较长的名称用于窄屏换行检查',systemPrompt:'',mcpServerIds:[],actionIds:[]}));c.defaultProfileId='quick-0';return invoke('save_config',{config:c})}).then(()=>newSession())`);
  await chat.evaluate('showSettings()');
  await chat.call('Emulation.setDeviceMetricsOverride',{width:480,height:640,deviceScaleFactor:1,mobile:false});
  assert.equal(await chat.evaluate('document.querySelector("#profile-choices").scrollHeight>document.querySelector("#profile-choices").clientHeight && document.querySelector("#settings-frame").clientHeight>150 && document.documentElement.scrollWidth<=innerWidth'),true,'many long choices scroll without displacing settings');
  await chat.screenshot('settings-profile-quick-many');
  await chat.call('Emulation.clearDeviceMetricsOverride');
  await chat.evaluate(`invoke('get_config').then(c=>{c.promptProfiles=[];c.defaultProfileId=null;return invoke('save_config',{config:c})})`);
  await until(()=>chat.evaluate('document.querySelectorAll("#profile-choices button").length===1 && document.querySelector("#profile-choices button").textContent==="普通聊天"'),'removed Profiles disappear and empty config offers normal chat');
  await chat.screenshot('settings-profile-quick-empty');
  await chat.evaluate('document.querySelector("#profile-choices button").click()');
  await until(()=>chat.evaluate('!profileSwitching && document.querySelector("#settings-view").hidden && document.querySelector("#profile").value===""'),'empty-config choice starts normal chat');
  console.log('PASS: alpha23 settings two-click Profile choice, no chat icon, keyboard/composer focus, no configuration writes, retained draft/history, busy disabling, many/narrow/empty/removed choices.');
  await chat.evaluate(`invoke('save_config',{config:${JSON.stringify(alphaConfig)}})`);
  await chat.evaluate('newSession()');await settings.evaluate('load()');
  console.log('PASS: alpha17/18 fixture-backed Profile backends/snapshots, filtered message menus, selected/whole-message child tasks dispatched to the action window, Stop and history restoration, parent isolation and asynchronous Profile switching.');
  fs.writeFileSync(configPath, '{broken');
  await chat.evaluate('showSettings()');
  await settings.evaluate('document.querySelector("#tab-ai").click(); const name=document.querySelectorAll("#provs input")[1]; name.value="Must not publish"; name.dispatchEvent(new Event("change")); save()');
  await until(() => settings.evaluate('document.querySelector("#msg").textContent.startsWith("保存失败:")'), 'save failure visible in integrated form');
  assert.equal(await settings.evaluate('document.querySelectorAll("#provs input")[1].value'), 'Must not publish', 'failed save keeps form edits');
  assert.equal(await settings.evaluate(`invoke('get_config').then(c => c.aiProviders[0].name)`), 'Edited');
  assert.equal(fs.readFileSync(configPath, 'utf8'), '{broken');
  await settings.evaluate('document.querySelector(".bar").scrollIntoView()');
  await settings.screenshot('parity-settings-save-error');
  console.log('PASS: WebView2 chat/action streaming, multiline follow-up, action persistence, regeneration into new session with old history retained, configured actions add/edit/disable/reorder/delete/hot reload, request isolation, history reload/deletion, error recovery, Markdown/Mermaid, inert HTML, configuration IPC success/failure.');
  execFileSync('powershell.exe', ['-NoProfile', '-Command', `
    Add-Type -TypeDefinition 'using System;using System.Text;using System.Runtime.InteropServices;public class Close{public delegate bool EnumProc(IntPtr h,IntPtr p);[DllImport("user32.dll")]public static extern bool EnumWindows(EnumProc f,IntPtr p);[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern int GetWindowText(IntPtr h,StringBuilder s,int n);[DllImport("user32.dll")]public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);public static void Chat(uint pid){bool found=false;EnumWindows((h,p)=>{uint id;GetWindowThreadProcessId(h,out id);var title=new StringBuilder(256);GetWindowText(h,title,256);if(id==pid&&title.ToString()=="Select2AI Chat"){found=true;PostMessage(h,0x10,IntPtr.Zero,IntPtr.Zero);return false;}return true;},IntPtr.Zero);if(!found)throw new Exception("Test chat window not found");}}'
    [Close]::Chat(${child.pid})
  `], {windowsHide:true});
  await until(() => chat.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible().then(v=>!v)'), 'closing main window hides to tray');
  assert.equal(child.exitCode, null, 'background process remains available');
  const shortcutFailure = process.env.TAURI_TEST_CONFLICT === '1' || process.env.TAURI_TEST_HOTKEY === 'not-a-valid-key';
  assert.equal(await chat.evaluate('!document.querySelector("#shortcut-error").hidden'), shortcutFailure, 'shortcut registration feedback');
  if (shortcutFailure) {
    assert.match(await chat.evaluate('document.querySelector("#shortcut-error").textContent'), /注册失败/);
    await chat.evaluate('showChat()');
    assert.equal(await chat.evaluate('const el=document.querySelector("#shortcut-error"); el.scrollHeight<=el.clientHeight && el.getBoundingClientRect().bottom<=document.querySelector("#msgs").getBoundingClientRect().top'), true, 'long error text does not shrink or overlap chat');
    await chat.evaluate('document.querySelector("#msgs").scrollTop=0');
    await chat.screenshot(process.env.TAURI_TEST_CONFLICT === '1' ? 'parity-shortcut-conflict' : 'parity-shortcut-invalid');
    await chat.evaluate('showSettings()');
  }
  const beforeShortcut = requestCount;
  nativeTray('Hotkey');
  if (shortcutFailure || shortcutDisabled) {
    await sleep(500);
    assert.equal(await chat.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), false, 'failed/disabled shortcut cannot restore window');
  } else {
    await until(() => chat.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), 'global shortcut restores hidden chat');
    assert.equal(await chat.evaluate('document.querySelector("#settings-view").hidden'), true);
    await chat.evaluate('setSide(true)');
    assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".side")).display'), 'flex');
    nativeTray('Hotkey');
    await until(() => chat.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible().then(v=>!v)'), 'shortcut hides chat again');
    nativeTray('Hotkey');
    await until(() => chat.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), 'shortcut restores chat');
    assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".side")).display'), 'none', 'shortcut activation collapses the sidebar');
    nativeTray('Hotkey');
    await until(() => chat.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible().then(v=>!v)'), 'repeated shortcut hides chat');
    nativeTray('Hotkey');
    await until(() => chat.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), 'third shortcut restores chat');
    await chat.evaluate('showSettings()');
  }
  assert.equal(requestCount,beforeShortcut,'shortcut never sends an AI request');
  const trayIcon = nativeTray('Probe');
  assert.ok(trayIcon.rect.right > trayIcon.rect.left, 'Shell registered this process tray icon');
  nativeTray('Left');
  await until(() => chat.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), 'single tray click restores chat');
  assert.equal(await chat.evaluate('document.querySelector("#settings-view").hidden'), true, 'tray click switches from settings to chat');
  await chat.evaluate('document.querySelector("#inp").value="Tray draft"');
  const chatHandle = nativeWindows(child.pid).find(w=>w.title==='Select2AI Chat').handle;
  assert.deepEqual(nativeTray('Menu',1,'parity-tray-menu').names, ['打开聊天','设置','退出']);
  await until(() => chat.evaluate('!document.querySelector("#settings-view").hidden'), 'native tray Settings opens embedded page');
  execFileSync('powershell.exe', ['-NoProfile','-Command', `Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class Minimize{[DllImport("user32.dll")]public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);}';[Minimize]::PostMessage([IntPtr]${chatHandle},0x112,[IntPtr]0xf020,[IntPtr]::Zero)|Out-Null`], {windowsHide:true});
  await until(() => chat.evaluate('window.__TAURI__.window.getCurrentWindow().isMinimized()'), 'native system minimize');
  if (!shortcutFailure && !shortcutDisabled) nativeTray('Hotkey');
  else nativeTray('Menu',0);
  await until(() => chat.evaluate('window.__TAURI__.window.getCurrentWindow().isMinimized().then(v=>!v)'), 'tray Open restores minimized window');
  assert.equal(await chat.evaluate('document.querySelector("#settings-view").hidden'), true);
  assert.equal(await chat.evaluate('document.querySelector("#inp").value'), 'Tray draft');
  assert.equal(nativeWindows(child.pid).find(w=>w.title==='Select2AI Chat').handle,chatHandle, 'tray restores existing HWND');
  assertSingleTaskbarEntry();
  nativeTray('Menu',2);
  await until(() => child.exitCode !== null, 'native tray Exit terminates background process');
  assert.equal(child.exitCode, 0);
  console.log('PASS: native tray registration, single-click callback, native menu Settings/Open/Exit, hide-on-close, minimized restore and same-window draft preservation.');
})().catch(error => {
  console.error(error);
  const logPath = path.join(appDir, 'debug.log');
  if (fs.existsSync(logPath)) console.error(fs.readFileSync(logPath, 'utf8'));
  process.exitCode = 1;
}).finally(async () => {
  if (browserPage) { try { await browserPage.call('Browser.close'); } catch {} }
  else if (browserChild) browserChild.kill();
  for (const c of clients) c.close();
  if (hermesFixture) { try { hermesFixture.kill(); } catch {} }
  if (child) { child.kill(); await sleep(3000); }
  if (hotkeyOwner) hotkeyOwner.stdin.end('\n');
  server.closeAllConnections(); server.close();
  await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
});
