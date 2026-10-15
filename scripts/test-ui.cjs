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
const clients = [];
const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  requestCount++;
  if (JSON.parse(body).messages.at(-1).content === 'fixture-fail') {
    res.writeHead(503); res.end('fixture unavailable'); return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (let i = 0; i < answer.length; i += 17) {
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: answer.slice(i, i + 17) } }] }) + '\n\n');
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
    actionItems: [{ id: 'keep', prompt: '{{text}}' }],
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
  await chat.evaluate(`window.__TAURI__.event.emit('action-init', {actionId:'explain', selectedText:'原文选区',requestId:'action-test'})`);
  for (let i = 0; i < answer.length; i += 17) await chat.evaluate(`window.__TAURI__.event.emit('ai-event', {requestId:'action-test',event:{type:'text',text:${JSON.stringify(answer.slice(i, i + 17))}}})`);
  await chat.evaluate(`window.__TAURI__.event.emit('ai-event', {requestId:'action-test',event:{type:'done'}})`);
  await until(() => action.evaluate('!!document.querySelector("#out .diagram svg")'), 'action diagram');
  await action.evaluate('document.querySelector("#out").scrollTop = 0');
  assert.equal(await action.evaluate('getComputedStyle(document.body).backgroundColor'), 'rgb(255, 255, 255)');
  await action.screenshot('parity-action');
  assert.equal(await action.evaluate('document.querySelector("#out").scrollTop = document.querySelector("#out").scrollHeight; document.querySelector("#out").scrollTop > 0'), true, 'action answer scrolls');
  await action.screenshot('parity-action-scrolled');
  const hostile = '<img src=x onerror="window.__markdownAttackExecuted=true">\n\n[jump](javascript:alert(1))';
  await action.evaluate(`MarkdownView.render(document.querySelector('#out'), ${JSON.stringify(hostile)}, true)`);
  assert.deepEqual(await action.evaluate('({active: !!document.querySelector("#out img, #out a"), executed: !!window.__markdownAttackExecuted, text: document.querySelector("#out").textContent})'),
    { active: false, executed: false, text: hostile.replace('\n\n', '\n') });
  const invalid = '```mermaid\ninvalid diagram!!!\n```';
  await action.evaluate(`MarkdownView.render(document.querySelector('#out'), ${JSON.stringify(invalid)}, true)`);
  assert.ok(await action.evaluate('document.querySelector("#out pre").textContent.includes("invalid diagram")'));
  const settings = await page('settings');
  await chat.evaluate('window.__TAURI__.core.invoke("show_settings")');
  await until(() => settings.evaluate('!!document.querySelector("#provs input")'), 'settings form loaded');
  assert.equal(await settings.evaluate('getComputedStyle(document.body).backgroundColor'), 'rgb(255, 255, 255)');
  await settings.screenshot('parity-settings');
  await settings.evaluate('addMcp(); document.querySelector("#mcps").scrollIntoView()');
  await settings.screenshot('parity-settings-mcp');
  const toolbar = await page('toolbar');
  assert.equal(await toolbar.evaluate('getComputedStyle(document.body).backgroundColor'), 'rgba(28, 28, 32, 0.9)', 'toolbar stays dark');
  // Current-session deletion uses the actual sidebar button and clears the view.
  await chat.evaluate('document.querySelector(".sitem.on .delete").click()');
  await until(() => chat.evaluate('document.querySelectorAll(".sitem").length === 0 && document.querySelectorAll(".m").length === 0'), 'history deletion');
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
  fs.writeFileSync(configPath, '{broken');
  assert.equal(await settings.evaluate(`window.__TAURI__.core.invoke('get_config').then(async c => {c.aiProviders[0].name='Must not publish';try {await window.__TAURI__.core.invoke('save_config',{config:c});return false}catch{return true}})`), true);
  assert.equal(await settings.evaluate(`window.__TAURI__.core.invoke('get_config').then(c => c.aiProviders[0].name)`), 'Edited');
  assert.equal(fs.readFileSync(configPath, 'utf8'), '{broken');
  console.log('PASS: WebView2 streaming, multiline input, duplicate-send guard, request isolation, sidebar toggle, history reload/deletion, HTTP error recovery, Markdown/Mermaid, raw persistence, inert HTML, configuration IPC success/failure.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  for (const c of clients) c.close();
  if (child) { child.kill(); await sleep(3000); }
  server.closeAllConnections(); server.close();
  await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
});
