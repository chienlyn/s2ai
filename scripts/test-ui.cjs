// Real Windows Tauri/WebView2 + local SSE fixture; never reads live app data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const scratch = path.join(root, '.amp', 'in');
const artifacts = path.join(scratch, 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });
const profile = fs.mkdtempSync(path.join(scratch, 'parity-'));
const appDir = path.join(profile, 'Select2AI');
fs.mkdirSync(appDir);
const answer = '# 阅读视图验证\n\n**重点**与*说明*，包含 `inline code`。\n\n- 中文列表\n- English item\n\n| 项目 | 结果 |\n| --- | --- |\n| Markdown | 正常 |\n\n```js\nconst value = "<safe>";\n```\n\n```mermaid\ngraph LR\n A[选区] --> B[回答]\n```';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, description) {
  for (let i = 0; i < 150; i++) { const result = await fn(); if (result) return result; await sleep(100); }
  throw new Error('Timed out: ' + description);
}
async function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (!waiting.has(msg.id)) return;
    const { resolve, reject, timer } = waiting.get(msg.id);
    waiting.delete(msg.id); clearTimeout(timer);
    if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result);
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => { waiting.delete(key); reject(new Error(method + ' timeout')); }, 20000);
    waiting.set(key, { resolve, reject, timer });
    ws.send(JSON.stringify({ id: key, method, params }));
  });
  return {
    call, close: () => ws.close(),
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
let requestCount = 0;
const requests = [];
const followAnswer = '# 追问回答\n\nSecond answer, not the first.\n\n' + answer;
const clients = [];
const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  requestCount++;
  const request = JSON.parse(body); requests.push(request);
  if (request.messages.at(-1).content === 'fixture-fail') {
    res.writeHead(503); res.end('fixture unavailable'); return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const response = request.messages.at(-1).content.startsWith('追问') ? followAnswer : answer;
  for (let i = 0; i < response.length; i += 17) {
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: response.slice(i, i + 17) } }] }) + '\n\n');
    await sleep(35);
  }
  res.end('data: [DONE]\n\n');
});
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const configPath = path.join(appDir, 'config.json');
  const config = {
    aiProviders: [{ id: 'fixture', name: 'Local fixture', baseUrl: `http://127.0.0.1:${port}`, model: 'fixture', apiKey: '' }],
    defaultProviderId: 'fixture', mcpServers: [],
    promptProfiles: [{ id: 'keep', systemPrompt: 'preserve' }],
    actionItems: [
      {id:'copy', name:'Copy', enabled:true, isBuiltIn:true},
      {id:'search', name:'Search', enabled:true, isBuiltIn:true, searchEngine:'google|https://www.google.com/search?q={{queryString}}'},
      {id:'keep', name:'研报解释', enabled:true, isBuiltIn:false, prompt:'请解释 {{text}}', future:{keep:11}},
      {id:'disabled', name:'未启用', enabled:false, isBuiltIn:false, prompt:'Never run'}
    ],
    future: { nested: [1, 7] }, obsidian: { enabled: false, future: { keep: true } }
  };
  fs.writeFileSync(configPath, JSON.stringify(config));
  const exe = path.join(profile, 'parity.exe');
  fs.copyFileSync(process.env.TAURI_TEST_EXE || path.join(root, 'src-tauri/target/release/select2ai-tauri.exe'), exe);
  const reservation = http.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const debugPort = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  child = spawn(exe, [], { env: { ...process.env, APPDATA: profile,
    WEBVIEW2_USER_DATA_FOLDER: path.join(profile, 'webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort}` }, stdio: 'ignore' });
  child.on('error', error => console.error(error));
  const targets = await until(async () => {
    try { const rows = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json(); return rows.filter(r => r.type === 'page').length >= 5 && rows; }
    catch { return false; }
  }, 'five WebView2 windows');
  console.log('Targets:', targets.map(t => t.url));
  const page = async name => {
    const t = await until(async () => {
      const rows = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      return rows.find(t => name === 'main' ? /\/$|index\.html/.test(t.url) : t.url.includes(name + '.html'));
    }, name + ' navigation');
    assert.ok(t, name + ' target'); const c = await connect(t); clients.push(c); return c;
  };
  const chat = await page('chat');
  await until(() => chat.evaluate('typeof MarkdownView !== "undefined" && !!window.__TAURI__'), 'Markdown loaded');
  await chat.evaluate('window.__TAURI__.core.invoke("show_chat")');
  await chat.evaluate('document.querySelector("#inp").focus(); document.querySelector("#inp").value = "请验证 Markdown"; document.querySelector("#inp").setSelectionRange(document.querySelector("#inp").value.length,document.querySelector("#inp").value.length)');
  await chat.call('Input.dispatchKeyEvent', {type:'keyDown',key:'Enter',code:'Enter',text:'\r',unmodifiedText:'\r',modifiers:8,windowsVirtualKeyCode:13});
  await chat.call('Input.dispatchKeyEvent', {type:'keyUp',key:'Enter',code:'Enter',modifiers:8,windowsVirtualKeyCode:13});
  await chat.call('Input.insertText', {text:'第二行'});
  assert.equal(await chat.evaluate('document.querySelector("#inp").value'), '请验证 Markdown\n第二行', 'Shift+Enter inserts newline');
  await chat.evaluate('send(); document.querySelector("#inp").value = "下一条草稿"; send()');
  await until(() => chat.evaluate('!!document.querySelector(".assistant h2")'), 'streamed heading');
  assert.equal(await chat.evaluate('document.querySelector("#send").disabled && document.querySelector(".new").disabled'), true);
  assert.equal(await chat.evaluate('document.querySelector("#inp").value'), '下一条草稿', 'session allocation must not erase next draft');
  await chat.evaluate(`window.__TAURI__.event.emit('ai-event', {requestId:'foreign',event:{type:'text',text:'MUST NOT APPEAR'}})`);
  await chat.screenshot('parity-chat-streaming');
  assert.equal(await chat.evaluate('!!document.querySelector(".assistant svg")'), false, 'diagram waits for done');
  await until(() => chat.evaluate('!!document.querySelector(".assistant .diagram svg")'), 'local Mermaid SVG');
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
  await chat.evaluate(`openS(${JSON.stringify(sid)})`);
  await until(() => chat.evaluate('!!document.querySelector(".assistant .diagram svg")'), 'history diagram');
  await chat.evaluate('document.querySelector("#msgs").scrollTop = 0');
  assert.equal(await chat.evaluate('getComputedStyle(document.body).backgroundColor'), 'rgb(255, 255, 255)');
  await chat.screenshot('parity-chat');
  assert.equal(await chat.evaluate('document.querySelector("#msgs").scrollTop = document.querySelector("#msgs").scrollHeight; document.querySelector("#msgs").scrollTop > 0'), true, 'long chat answer scrolls');
  await chat.screenshot('parity-chat-scrolled');
  await chat.evaluate('document.querySelector("#msgs").scrollTop = 0');
  await chat.call('Emulation.setDeviceMetricsOverride', { width:480, height:640, deviceScaleFactor:1, mobile:false });
  assert.equal(await chat.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'narrow window has no horizontal overflow');
  await chat.screenshot('parity-chat-narrow');
  await chat.call('Emulation.clearDeviceMetricsOverride');
  await chat.call('Input.dispatchKeyEvent', {type:'keyDown',key:'b',code:'KeyB',modifiers:2,windowsVirtualKeyCode:66});
  assert.equal(await chat.evaluate('getComputedStyle(document.querySelector(".side")).display'), 'none');
  await chat.screenshot('parity-chat-collapsed');
  await chat.evaluate('toggleSide()');
  const action = await page('action');
  assert.equal(await action.evaluate(`Promise.all(Array.from({length:200}, () => window.__TAURI__.core.invoke('new_session'))).then(ids => new Set(ids).size)`), 200, 'rapid session allocation cannot merge independent actions');
  const selected = '原文选区\n' + '完整来源，不得截断。'.repeat(22);
  await action.evaluate(`window.__TAURI__.core.invoke('run_action', {actionId:'keep', selectedText:${JSON.stringify(selected)}})`);
  await until(() => action.evaluate('!!document.querySelector("#out h2")'), 'action streaming');
  assert.equal(await action.evaluate('document.querySelector("#regen").disabled && document.querySelector("#send").disabled'), true);
  await action.evaluate(`window.__TAURI__.event.emit('ai-event', {requestId:'foreign',event:{type:'text',text:'MUST NOT APPEAR'}})`);
  await action.screenshot('parity-action-streaming');
  await until(() => action.evaluate('!!document.querySelector("#out .diagram svg")'), 'action diagram');
  await until(() => action.evaluate('!document.querySelector("#regen").disabled'), 'action completed');
  assert.equal(await action.evaluate('document.querySelector("#out").textContent.includes("MUST NOT APPEAR")'), false);
  const actionSid = await action.evaluate(`window.__TAURI__.core.invoke('list_sessions').then(rows => rows.find(r => r.source === 'action').id)`);
  const seed = '> ' + selected.replaceAll('\n', '\n> ') + '\n\n请解释 ' + selected;
  assert.deepEqual(requests.at(-1).messages, [{role:'user', content:seed}]);
  assert.deepEqual(await action.evaluate(`window.__TAURI__.core.invoke('get_session', {id:${JSON.stringify(actionSid)}}).then(s => s.messages)`), [{role:'user',content:seed},{role:'assistant',content:answer}]);
  await action.evaluate('document.querySelector("#out").scrollTop = 0');
  assert.equal(await action.evaluate('getComputedStyle(document.body).backgroundColor'), 'rgb(255, 255, 255)');
  await action.screenshot('parity-action');
  assert.equal(await action.evaluate('document.querySelector("#out").scrollTop = document.querySelector("#out").scrollHeight; document.querySelector("#out").scrollTop > 0'), true, 'action answer scrolls');
  await action.screenshot('parity-action-scrolled');
  await action.evaluate('document.querySelector(".src").open = true; document.querySelector("#out").scrollTop = 0');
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
  await action.evaluate('send(); document.querySelector("#inp").value="保留草稿"; send(); regenerate()');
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
  const clipDone = new Promise((resolve, reject) => { clipboard.on('error', reject); clipboard.on('close', code => code === 0 ? resolve() : reject(new Error(clipError))); });
  try {
    await until(() => clipOutput.includes('ready'), 'clipboard snapshot');
    await action.evaluate('copyAnswer()');
    await until(() => action.evaluate('document.querySelector("#status").textContent === "已复制"'), 'copy latest answer');
  } finally { clipboard.stdin.end('\n'); await clipDone; }
  assert.equal(Buffer.from(clipOutput.trim().split(/\r?\n/).at(-1), 'base64').toString('utf8'), followAnswer, 'copy the latest raw answer, not the first answer or rendered HTML');
  await action.evaluate('document.querySelector("#out").scrollTop = document.querySelector("#out").scrollHeight');
  await action.screenshot('parity-action-followup');
  await action.evaluate('document.querySelector("#inp").value="fixture-fail"; send()');
  await until(() => action.evaluate('!document.querySelector("#err").hidden'), 'action error');
  assert.ok(await action.evaluate('document.querySelector("#err").textContent.includes("503")'));
  await action.screenshot('parity-action-error');
  await action.evaluate('regenerate()');
  await until(() => action.evaluate('!document.querySelector("#regen").disabled && !!document.querySelector("#out .diagram svg")'), 'regeneration complete');
  const actionRows = await action.evaluate(`window.__TAURI__.core.invoke('list_sessions').then(rows => rows.filter(r => r.source === 'action'))`);
  assert.equal(actionRows.length, 2, 'regeneration creates a new action session');
  assert.deepEqual(requests.at(-1).messages, [{role:'user',content:seed}], 'regeneration starts from original prompt, not follow-ups');
  const oldAction = await action.evaluate(`window.__TAURI__.core.invoke('get_session', {id:${JSON.stringify(actionSid)}})`);
  assert.deepEqual(oldAction.messages.slice(0,4), originalAction.messages, 'old conversation retained unchanged');
  await chat.evaluate(`openS(${JSON.stringify(actionSid)})`);
  await until(() => chat.evaluate('document.querySelectorAll(".assistant .diagram svg").length === 2'), 'action history reopens in chat');
  await action.evaluate('closeAction()');
  assert.equal(await action.evaluate('window.__TAURI__.window.getCurrentWindow().isVisible()'), false, 'action close hides without ACL error');
  const hostile = '<img src=x onerror="window.__markdownAttackExecuted=true">\n\n[jump](javascript:alert(1))';
  await action.evaluate(`MarkdownView.render(document.querySelector('#out'), ${JSON.stringify(hostile)}, true)`);
  assert.deepEqual(await action.evaluate('({active: !!document.querySelector("#out img, #out a"), executed: !!window.__markdownAttackExecuted, text: document.querySelector("#out").textContent})'),
    { active: false, executed: false, text: hostile.replace('\n\n', '\n') });
  for (const source of ['invalid diagram!!!', 'graph LR\n A -->']) {
    await action.evaluate(`MarkdownView.render(document.querySelector('#out'), ${JSON.stringify('```mermaid\n' + source + '\n```')}, true)`);
    assert.equal(await action.evaluate('document.querySelector("#out pre").textContent'), source);
    assert.equal(await action.evaluate('document.body.textContent.includes("Syntax error in text")'), false, 'failed diagrams must not leave visible error layers outside the answer');
  }
  const settings = await page('settings');
  await chat.evaluate('window.__TAURI__.core.invoke("show_settings")');
  await until(() => settings.evaluate('!!document.querySelector("#provs input")'), 'settings form loaded');
  assert.equal(await settings.evaluate('getComputedStyle(document.body).backgroundColor'), 'rgb(255, 255, 255)');
  await settings.screenshot('parity-settings');
  await settings.evaluate('addMcp(); document.querySelector("#mcps").scrollIntoView()');
  await settings.screenshot('parity-settings-mcp');
  const toolbar = await page('toolbar');
  assert.equal(await toolbar.evaluate('getComputedStyle(document.body).backgroundColor'), 'rgba(28, 28, 32, 0.9)', 'toolbar stays dark');
  assert.deepEqual(await toolbar.evaluate('[...document.querySelectorAll("button[data-id]")].map(b => b.dataset.id)'), ['copy','search','keep']);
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
  await settings.evaluate(`window.__TAURI__.core.invoke('get_config').then(c => {c.aiProviders[0].name='Edited';return window.__TAURI__.core.invoke('save_config',{config:c})})`);
  const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  for (const key of ['promptProfiles', 'actionItems', 'future', 'obsidian']) assert.deepEqual(saved[key], config[key]);
  // Edit through the actual form, save, and verify toolbar hot reload and disk preservation.
  await settings.evaluate('load()');
  await settings.evaluate(`addAction();
    const cards = [...document.querySelectorAll('#actions .prov')], card = cards.at(-1);
    card.querySelector('input').value = '新译法 <safe>'; card.querySelector('input').dispatchEvent(new Event('input'));
    card.querySelector('textarea').value = '请改写 {{text}}'; card.querySelector('textarea').dispatchEvent(new Event('input'));
    document.querySelector('#actions [data-id="keep"] input[type=checkbox]').click();
    card.querySelector('button.ghost').click(); document.querySelector('#actions-heading').scrollIntoView(); save();`);
  await until(() => settings.evaluate('document.querySelector("#msg").textContent === "已保存"'), 'actions saved');
  await until(() => toolbar.evaluate('!document.querySelector("button[data-id=keep]") && document.querySelectorAll("button[data-id]").length === 3'), 'toolbar hot reload');
  const actionConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const added = actionConfig.actionItems.find(a => a.name === '新译法 <safe>');
  assert.ok(added); assert.equal(added.prompt, '请改写 {{text}}');
  assert.equal(actionConfig.actionItems.find(a => a.id === 'keep').enabled, false);
  assert.deepEqual(actionConfig.actionItems.find(a => a.id === 'keep').future, {keep:11});
  assert.deepEqual(actionConfig.actionItems.map(a => a.id), ['copy','search','keep',added.id,'disabled']);
  assert.equal(await settings.evaluate('document.querySelectorAll("#actions safe").length'), 0, 'action names are inert text');
  await settings.screenshot('parity-settings-actions');
  await settings.evaluate(`document.querySelector('#actions [data-id="${added.id}"]').scrollIntoView({block:'start'})`);
  await settings.screenshot('parity-settings-action-custom');
  await toolbar.evaluate('window.__TAURI__.core.invoke("show_toolbar", {x:100,y:100})');
  await toolbar.screenshot('parity-toolbar-actions-edited');
  await toolbar.evaluate('hide()');
  await action.evaluate(`window.__TAURI__.core.invoke('run_action', {actionId:${JSON.stringify(added.id)},selectedText:'新选区'})`);
  await until(() => action.evaluate('!document.querySelector("#regen").disabled && document.querySelector("#aid").textContent === "新译法 <safe>"'), 'new custom action executes');
  assert.deepEqual(requests.at(-1).messages, [{role:'user',content:'> 新选区\n\n请改写 新选区'}]);
  await action.evaluate('document.querySelector("#out").scrollTop = 0');
  await action.call('Emulation.setDeviceMetricsOverride', {width:360,height:500,deviceScaleFactor:1,mobile:false});
  assert.equal(await action.evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
  await action.screenshot('parity-action-narrow');
  await action.call('Emulation.clearDeviceMetricsOverride');
  await settings.evaluate(`document.querySelector('#actions [data-id="${added.id}"] .del').click(); save()`);
  await until(() => toolbar.evaluate('document.querySelectorAll("button[data-id]").length === 2'), 'deleted action removed');
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).actionItems.some(a => a.id === added.id), false);
  assert.equal(await settings.evaluate('document.querySelector("#actions [data-id=copy] .del").disabled'), true);
  fs.writeFileSync(configPath, '{broken');
  assert.equal(await settings.evaluate(`window.__TAURI__.core.invoke('get_config').then(async c => {c.aiProviders[0].name='Must not publish';try {await window.__TAURI__.core.invoke('save_config',{config:c});return false}catch{return true}})`), true);
  assert.equal(await settings.evaluate(`window.__TAURI__.core.invoke('get_config').then(c => c.aiProviders[0].name)`), 'Edited');
  assert.equal(fs.readFileSync(configPath, 'utf8'), '{broken');
  console.log('PASS: WebView2 chat/action streaming, multiline follow-up, action persistence, regeneration into new session with old history retained, configured actions add/edit/disable/reorder/delete/hot reload, request isolation, history reload/deletion, error recovery, Markdown/Mermaid, inert HTML, configuration IPC success/failure.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  for (const c of clients) c.close();
  if (child) { child.kill(); await sleep(3000); }
  server.closeAllConnections(); server.close();
  await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
});
