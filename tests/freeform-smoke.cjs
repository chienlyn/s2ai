// Focused smoke for the freeform action path: run_action with a freeform item
// must open the action window awaiting typed input; first Enter sends
// "> selection\n\ninstruction" into a new session and follow-ups reuse it.
// Usage: node tests/freeform-smoke.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 's2a-freeform-'));
const appDir = path.join(profile, 'Select2AI');
fs.mkdirSync(appDir, { recursive: true });
const scratch = path.join(root, '.amp', 'in', 'artifacts');
fs.mkdirSync(scratch, { recursive: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, description, timeoutMs = 15000) {
  const limit = Math.ceil(timeoutMs / 100);
  for (let i = 0; i < limit; i++) { const r = await fn(); if (r) return r; await sleep(100); }
  throw new Error('Timed out: ' + description);
}
async function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const waiting = new Map();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (!waiting.has(m.id)) return;
    const { resolve, reject, timer } = waiting.get(m.id);
    waiting.delete(m.id); clearTimeout(timer);
    if (m.error) reject(new Error(JSON.stringify(m.error))); else resolve(m.result);
  };
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const k = ++id; const timer = setTimeout(() => { waiting.delete(k); reject(new Error(method + ' timeout')); }, 20000);
    waiting.set(k, { resolve, reject, timer }); ws.send(JSON.stringify({ id: k, method, params }));
  });
  return { call, close: () => ws.close(),
    async evaluate(expression) {
      const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result.value;
    } };
}

const requests = [];
const server = http.createServer(async (req, res) => {
  if (req.method === 'POST') {
    let body = ''; req.on('data', c => body += c); await new Promise(r => req.on('end', r));
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'fixture reply' } }] }) + '\n\ndata: [DONE]\n\n');
    return;
  }
  res.writeHead(404); res.end();
});

let child;
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  fs.writeFileSync(path.join(appDir, 'config.json'), JSON.stringify({
    aiProviders: [{ id: 'fixture', name: 'F', baseUrl: `http://127.0.0.1:${port}`, model: 'fixture', apiKey: '' }],
    defaultProviderId: 'fixture', mcpServers: [],
    promptProfiles: [{ id: 'keep', name: '普通聊天', systemPrompt: '', actionIds: [] }],
    actionItems: [
      { id: 'freeform', name: '自由指令', enabled: true, isBuiltIn: false, freeform: true },
      { id: 'keep', name: '研报解释', enabled: true, isBuiltIn: false, prompt: '请解释 {{text}}' }
    ]
  }));
  const exe = path.join(profile, 'parity.exe');
  fs.copyFileSync(process.env.TAURI_TEST_EXE || path.join(root, 'src-tauri/target/release/select2ai-tauri.exe'), exe);
  const reservation = http.createServer();
  await new Promise(r => reservation.listen(0, '127.0.0.1', r));
  const debugPort = reservation.address().port;
  await new Promise(r => reservation.close(r));
  child = spawn(exe, [], { env: { ...process.env, APPDATA: profile,
    SELECT2AI_CONTEXT_PORT: '0', TAURI_TEST_HOTKEY:'Control+Shift+F11',
    WEBVIEW2_USER_DATA_FOLDER: path.join(profile, 'webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort}` }, stdio: 'ignore' });
  child.on('error', e => console.error(e));
  await until(async () => {
    try { const rows = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json(); return rows.filter(r => r.type === 'page').length >= 4 && rows; }
    catch { return false; }
  }, 'four WebView2 windows');
  const page = async name => {
    const t = await until(async () => {
      const rows = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      return rows.find(t => t.url.includes(name + '.html'));
    }, name);
    return connect(t);
  };
  const action = await page('action');
  await until(() => action.evaluate('!!window.__TAURI__'), 'action bridge ready');
  // The first emit can race the page's action-init listener registration; a
  // real selection always arrives after window load, so wait for the listener.
  await until(() => action.evaluate('typeof activateAction === "function"').catch(() => false), 'action-init listener ready');
  await sleep(300);

  // Replicate suite order: a templated action runs first and leaves a live sid.
  await action.evaluate(`window.__TAURI__.core.invoke('run_action', {actionId:'keep', selectedText:'prior selection'})`);
  await until(() => action.evaluate('!!document.querySelector(".assistant") && !busy'), 'prior action completes');
  const before = requests.length;
  await action.evaluate(`window.__TAURI__.core.invoke('run_action', {actionId:'freeform', selectedText:'freeform target'})`);
  await until(() => action.evaluate('typeof item !== "undefined" && !!item && item.awaitingInput === true').catch(() => false), 'freeform init defers to input');
  assert.equal(requests.length, before, 'init must not send an AI request');
  assert.equal(await action.evaluate('document.activeElement.id'), 'inp', 'focus lands on instruction input');
  assert.equal(await action.evaluate('document.querySelector("#send").disabled'), true, 'empty input keeps send off');
  assert.equal(await action.evaluate('document.querySelector("#regen").disabled'), true, 'regen off before first send');
  assert.equal(await action.evaluate('!!document.querySelector(".m.user")'), true, 'selection rendered as quoted context');

  await action.evaluate(`document.querySelector('#inp').value='总结这段文字'; updateControls(); send()`);
  await until(() => action.evaluate('!!document.querySelector(".assistant") && !busy'), 'first turn completes');
  const first = await action.evaluate('window.__TAURI__.core.invoke("get_session",{id:sid}).then(s=>s.messages[0].content)');
  assert.equal(first, '> freeform target\n\n总结这段文字', 'quoted selection plus instruction');
  assert.ok(requests.at(-1).messages.at(-1).content.includes('freeform target'), 'provider saw the quoted message');

  const sid1 = await action.evaluate('sid');
  await action.evaluate(`document.querySelector('#inp').value='再短一点'; updateControls(); send()`);
  await until(() => action.evaluate('document.querySelectorAll(".assistant").length === 2 && !busy'), 'follow-up completes');
  assert.equal(await action.evaluate('sid'), sid1, 'follow-up reuses the same session');

  // Regenerate replays the composed first message, not an empty template.
  const n = requests.length;
  await action.evaluate('regenerate()');
  await until(() => action.evaluate(`sid && sid !== ${JSON.stringify(sid1)} && !busy`), 'regen creates new session');
  assert.equal(requests.at(-1).messages.at(-1).content.includes('总结这段文字'), true, 'regen replays composed message');
  assert.ok(requests.length > n);

  // Non-freeform action still auto-sends.
  await action.evaluate(`window.__TAURI__.core.invoke('run_action', {actionId:'keep', selectedText:'normal selection'})`);
  await until(() => action.evaluate('!!document.querySelector(".assistant") && !busy'), 'normal action auto-sends');
  assert.ok(requests.at(-1).messages.at(-1).content.includes('请解释'), 'templated path unchanged');

  console.log('PASS: freeform defers first send, quotes selection + instruction, reuses session, regen replays message, templated actions unaffected.');
})().catch(e => { console.error(e); process.exitCode = 1; })
  .finally(async () => {
    if (child) { child.kill(); await sleep(2000); }
    server.closeAllConnections(); server.close();
    await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  });
