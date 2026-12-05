// Mock IPC/DOM regression: builds real Pro assets, but starts no Tauri process and accesses no real selection/vault/network.
// node tests/obsidian-toolbar-smoke.cjs (TAURI_TEST_SCRATCH_ROOT / ARTIFACT_DIR are honored)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {build, defaultOverlay} = require('../scripts/build.cjs');
let html, toolbarScripts, messageScript, modulesScript, registryScript, proModulesScript, buildMetadata, outputDirectory, reportPath;
function prepareBuild() {
  const scratchRoot = path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT || path.join(__dirname, '../.amp/in'));
  fs.mkdirSync(scratchRoot, {recursive:true});
  const scratch = fs.mkdtempSync(path.join(scratchRoot, 'obsidian-toolbar-smoke-'));
  outputDirectory = path.join(scratch, 'pro');
  const artifactDirectory = path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR || process.env.ARTIFACT_DIR || path.join(scratch, 'artifacts'));
  fs.mkdirSync(artifactDirectory, {recursive:true});
  reportPath = path.join(artifactDirectory, 'obsidian-toolbar-smoke.json');
  fs.rmSync(reportPath, {force:true});
  buildMetadata = build({edition:'pro',output:outputDirectory,overlayPath:process.env.CORE_PRO_FRONTEND_OVERLAY || defaultOverlay,quiet:true});
  assert.equal(buildMetadata.edition, 'pro');
  html = fs.readFileSync(path.join(outputDirectory, 'toolbar.html'), 'utf8');
  toolbarScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].map(match => {
    const src = match[1].match(/\bsrc=["']([^"']+)["']/i)?.[1];
    if (!src) return {name:'toolbar.html:inline',source:match[2]};
    assert.match(src, /^[\w.-]+\.js$/, 'Only local built toolbar scripts may execute');
    return {name:src,source:fs.readFileSync(path.join(outputDirectory, src), 'utf8')};
  });
  for (const required of ['modules.js','extension-registry.js','toolbar-controller.js','pro-modules.js','pro-toolbar.js']) {
    assert.ok(toolbarScripts.some(script => script.name === required), 'Actual built toolbar loads '+required);
  }
  messageScript = fs.readFileSync(path.join(outputDirectory, 'message-actions.js'), 'utf8');
  modulesScript = fs.readFileSync(path.join(outputDirectory, 'modules.js'), 'utf8');
  registryScript = fs.readFileSync(path.join(outputDirectory, 'extension-registry.js'), 'utf8');
  proModulesScript = fs.readFileSync(path.join(outputDirectory, 'pro-modules.js'), 'utf8');
}
// This is an IPC response fixture, not a substitute Modules authority or production backend evidence.
const moduleSnapshot = active => ({revision:active ? 1 : 2,edition:'pro',development:false,license:{state:'valid'},
  modules:['mcp','local-agents','hermes','obsidian','ocr'].map(id => ({id,available:true,entitled:true,enabled:id==='mcp'||active,active:id==='mcp'||active}))});
function browserContext(window, document, extras = {}) {
  Object.assign(window, {window,parent:window,document,screen:{availWidth:280},console,Element,setTimeout,clearTimeout,...extras});
  return vm.createContext(window);
}
function loadModuleAuthority(context) {
  vm.runInContext(modulesScript, context, {filename:'modules.js',timeout:1000});
  vm.runInContext(registryScript, context, {filename:'extension-registry.js',timeout:1000});
  vm.runInContext(proModulesScript, context, {filename:'pro-modules.js',timeout:1000});
}
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise, resolve}; };
class Element {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.attributes = {};
    this.listeners = {}; this.textContent = ''; this.hidden = false; this.disabled = false; this.scrollHeight = 160;
    this.style = {}; this.isConnected = true;
  }
  set innerHTML(_) { throw Error('Original text must never be inserted as HTML'); }
  append(...children) { this.children.push(...children); for (const c of children) if (c instanceof Element) c.parentElement = this; }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  setAttribute(k,v) { this.attributes[k] = String(v); }
  addEventListener(k,fn) { this.listeners[k] = fn; }
  getBoundingClientRect() { return {width:100,height:40}; }
  get firstElementChild() { return this.children[0]; }
  focus() { this.focused = true; }
  remove() { this.parentElement.children = this.parentElement.children.filter(c => c !== this); }
  contains(node) { return node === this || this.children.some(c => c instanceof Element && c.contains(node)); }
  closest(selector) { return ['.content','.m'].includes(selector) && this.isContent ? this : null; }
}
const local = {id:'obsidian', name:'摘录到 Obsidian', enabled:true, obsidianCapture:{}};
const ai = {id:'ai', name:'AI', enabled:true, prompt:'Analyze {{text}}'};
const search = {id:'search', name:'Search', enabled:true, searchEngine:'Search|https://example.test/?q={{queryString}}'};
const receipt = (requestId, status = 'written') => ({requestId, relativePath:'长路径/中文摘录.md', absolutePath:'C:\\Vault\\长路径\\中文摘录.md', operation:'append', bytesWritten:42, status});
async function harness(useCrypto = true) {
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(m => [m[1], new Element()]));
  const document = {getElementById:id => { assert.ok(elements.has(id), id); return elements.get(id); }, createElement:tag => new Element(tag)};
  const events = {}, calls = [], alerts = [], confirmations = [];
  let selection = {text:' <script>原文 & 中文</script> ', x:12, y:34, context:{title:'来源'}};
  let config = {actionItems:[local, ai, search]};
  let uuid = 0;
  const handlers = {
    get_ui_locale:() => ({requested:'zh-CN',effective:'zh-CN',systemLocale:'zh-CN'}),
    get_modules:() => moduleSnapshot(true),
    get_config:() => clone(config), get_selection:() => clone(selection), resize_toolbar:() => null,
    run_action:args => args.requestId ? receipt(args.requestId) : null,
    hide_toolbar:() => null, open_search:() => null, open_obsidian_capture:() => null
  };
  const window = {
    crypto:useCrypto ? {randomUUID:() => 'fixture-uuid-'+(++uuid)} : {},
    confirm:text => { confirmations.push(text); return false; },
    __TAURI__:{core:{invoke:async (command,args) => {
      calls.push({command,args:clone(args)}); assert.ok(handlers[command], 'Unexpected IPC '+command); return handlers[command](args);
    }}, event:{listen:(name,fn) => {
      const previous=events[name];events[name]=async event=>{await previous?.(event);return fn(event);};
      return Promise.resolve(() => {});
    }}}
  };
  const context = browserContext(window, document, {alert:text => alerts.push(text)});
  const run = code => vm.runInContext(code, context, {timeout:1000});
  for (const script of toolbarScripts) vm.runInContext(script.source, context, {filename:script.name,timeout:1000});
  await window.Modules.ready(); await tick();
  assert.equal(window.Modules.active('obsidian'), true, 'Real Modules accepts the active Pro IPC fixture');
  return {
    elements, events, calls, alerts, confirmations, window, handlers, run,
    get:id => elements.get(id), count:command => calls.filter(c => c.command === command).length,
    action:action => run('toolbar.doAction('+JSON.stringify(action)+')'),
    click:id => { const button = elements.get(id); assert.equal(button.hidden, false, id+' must be visible'); if (!button.disabled) return button.onclick(); },
    setSelection:text => { selection = {...selection, text}; }, setConfig:value => { config = value; },
    compact:() => elements.get('bar').children.find(button => button.className === 'capture-status'),
    close:() => { const button = elements.get('bar').children.at(-1); assert.equal(button.className, 'close'); assert.equal(button.disabled, false, 'Close must remain enabled'); return button.onclick(); },
    size:() => calls.filter(call => call.command === 'resize_toolbar').at(-1).args,
    task:() => clone(run('toolbar.adapterState("obsidian-capture").task')), status:() => elements.get('status').textContent,
    busy:() => run('toolbar.state().busy'), completedCount:() => run('toolbar.adapterState("obsidian-capture").completedCount'),
    frozenAiTarget:() => run('Object.isFrozen(toolbar.adapterState("obsidian-capture").task.aiTarget)')
  };
}
async function messageActionsChecks() {
  // Exercise actual menus and stale menu handlers in both dispatch branches.
  for (const windowKind of ['chat', 'action']) {
    const root = new Element(), content = new Element(); content.isContent = true; content.textContent = '消息原文'; root.append(content);
    const body = new Element(), events = {}, calls = [], errors = [];
    const profile = {actionIds:['obsidian','ai']};
    let config = {actionItems:[clone(local),clone(ai)]};
    const document = {body, activeElement:null, createElement:tag => new Element(tag), addEventListener:(name,fn) => { events[name] = fn; }};
    const window = {getSelection:() => null, addEventListener:() => {}, __TAURI__:{
      core:{invoke:async (command,...args) => { if(command==='get_ui_locale')return {requested:'zh-CN',effective:'zh-CN',systemLocale:'zh-CN'};if (command === 'get_modules') return moduleSnapshot(true); calls.push([command,...args]); throw Error('No local message dispatch allowed'); }},
      event:{listen:(name,fn) => { events[name] = fn; return Promise.resolve(() => {}); }}
    }};
    const context = browserContext(window, document, {innerWidth:800,innerHeight:600});
    for(const file of ['i18n.js','i18n-messages.js'])vm.runInContext(fs.readFileSync(path.join(outputDirectory,file),'utf8'),context,{filename:file});
    await window.I18n.ready();
    loadModuleAuthority(context); await window.Modules.ready();
    vm.runInContext(messageScript, context, {filename:'message-actions.js',timeout:1000});
    window.MessageActions.mount({root, contentSelector:'.content', windowKind, getConfig:() => config, getProfile:() => profile, canRun:() => true, onError:error => errors.push(error)});
    const show = () => root.listeners.contextmenu({target:content,preventDefault(){},stopPropagation(){},clientX:2,clientY:2});
    show();
    const menu = body.children.at(-1);
    assert.deepEqual(menu.children.map(c => c.textContent), ['AI'], 'Runtime menu filters local actions even in legacy profiles');
    config = {actionItems:[clone(local),{...ai,obsidianCapture:{}}]};
    menu.children[0].listeners.click(); await tick();
    assert.equal(calls.length, 0, 'run() must reject stale menu changed into local action: '+windowKind);
    assert.match(errors[0], /不支持消息动作/);
    const before = body.children.length; show();
    assert.equal(body.children.length, before, 'Local-only menu must not appear');
    // A retained handler must also recheck the real module authority, not just menu filtering.
    config = {actionItems:[clone(local),{...ai,pi:{}}]};
    show(); const gatedMenu = body.children.at(-1);
    assert.deepEqual(gatedMenu.children.map(c => c.textContent), ['AI']);
    events['modules-changed']({payload:moduleSnapshot(false)});
    assert.equal(window.Modules.active('local-agents'), false);
    gatedMenu.children[0].listeners.click(); await tick();
    assert.equal(calls.length, 0, 'Stale message handler cannot bypass disabled modules: '+windowKind);
    assert.match(String(errors.at(-1)), /所需能力不可用：local-agents。历史仍可阅读。/);
    const afterDisable = body.children.length; show();
    assert.equal(body.children.length, afterDisable, 'Unavailable action is not offered: '+windowKind);
  }
}
(async () => {
  prepareBuild();
  for (const tag of ['html','head','body','style','script','section','div','p','details','summary','pre','button']) {
    assert.equal((html.match(new RegExp('<'+tag+'(?:\\s[^>]*)?>', 'g')) || []).length, (html.match(new RegExp('</'+tag+'>', 'g')) || []).length, 'Balanced '+tag+' tags');
  }
  assert.match(html, /id="status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.ok(html.indexOf('id="dismiss"') < html.indexOf('id="records"'), 'Dismiss button precedes scrollable details');
  assert.match(html, /overflow-wrap:anywhere/); assert.match(html, /flex-wrap:wrap/);
  assert.match(html, /button:focus-visible/); assert.match(html, /position:sticky/);
  assert.match(html, /prefers-color-scheme: light/);
  assert.match(html, /button\.capture-status/);
  assert.doesNotMatch(html, /\.bar \{[^}]*overflow-x:auto/);
  assert.doesNotMatch(html, /button\.action::before|button\[data-kind=[^\]]+\]::before/);
  const h = await harness();
  const selecting = deferred(), writing = deferred();
  h.handlers.get_selection = () => selecting.promise;
  h.handlers.run_action = async args => { await writing.promise; return receipt(args.requestId); };
  const first = h.action(local);
  await h.action(local);
  await tick(); // Real Modules.ready() crosses VM Promise queues before selection IPC.
  assert.equal(h.count('get_selection'), 1, 'Busy is set before awaiting get_selection');
  selecting.resolve({text:'<img src=x onerror=evil()>中文原文', x:1, y:2, context:{title:'Source'}}); await tick();
  assert.equal(h.count('run_action'), 1);
  const frozen = h.task();
  assert.equal(h.get('original').textContent, frozen.selectedText);
  assert.equal(h.get('feedback').hidden, true, 'Normal pending capture stays compact');
  assert.equal(h.size().height, 48);
  assert.equal(h.compact().hidden, false, 'Pending progress can be explicitly opened');
  assert.equal(h.compact().attributes['aria-controls'], 'feedback');
  assert.equal(h.compact().attributes['aria-expanded'], 'false');
  assert.equal(h.compact().disabled, false);
  assert.ok(h.get('bar').children.filter(button => button.className === 'action').every(button => button.disabled));
  await h.compact().onclick();
  assert.equal(h.get('feedback').hidden, false);
  assert.equal(h.compact().attributes['aria-expanded'], 'true');
  assert.ok(h.size().height > 48 && h.size().height <= 260);
  await h.click('dismiss');
  assert.equal(h.get('feedback').hidden, true);
  assert.equal(h.task().requestId, frozen.requestId, 'Dismiss preserves pending task');
  assert.deepEqual(h.calls.find(c => c.command === 'run_action').args, {actionId:local.id,selectedText:frozen.selectedText,requestId:frozen.requestId});
  h.setSelection('新选区');
  await h.events['toolbar-refresh'](); await h.events['config-changed']();
  await h.action(local);
  assert.equal(h.count('run_action'), 1, 'Refresh cannot unlock pending task');
  assert.equal(h.task().requestId, frozen.requestId);
  writing.resolve(); await first;
  assert.equal(h.task(), null, 'Success clears the display task after refresh');
  assert.equal(h.status(), '');
  assert.equal(h.get('feedback').hidden, true);
  assert.equal(h.get('bar').children[0].dataset.kind, 'capture');
  assert.equal(h.get('bar').children[0].className, 'action');
  assert.equal(h.get('bar').children.at(-1).className, 'close');
  assert.equal(h.get('original').textContent, '');
  assert.equal(h.compact().hidden, true);
  assert.equal(h.count('hide_toolbar'), 0, 'Old completion must not hide a newly shown toolbar');
  assert.equal(h.completedCount(), 1, 'Successful dedup survives display cleanup');
  assert.equal(h.size().height, 48);
  assert.ok(h.calls.filter(c => c.command === 'resize_toolbar').every(c => c.args.width <= 280 && c.args.height <= 260));

  for (const outcome of ['written','alreadyWritten']) {
    const silent = await harness();
    silent.handlers.run_action = args => receipt(args.requestId, outcome);
    await silent.action(local);
    assert.equal(silent.task(), null);
    assert.equal(silent.get('feedback').hidden, true, 'Successful capture has no persistent feedback: '+outcome);
    assert.equal(silent.compact().hidden, true);
    assert.equal(silent.count('hide_toolbar'), 1, 'Same-generation success hides toolbar: '+outcome);
    assert.ok(silent.calls.filter(c => c.command === 'resize_toolbar').every(c => c.args.height === 48), 'Normal save never expands');
    assert.equal(silent.calls.at(-2).command, 'resize_toolbar', 'Bar height is restored before hide');
    assert.equal(silent.calls.at(-1).command, 'hide_toolbar');
    assert.equal(silent.confirmations.length, 0);
  }

  const dedup = await harness(false);
  await dedup.action(local); const originalId = dedup.calls.find(c => c.command === 'run_action').args.requestId;
  assert.ok(originalId.startsWith('capture-'), 'UUID fallback available');
  await dedup.action(local); await dedup.events['config-changed'](); await dedup.action(local);
  assert.equal(dedup.count('run_action'), 1, 'Same capture/selection reuses successful receipt');
  assert.equal(dedup.task(), null, 'Completed duplicate never restores cached task');
  assert.equal(dedup.get('feedback').hidden, true);
  assert.equal(dedup.status(), '');
  assert.equal(dedup.size().height, 48);
  await dedup.events['toolbar-refresh'](); await dedup.action(local);
  assert.equal(dedup.count('run_action'), 2, 'New capture refresh permits a new ID even for equal text');
  assert.notEqual(dedup.calls.filter(c => c.command === 'run_action')[1].args.requestId, originalId);

  const lookupClose = await harness(), lookup = deferred();
  lookupClose.handlers.get_selection = () => lookup.promise;
  const selectingWhileClosed = lookupClose.action(local); await tick();
  await lookupClose.close();
  assert.equal(lookupClose.busy(), true, 'Closing during selection lookup keeps the submission lock');
  lookup.resolve({text:'Frozen lookup selection'}); await selectingWhileClosed;
  assert.equal(lookupClose.count('run_action'), 1);
  assert.equal(lookupClose.count('hide_toolbar'), 1, 'Completion of a closed selection lookup does not hide again');
  assert.equal(lookupClose.task(), null);
  assert.equal(lookupClose.get('feedback').hidden, true);

  for (const outcome of ['failure','uncertain','invalid','mismatch','null']) {
    const r = await harness();
    r.handlers.run_action = args => {
      if (outcome === 'failure') throw Error('write fixture');
      if (outcome === 'null') return null;
      const value = receipt(outcome === 'mismatch' ? 'wrong-id' : args.requestId, outcome === 'uncertain' ? 'uncertain' : 'written');
      if (outcome === 'invalid') value.absolutePath = 'relative.md';
      return value;
    };
    await r.action(local);
    const original = r.task();
    assert.doesNotMatch(r.status(), /已追加到/);
    assert.match(r.status(), /不确定/);
    assert.equal(r.get('feedback').dataset.state, outcome === 'uncertain' ? 'uncertain' : 'failed');
    assert.equal(r.get('state-chip').textContent, outcome === 'uncertain' ? '需核对' : '失败');
    assert.equal(r.get('feedback').hidden, false, 'Current failure/uncertain result is shown');
    assert.equal(r.get('retry').hidden, false);
    await r.click('dismiss');
    assert.equal(r.get('feedback').hidden, true);
    assert.equal(r.size().height, 48);
    assert.equal(r.task().requestId, original.requestId, 'Dismiss keeps the unresolved request');
    assert.equal(r.compact().hidden, false, 'Collapsed result has a discoverable reopen control');
    assert.match(r.compact().textContent, /摘录需核对|摘录失败/);
    await r.events['config-changed'](); await tick();
    assert.equal(r.get('feedback').hidden, true, 'Config refresh respects dismissal');
    await r.compact().onclick();
    assert.equal(r.get('feedback').hidden, false);
    assert.equal(r.get('retry').hidden, false);
    await r.close();
    assert.equal(r.task().requestId, original.requestId, 'Closing does not abandon the unresolved request');
    r.setSelection('新的系统选区');
    await r.events['toolbar-refresh'](); await r.events['config-changed']();
    assert.equal(r.task().selectedText, original.selectedText);
    assert.equal(r.get('feedback').hidden, true, 'Re-show starts compact without discarding unresolved state');
    assert.equal(r.compact().hidden, false);
    assert.equal(r.count('run_action'), 1, 'Reopening never auto-resends');
    await r.action(ai); await r.action(search); await r.action(local);
    assert.equal(r.count('get_selection'), 1, 'Unresolved previous result blocks all new actions');
    assert.equal(r.count('run_action'), 1, 'No automatic retry');
    assert.match(r.get('notice').textContent, /先处理上一次结果/);
    await r.click('abandon');
    assert.equal(r.task().requestId, original.requestId, 'Cancel confirmation retains unresolved task');
    assert.match(r.confirmations[0], /可能已写入.*不确定不能视作成功/);
    r.handlers.run_action = args => receipt(args.requestId, 'alreadyWritten');
    const retrySelectionCount = r.count('get_selection');
    await r.click('retry');
    const attempts = r.calls.filter(c => c.command === 'run_action');
    assert.deepEqual(attempts[0].args, attempts[1].args, 'Retry freezes text/action/id: '+outcome);
    assert.equal(r.count('get_selection'), retrySelectionCount, 'Retry must not reread selection');
    assert.equal(r.task(), null, 'Successful retry clears unresolved display');
    assert.equal(r.get('feedback').hidden, true);
    assert.equal(r.size().height, 48);
    assert.equal(r.count('hide_toolbar'), 2, 'Successful retry belongs to the reopened toolbar');
    assert.equal(r.completedCount(), 2, 'Retry success dedups both original and current generation');
    r.setSelection(original.selectedText); await r.action(local);
    assert.equal(r.count('run_action'), 2, 'Same-generation click after successful retry stays deduplicated');
    assert.equal(r.task(), null);
  }

  for (const outcome of ['written','alreadyWritten','uncertain','exception']) {
    const r = await harness(), pending = deferred();
    r.handlers.run_action = async args => { await pending.promise; if (outcome === 'exception') throw Error('closed failure'); return receipt(args.requestId, outcome); };
    const running = r.action(local); await tick(); const id = r.task().requestId;
    await r.close(); pending.resolve(); await running;
    assert.equal(r.count('hide_toolbar'), 1, 'Settling a closed capture never hides again');
    assert.equal(r.get('feedback').hidden, true, 'Settling a closed capture never expands its feedback');
    assert.equal(r.task()?.requestId ?? null, ['written','alreadyWritten'].includes(outcome) ? null : id);
    await r.events['toolbar-refresh']();
    assert.equal(r.get('feedback').hidden, true);
    assert.equal(r.compact().hidden, ['written','alreadyWritten'].includes(outcome));
    assert.equal(r.count('run_action'), 1, 'Reopening after completion never auto-resends');
  }

  for (const outcome of ['uncertain','exception']) {
    const r = await harness(), pending = deferred();
    r.handlers.run_action = async args => { await pending.promise; if (outcome === 'exception') throw Error('dismissed failure'); return receipt(args.requestId, outcome); };
    const running = r.action(local); await tick(); const id = r.task().requestId;
    await r.compact().onclick(); await r.click('dismiss');
    pending.resolve(); await running;
    assert.equal(r.task().requestId, id);
    assert.equal(r.get('feedback').hidden, true, 'Late failure respects pending-panel dismissal');
    assert.equal(r.compact().hidden, false);
    await r.compact().onclick();
    assert.equal(r.get('feedback').hidden, false);
    assert.equal(r.get('retry').hidden, false);
  }

  const resizeRace = await harness(), restoreHeight = deferred();
  let holdRestore = false;
  resizeRace.handlers.resize_toolbar = () => holdRestore ? restoreHeight.promise : null;
  resizeRace.handlers.run_action = args => { holdRestore = true; return receipt(args.requestId); };
  const restoring = resizeRace.action(local); await tick();
  assert.equal(resizeRace.task(), null);
  assert.equal(resizeRace.count('hide_toolbar'), 0, 'Success waits for bar height restoration');
  const reshown = resizeRace.events['toolbar-refresh']();
  restoreHeight.resolve(); await Promise.all([restoring, reshown]);
  assert.equal(resizeRace.count('hide_toolbar'), 0, 'Re-show during awaited resize invalidates success hide');

  const concurrent = await harness(), oldRestore = deferred(), nextWrite = deferred();
  let holdOldRestore = false, attempts = 0;
  concurrent.handlers.resize_toolbar = () => holdOldRestore ? oldRestore.promise : null;
  concurrent.handlers.run_action = args => {
    if (++attempts === 1) { holdOldRestore = true; return receipt(args.requestId); }
    return nextWrite.promise.then(() => receipt(args.requestId));
  };
  const oldAction = concurrent.action(local); await tick();
  holdOldRestore = false; concurrent.setSelection('second capture');
  const nextAction = concurrent.action(local); await tick(); const nextId = concurrent.task().requestId;
  oldRestore.resolve(); await oldAction;
  assert.equal(concurrent.busy(), true, 'Old action finally cannot release a newer submission');
  assert.equal(concurrent.task().requestId, nextId);
  assert.equal(concurrent.count('hide_toolbar'), 0, 'Old completion does not hide a newer pending capture');
  assert.ok(concurrent.get('bar').children.filter(button => button.className === 'action').every(button => button.disabled));
  await concurrent.action(local);
  assert.equal(concurrent.count('run_action'), 2);
  nextWrite.resolve(); await nextAction;
  assert.equal(concurrent.task(), null);
  assert.equal(concurrent.count('hide_toolbar'), 1);

  const refreshing = await harness(), staleConfig = deferred(), latestConfig = deferred();
  const refreshingWrite = deferred();
  refreshing.handlers.run_action = async args => { await refreshingWrite.promise; return receipt(args.requestId, 'uncertain'); };
  const refreshAction = refreshing.action(local); await tick(); const refreshingId = refreshing.task().requestId;
  let configReads = 0;
  refreshing.handlers.get_config = () => ++configReads === 1 ? staleConfig.promise : latestConfig.promise;
  const refreshOld = refreshing.events['toolbar-refresh']();
  const refreshLatest = refreshing.events['toolbar-refresh']();
  latestConfig.resolve({actionItems:[search]}); await refreshLatest;
  refreshingWrite.resolve(); await refreshAction;
  await refreshing.compact().onclick(); await refreshing.click('dismiss');
  staleConfig.resolve({actionItems:[local]}); await refreshOld;
  assert.equal(refreshing.get('bar').children[0].dataset.id, search.id, 'Stale config response cannot rebuild the newer toolbar');
  assert.equal(refreshing.task().requestId, refreshingId);
  assert.equal(refreshing.get('feedback').hidden, true, 'Stale refresh cannot undo result dismissal');
  assert.equal(refreshing.compact().hidden, false);
  assert.equal(refreshing.count('run_action'), 1);

  for (const outcome of ['written','alreadyWritten','uncertain','exception']) {
    const r = await harness(), pending = deferred();
    r.handlers.run_action = async args => { await pending.promise; if (outcome === 'exception') throw Error('late'); return receipt(args.requestId, outcome); };
    const running = r.action(local); await tick(); const id = r.task().requestId;
    await r.compact().onclick();
    await r.close();
    assert.equal(r.task().requestId, id, 'Pending close preserves the exact task');
    assert.equal(r.busy(), true);
    assert.equal(r.get('feedback').hidden, true);
    assert.equal(r.count('hide_toolbar'), 1, 'Pending close hides the UI immediately');
    r.setConfig({actionItems:[ai]}); r.setSelection('new');
    await r.events['toolbar-refresh'](); await r.events['config-changed']();
    pending.resolve(); await running;
    assert.equal(r.count('hide_toolbar'), 1, 'Late completion cannot hide reopened toolbar: '+outcome);
    assert.equal(r.get('feedback').hidden, true, 'Late completion leaves reopened UI compact');
    assert.equal(r.size().height, 48);
    if (['written','alreadyWritten'].includes(outcome)) {
      assert.equal(r.task(), null);
      assert.equal(r.compact().hidden, true);
      assert.equal(r.completedCount(), 1);
    } else {
      assert.equal(r.task().requestId, id);
      assert.equal(r.compact().hidden, false);
      assert.equal(r.get('original').textContent, r.task().selectedText);
      await r.compact().onclick();
      assert.equal(r.get('feedback').hidden, false);
      assert.equal(r.get('retry').hidden, false);
      await r.events['toolbar-refresh']();
      assert.equal(r.task().requestId, id, 'Settled unresolved result survives another refresh');
    }
  }
  const uncertainRetry = await harness();
  uncertainRetry.handlers.run_action = args => receipt(args.requestId, 'uncertain');
  await uncertainRetry.action(local);
  const uncertainId = uncertainRetry.task().requestId;
  await uncertainRetry.click('retry');
  assert.equal(uncertainRetry.task().requestId, uncertainId);
  assert.equal(uncertainRetry.task().receipt.status, 'uncertain');
  assert.doesNotMatch(uncertainRetry.status(), /已追加到/);
  assert.equal(uncertainRetry.get('feedback').hidden, false);
  assert.equal(uncertainRetry.get('retry').hidden, false);
  assert.equal(uncertainRetry.count('get_selection'), 1);

  const abandon = await harness();
  abandon.handlers.run_action = args => receipt(args.requestId, 'uncertain');
  await abandon.action(local); const oldId = abandon.task().requestId;
  abandon.window.confirm = () => true; await abandon.click('abandon');
  assert.equal(abandon.task(), null); assert.equal(abandon.count('run_action'), 1, 'Abandon does not auto-write');
  abandon.setSelection('new excerpt'); await abandon.action(local);
  assert.notEqual(abandon.task().requestId, oldId);

  const captureAi = {...local, obsidianCapture:{ai:{template:'{{中文摘要}}\n{{text}}'}}};
  const provider = {id:'provider-1',name:'模板提供商',baseUrl:'https://ai.example.test/v1',model:'fixture-model',apiKey:'DO-NOT-SHOW'};
  const aiConfig = {actionItems:[captureAi],aiProviders:[provider],defaultProviderId:provider.id};
  const accepted = await harness(), pendingAi = deferred();
  accepted.setConfig(aiConfig); await accepted.events['config-changed'](); await tick();
  accepted.handlers.run_action = async args => { await pendingAi.promise; return receipt(args.requestId, 'uncertain'); };
  const submitting = accepted.get('bar').children[0].onclick(); await tick();
  assert.equal(accepted.task().ai, true);
  assert.match(accepted.status(), /正在通过 AI 按模板整理并追加/);
  const aiJob = accepted.task();
  const confirmedTarget = {providerId:provider.id,baseUrl:provider.baseUrl,model:provider.model};
  assert.deepEqual(aiJob.aiTarget, confirmedTarget);
  assert.equal(accepted.frozenAiTarget(), true);
  assert.deepEqual(accepted.calls.find(c => c.command === 'run_action').args, {actionId:captureAi.id,selectedText:aiJob.selectedText,requestId:aiJob.requestId,allowAi:true,aiTarget:confirmedTarget});
  assert.doesNotMatch(JSON.stringify(aiJob.aiTarget), /DO-NOT-SHOW|apiKey/);
  assert.equal(accepted.confirmations.length, 0, 'AI capture executes without a confirmation dialog');
  accepted.setSelection('Do not resend this new selection');
  accepted.setConfig({...aiConfig,aiProviders:[{...provider,baseUrl:'https://changed.example.test/v1',model:'changed-model'}]});
  await accepted.events['toolbar-refresh'](); await accepted.events['config-changed'](); await tick();
  pendingAi.resolve(); await submitting;
  assert.match(accepted.status(), /不确定/);
  accepted.handlers.run_action = args => receipt(args.requestId, 'uncertain');
  await accepted.compact().onclick();
  await accepted.click('retry');
  assert.deepEqual(accepted.task().aiTarget, confirmedTarget, 'Endpoint/model changes cannot change the frozen target');
  accepted.setConfig({actionItems:[local],aiProviders:[],defaultProviderId:null});
  await accepted.events['config-changed'](); await tick();
  accepted.handlers.run_action = args => receipt(args.requestId, 'alreadyWritten');
  await accepted.click('retry');
  const aiAttempts = accepted.calls.filter(c => c.command === 'run_action');
  assert.equal(aiAttempts.length, 3);
  for (const attempt of aiAttempts.slice(1)) assert.deepEqual(attempt.args, aiAttempts[0].args, 'AI retry freezes allowAi/aiTarget/text/action/requestId across endpoint/model and mode changes');
  assert.equal(accepted.confirmations.length, 0, 'Retries never add a confirmation step');
  assert.equal(accepted.count('get_selection'), 1);
  assert.equal(accepted.task(), null);
  assert.equal(accepted.get('feedback').hidden, true);
  assert.equal(accepted.size().height, 48);

  const localFrozen = await harness();
  localFrozen.handlers.run_action = args => receipt(args.requestId, 'uncertain');
  await localFrozen.action(local);
  localFrozen.setConfig(aiConfig); await localFrozen.events['config-changed'](); await tick();
  await localFrozen.click('retry');
  assert.equal(localFrozen.task().ai, false);
  assert.equal(localFrozen.confirmations.length, 0);
  for (const attempt of localFrozen.calls.filter(c => c.command === 'run_action')) {
    assert.equal(Object.hasOwn(attempt.args, 'allowAi'), false, 'Local retry cannot gain AI opt-in after config changes');
    assert.equal(Object.hasOwn(attempt.args, 'aiTarget'), false, 'Local arguments remain unchanged');
  }

  const racing = await harness(), selectionPending = deferred();
  racing.setConfig(aiConfig); await racing.events['config-changed'](); await tick();
  racing.handlers.get_selection = () => selectionPending.promise;
  const racingSubmit = racing.get('bar').children[0].onclick(); await tick();
  racing.setConfig({...aiConfig,aiProviders:[{...provider,baseUrl:'https://raced.example.test/v1',model:'raced-model'}]});
  await racing.events['config-changed'](); await tick();
  selectionPending.resolve({text:'Frozen target first request'}); await racingSubmit;
  assert.equal(racing.confirmations.length, 0);
  assert.deepEqual(racing.calls.find(c => c.command === 'run_action').args, {
    actionId:captureAi.id,selectedText:'Frozen target first request',requestId:racing.calls.find(c => c.command === 'run_action').args.requestId,allowAi:true,aiTarget:confirmedTarget
  }, 'First request binds the target even if config changes during selection lookup');

  const explicit = await harness();
  const explicitAction = {...captureAi,obsidianCapture:{ai:{...captureAi.obsidianCapture.ai,providerId:'explicit'}}};
  explicit.setConfig({actionItems:[explicitAction],defaultProviderId:'missing',aiProviders:[{...provider,id:'explicit',baseUrl:'https://explicit.example.test',model:'explicit-model'}]});
  await explicit.events['config-changed'](); await tick();
  await explicit.get('bar').children[0].onclick(); await tick();
  assert.deepEqual(explicit.calls.find(c => c.command === 'run_action').args.aiTarget, {providerId:'explicit',baseUrl:'https://explicit.example.test',model:'explicit-model'});
  assert.equal(explicit.confirmations.length, 0);
  const latest = await harness();
  latest.setConfig(aiConfig); await latest.events['config-changed'](); await tick();
  const previousButton = latest.get('bar').children[0];
  latest.setConfig({...aiConfig,aiProviders:[{...provider,name:'最新提供商',baseUrl:'https://latest.example.test/v1',model:'latest-model'}]});
  await latest.events['config-changed'](); await tick();
  await previousButton.onclick(); await tick();
  assert.deepEqual(latest.calls.find(c => c.command === 'run_action').args.aiTarget, {providerId:provider.id,baseUrl:'https://latest.example.test/v1',model:'latest-model'}, 'Action uses the latest config snapshot');
  assert.equal(latest.confirmations.length, 0);
  const missing = await harness();
  for (const defaultProviderId of [undefined, null, 'missing']) {
    missing.setConfig({...aiConfig,defaultProviderId});
    await missing.events['config-changed'](); await tick();
    await missing.get('bar').children[0].onclick();
    assert.equal(missing.task(), null); assert.equal(missing.count('run_action'), 0); assert.equal(missing.count('get_selection'), 0);
    assert.match(missing.alerts.at(-1), /未找到 AI 提供商/);
  }
  assert.equal(missing.confirmations.length, 0, 'Never fall back to the first provider');

  const ordinary = await harness();
  await ordinary.action(ai);
  assert.deepEqual(ordinary.calls.find(c => c.command === 'run_action').args, {actionId:ai.id,selectedText:' <script>原文 & 中文</script> '});
  assert.equal(ordinary.count('hide_toolbar'), 1);
  await ordinary.action(search);
  assert.deepEqual(ordinary.calls.find(c => c.command === 'open_search').args, {url:'https://example.test/?q='+encodeURIComponent('<script>原文 & 中文</script>')});
  assert.equal(ordinary.count('run_action'), 1); assert.equal(ordinary.count('hide_toolbar'), 2);
  await messageActionsChecks();
  const gated = await harness();
  gated.events['modules-changed']({payload:moduleSnapshot(false)}); await tick();
  assert.equal(gated.window.Modules.active('obsidian'), false);
  assert.equal(gated.get('bar').children.some(button => button.dataset.id === local.id), false, 'Unavailable capture is hidden by the real module authority');
  await gated.action(local);
  assert.equal(gated.count('get_selection'), 0, 'Disabled capture is rejected before selection IPC');
  assert.equal(gated.count('run_action'), 0, 'Disabled capture never reaches dispatch');
  assert.equal(gated.task(), null);
  assert.match(gated.alerts.at(-1), /所需能力不可用：obsidian。历史仍可阅读。/);
  await gated.action(ai);
  assert.equal(gated.count('run_action'), 1, 'Ordinary AI remains usable when optional modules are disabled');
  console.log('PASS: silent capture success and display cleanup, completed dedup, toolbar generation/resize races, pending close, dismissible unresolved feedback and compact reopen, frozen text/action/requestId/AI target retries, uncertain/invalid receipts, explicit abandonment, UUID fallback, no AI confirmation, unchanged AI/search and message local-action rejection. Mock IPC only.');
  const report = {schemaVersion:1,test:'obsidian-toolbar-smoke',ok:true,passed:true,mocked:true,
    scope:'Actual built Pro scripts in a VM with mocked DOM/IPC; no native Tauri, vault, provider or network acceptance',
    edition:buildMetadata.edition,assetsSha256:buildMetadata.assetsSha256,outputDirectory,
    coverage:['built-pro-html-css','busy-before-selection','generation-dedup','pending-close-reshow','feedback-revision',
      'same-generation-success-hide','uncertain-invalid-receipt-exact-retry','frozen-id-text-action-ai-target','no-auto-resend',
      'abandon-confirmation','latest-config-button','no-provider-fallback','ordinary-ai-search','message-local-action-rejection','module-gating']};
  fs.writeFileSync(reportPath, JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({...report,reportPath}));
})().catch(error => { console.error(error); process.exitCode = 1; });
