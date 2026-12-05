'use strict';
// Usage: node tests/test-shortcut-settings.cjs [--core-only|--pro]
// Real settings functions + extension registry/optional private shortcut hook, lightweight DOM and mocked IPC.
// No build, UI process, native hotkey registration, config writes, or new dependencies.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const acorn = require('acorn'); // Existing repository dependency, also used by test-shared-ui.cjs.
const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'frontend/settings.html'), 'utf8');
const source = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1]).find(text => text.includes('function renderShortcuts'));
assert.ok(source, 'Settings controller script exists');
const parse = text => acorn.parse(text, {ecmaVersion:'latest'});
const functions = new Map(parse(source).body.filter(node => node.type === 'FunctionDeclaration').map(node => [node.id.name, source.slice(node.start, node.end)]));
const names = ['iconMarkup','iconButton','shortcutEntries','shortcutIdentity','shortcutDisplay','shortcutFromEvent','validateShortcuts','setShortcutRecording','renderShortcuts','scheduleAutoSave','save'];
for (const name of names) assert.ok(functions.has(name), 'Real settings function: '+name);
const overlayPath = path.resolve(process.env.CORE_PRO_FRONTEND_OVERLAY || path.join(root, '../hupomnema/frontend-overlay.json'));
const coreOnly = process.argv.includes('--core-only') || !fs.existsSync(overlayPath);
if (process.argv.includes('--pro') && !fs.existsSync(overlayPath)) throw Error('Private frontend overlay required');
let privateSource = '';
if (!coreOnly) {
  const slot = JSON.parse(fs.readFileSync(overlayPath, 'utf8')).files['settings.html'].slots['settings-pro-7'];
  const nodes = parse(slot).body;
  const wanted = nodes.filter(node => node.type === 'FunctionDeclaration' && ['screenshotDraft','editScreenshot'].includes(node.id.name)
    || node.type === 'VariableDeclaration' && node.declarations.some(item => item.id.name === 'screenshotDefaults')
    || node.type === 'ExpressionStatement' && node.expression.type === 'CallExpression'
      && node.expression.callee.object?.name === 'Extensions' && node.expression.callee.property?.name === 'registerHook'
      && node.expression.arguments[0]?.value === 'settings.shortcuts');
  assert.equal(wanted.length, 4, 'Use the actual screenshot defaults, getter, setter, and registered shortcut hook');
  privateSource = wanted.map(node => slot.slice(node.start, node.end)).join('\n');
}
const plain = value => JSON.parse(JSON.stringify(value));
class Element {
  constructor(document, tag = 'div') {
    this.ownerDocument = document; this.tagName = tag.toUpperCase(); this.children = []; this.attributes = {};
    this.id = ''; this.value = ''; this.textContent = ''; this.className = ''; this.dataset = {}; this.validationMessage = '';
  }
  append(...children) { for (const child of children) { child.parentElement = this; this.children.push(child); } }
  replaceChildren(...children) { for (const child of this.children) child.parentElement = null; this.children = []; this.append(...children); }
  setAttribute(name, value) { this.attributes[name] = String(value); if(name==='title')this.title=String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  matches(selector) { if(selector.includes(','))return selector.split(',').some(part=>this.matches(part.trim()));return selector.startsWith('#') ? this.id === selector.slice(1) : selector.startsWith('.') ? this.className.split(/\s+/).includes(selector.slice(1)) : selector === '*' || this.tagName.toLowerCase() === selector; }
  querySelectorAll(selector) { return this.children.flatMap(child => [child, ...child.querySelectorAll('*')]).filter(child => child.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) { for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node; return null; }
  setCustomValidity(message) { this.validationMessage = message; }
  checkValidity() { return !this.validationMessage; }
  focus() { this.ownerDocument.activeElement = this; return this.onfocus?.(); }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null; this.onblur?.(); }
}
function harness(extra = {}, active = true) {
  const document = {activeElement:null, createElement(tag) { return new Element(this, tag); }};
  const body = document.createElement('body');
  document.getElementById = id => body.querySelector('#'+id);
  document.querySelectorAll = selector => {
    assert.equal(selector, '#actions textarea, #actions input, #profiles textarea, #profiles input, #mcps textarea, #shortcut-list input');
    return document.getElementById('shortcut-list').querySelectorAll('input');
  };
  function add(id, parent = body, tag = 'div') { const element = document.createElement(tag); element.id = id; parent.append(element); return element; }
  const panel = add('panel-shortcuts');
  add('shortcut-list', panel); add('shortcuts-help', panel, 'p'); add('shortcuts-status', panel, 'p'); add('msg'); add('ui-locale-status');
  const cfg = {aiProviders:[], actionItems:[], mcpServers:[], future:{keep:true}, ...plain(extra)};
  const calls = [], recordingCalls = [], timers = new Map(); let nextTimer = 0, saveError = null, recordingError = null;
  const window = {listeners:{},addEventListener(type,callback){(this.listeners[type] ||= []).push(callback);}}; window.parent = window;
  const context = vm.createContext({window, document, cfg, console,
    Modules:{active: id => ['obsidian','ocr'].includes(id) && active, permits:()=>true},
    renderScreenshot(){}, setTab(){}, selectEntry(){},
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, {callback,delay}); return id; },
    clearTimeout:id => timers.delete(id),
    invoke:async(command, args) => {
      if (command === 'set_shortcut_recording') { recordingCalls.push(plain(args)); if (recordingError) throw recordingError; return; }
      assert.equal(command, 'save_config'); calls.push(plain(args.config)); if (saveError) throw saveError;
    }
  });
  window.navigator={language:'zh-CN'};
  vm.runInContext(fs.readFileSync(path.join(root,'frontend/i18n.js'),'utf8'),context);
  context.I18n=window.I18n;
  vm.runInContext(fs.readFileSync(path.join(root,'frontend/i18n-messages.js'),'utf8'),context);
  // Browser-only fixture: refresh resolves navigator synchronously, before rendering real functions.
  context.I18n.refresh();
  const documentListeners={};
  document.addEventListener = (type,handler) => documentListeners[type]=handler;
  window.getSelection=()=>'';
  vm.runInContext(fs.readFileSync(path.join(root,'frontend/window-interactions.js'),'utf8'),context);
  context.WindowInteractions=window.WindowInteractions;
  vm.runInContext(fs.readFileSync(path.join(root, 'frontend/extension-registry.js'), 'utf8'), context);
  context.Extensions = window.Extensions;
  vm.runInContext('let autoSaveTimer = null, saveQueue = Promise.resolve();\n'+names.map(name => functions.get(name)).join('\n')+'\n'+privateSource, context);
  const recordingListeners = parse(source).body.filter(node => node.type === 'ExpressionStatement' && node.expression.type === 'CallExpression' && node.expression.callee.object?.name === 'window' && node.expression.callee.property?.name === 'addEventListener' && ['blur','pagehide'].includes(node.expression.arguments[0]?.value));
  assert.equal(recordingListeners.length,2,'Real recording release handlers are installed');
  vm.runInContext(recordingListeners.map(node => source.slice(node.start,node.end)).join('\n'),context);
  const run = code => vm.runInContext(code, context, {timeout:1000});
  const get = id => { const element = document.getElementById(id); assert.ok(element, 'Connected DOM element '+id); return element; };
  run('renderShortcuts()');
  return {cfg, document, window, context, documentListeners, calls, recordingCalls, timers, run, get,
    setActive(value) { active = value; run('renderShortcuts()'); },
    failSave(error) { saveError = error; },
    failRecording(error) { recordingError = error; },
    key(id, values) {
      const event = {key:'k',code:'KeyK',ctrlKey:false,altKey:false,shiftKey:false,metaKey:false,isComposing:false,repeat:false,
        prevented:false,stopped:false,preventDefault(){this.prevented=true;},stopPropagation(){this.stopped=true;},...values};
      get(id).onkeydown(event); return event;
    },
    button(id, label) { const button = get(id).parentElement.children.find(child => child.tagName === 'BUTTON' && child.getAttribute('aria-label') === label); assert.ok(button, label); return button; },
    async flush() { assert.equal(timers.size, 1, 'One debounced autosave'); const [[id,timer]] = timers; assert.equal(timer.delay,300); timers.delete(id); timer.callback(); await new Promise(resolve => setImmediate(resolve)); }
  };
}
let checks = 0;
async function check(name, fn) { await fn(); checks++; console.log('PASS '+name); }
(async () => {
  await check('inert context menus are suppressed without suppressing useful editing, selection or message menus', () => {
    const h=harness();
    function menu(target,extra={}){
      const event={target,preventDefault(){this.defaultPrevented=true},...extra};
      h.documentListeners.contextmenu(event);return event;
    }
    assert.equal(menu(h.get('msg')).defaultPrevented,true);
    assert.equal(menu(h.get('chat-hotkey')).defaultPrevented,undefined,'input keeps native editing menu');
    h.window.getSelection=()=> 'selected text';
    assert.equal(menu(h.get('msg')).defaultPrevented,undefined,'selected text keeps copy menu');
    h.window.getSelection=()=>'';
    assert.equal(menu(h.get('msg'),{defaultPrevented:true}).defaultPrevented,true,'custom message menu already handled');
  });
  await check('window commands honor configured keys, explicit disable, defaults, and IME/recording guards', async () => {
    const h=harness();
    const fired=[];
    h.context.fired=fired;
    h.run(`window.fireKey=(extra={})=>{
      const event={key:'b',code:'KeyB',ctrlKey:true,target:document.getElementById('msg'),preventDefault(){this.defaultPrevented=true},...extra};
      WindowInteractions.keydown(event,cfg,{'toggle-sidebar':()=>fired.push('sidebar'),'search-history':()=>fired.push('search')});
      return !!event.defaultPrevented;
    }`);
    assert.equal(h.run('window.fireKey()'),true);
    assert.deepEqual(fired,['sidebar']);
    h.button('toggle-sidebar','停用').onclick();await h.flush();
    assert.equal(h.calls[0].shortcuts.find(x=>x.command==='toggle-sidebar').hotkey,'');
    assert.equal(h.run('window.fireKey()'),false,'clearing must not restore the default');
    h.run(`shortcutEntries().find(x=>x.command==='toggle-sidebar').set('Alt+Shift+Digit7')`);
    assert.equal(h.run('window.fireKey()'),false,'old key no longer active');
    const input={key:'&',code:'Digit7',ctrlKey:false,altKey:true,shiftKey:true};
    h.context.input=input;
    assert.equal(h.run('window.fireKey(input)'),true);
    for(const extra of [{isComposing:true},{keyCode:229},{repeat:true},{defaultPrevented:true},{target:h.get('toggle-sidebar')}]){
      h.context.input={...input,...extra};
      const before=fired.length;h.run('window.fireKey(input)');assert.equal(fired.length,before);
    }
    h.run(`cfg.chatHotkey='Ctrl+K'`);
    assert.equal(h.run(`WindowInteractions.hotkey(cfg,WindowInteractions.entries.find(x=>x.command==='search-history'))`),'','existing global binding wins over implicit default');
  });
  await check('display defaults and saving preserve absent/null screenshot configuration and unknown fields', async () => {
    for (const extra of [{}, {screenshot:null}, {screenshot:{future:{keep:'opaque'}}}]) {
      const h = harness(extra);
      assert.equal(h.get('chat-hotkey').value, 'Ctrl+Shift+Space');
      assert.equal(h.get('action-hotkey').value, 'Ctrl+Alt+Space');
      if (!coreOnly) assert.equal(h.get('screenshot-hotkey').value, 'Ctrl+Shift+O');
      await h.run('save()');
      assert.deepEqual(h.calls, [{aiProviders:[],actionItems:[],mcpServers:[],future:{keep:true},...extra}]);
      assert.equal(h.get('shortcuts-status').textContent, '已生效');
    }
  });
  await check('recording waits for native suspension, releases on blur/pagehide, and rejects failed suspension', async () => {
    const h = harness({chatHotkey:'Alt+K'}), field = h.get('chat-hotkey');
    const pending = field.focus();
    h.key('chat-hotkey',{ctrlKey:true}); assert.equal(h.cfg.chatHotkey,'Alt+K'); assert.equal(h.timers.size,0);
    await pending; assert.deepEqual(h.recordingCalls,[{recording:true}]);
    field.blur(); assert.deepEqual(h.recordingCalls.at(-1),{recording:false});
    for (const type of ['blur','pagehide']) { const before = h.recordingCalls.length; for (const callback of h.window.listeners[type]) callback(); assert.equal(h.recordingCalls.length,before+1); assert.deepEqual(h.recordingCalls.at(-1),{recording:false}); }
    h.failRecording(Error('suspension fixture failure')); await field.focus();
    assert.match(h.get('chat-hotkey-error').textContent,/无法录入/);
    h.key('chat-hotkey',{ctrlKey:true}); assert.equal(h.cfg.chatHotkey,'Alt+K'); assert.equal(h.timers.size,0);
    h.failRecording(null); field.blur(); await field.focus();
    h.key('chat-hotkey',{ctrlKey:true}); assert.equal(h.cfg.chatHotkey,'Control+K'); await h.flush();
  });
  await check('physical key recording normalizes letters, digits, arrows, function keys and modifiers', async () => {
    const h = harness();
    await h.get('chat-hotkey').focus();
    for (const [event, stored, display] of [
      [{key:'κ',code:'KeyK',ctrlKey:true}, 'Control+K', 'Ctrl+K'],
      [{key:'!',code:'Digit1',altKey:true,shiftKey:true}, 'Alt+Shift+1', 'Alt+Shift+1'],
      [{key:'ArrowUp',code:'ArrowUp',metaKey:true}, 'Super+Up', 'Win+Up'],
      [{key:' ',code:'Space',ctrlKey:true,altKey:true,shiftKey:true,metaKey:true}, 'Control+Alt+Shift+Super+Space', 'Ctrl+Alt+Shift+Win+Space'],
      [{key:'F12',code:'F12'}, 'F12', 'F12']
    ]) {
      const result = h.key('chat-hotkey',event);
      assert.equal(result.prevented,true); assert.equal(result.stopped,true);
      assert.equal(h.cfg.chatHotkey,stored); assert.equal(h.get('chat-hotkey').value,display);
      assert.equal(h.get('shortcuts-status').textContent,'待保存');
    }
    await h.flush(); assert.equal(h.calls.length,1); assert.equal(h.calls[0].chatHotkey,'F12');
  });
  await check('IME, repeat and modifier-only events leave configuration and autosave untouched', async () => {
    const h = harness({chatHotkey:'Alt+K'}), before = plain(h.cfg);
    await h.get('chat-hotkey').focus();
    for (const event of [{isComposing:true,ctrlKey:true}, {repeat:true,ctrlKey:true}, {key:'Control',code:'ControlLeft',ctrlKey:true}, {key:'AltGraph',code:'AltRight',altKey:true}]) {
      h.key('chat-hotkey',event); assert.deepEqual(h.cfg,before); assert.equal(h.timers.size,0); assert.equal(h.get('chat-hotkey-error').textContent,'');
    }
  });
  await check('bare letters, Shift-only letters and unsupported physical keys cannot replace a shortcut', async () => {
    const h = harness({chatHotkey:'Alt+K'});
    await h.get('chat-hotkey').focus();
    for (const event of [{}, {shiftKey:true}, {key:'Unidentified',code:'Unidentified',ctrlKey:true}]) {
      h.key('chat-hotkey',event); assert.equal(h.cfg.chatHotkey,'Alt+K'); assert.equal(h.get('chat-hotkey').value,'Alt+K');
      assert.ok(h.get('chat-hotkey-error').textContent); assert.equal(h.timers.size,0);
    }
  });
  await check('Tab preserves navigation and Escape exits recording without changing or saving the key', async () => {
    const h = harness({chatHotkey:'Alt+K'}), field = h.get('chat-hotkey');
    assert.equal(field.readOnly,true); await field.focus(); assert.equal(field.placeholder,'按组合键');
    const tab = h.key('chat-hotkey',{key:'Tab',code:'Tab'});
    assert.equal(tab.prevented,false); assert.equal(tab.stopped,true); assert.equal(h.document.activeElement,field);
    h.run('renderShortcuts()'); assert.equal(h.document.activeElement,h.get('chat-hotkey'),'Focus survives rebuilding dynamic rows');
    const escape = h.key('chat-hotkey',{key:'Escape',code:'Escape'});
    assert.equal(escape.prevented,true); assert.equal(h.document.activeElement,null); assert.equal(h.cfg.chatHotkey,'Alt+K'); assert.equal(h.timers.size,0);
  });
  await check('aliases and modifier order produce visible conflicts and block IPC saves', async () => {
    for (const [left,right] of [
      ['CommandOrControl+Shift+Space','spacebar + shift + CTRL'],
      ['CmdOrCtrl+KeyA','A+Control'], ['Control+Digit1','1+ctrl'],
      ['Control+ArrowUp','Up+ctrl'], ['Command+Option+KeyK','K+Alt+Super']
    ]) {
      const h = harness({chatHotkey:left,actionHotkey:right});
      for (const id of ['chat-hotkey','action-hotkey']) { assert.equal(h.get(id).checkValidity(),false); assert.equal(h.get(id).getAttribute('aria-invalid'),'true'); assert.match(h.get(id+'-error').textContent,/重复/); }
      assert.match(h.get('chat-hotkey-error').textContent,/回答浮窗/);
      await h.run('save(true)'); assert.equal(h.calls.length,0); assert.match(h.get('shortcuts-status').textContent,/重复/); assert.match(h.get('shortcuts-status').className,/\berr\b/);
    }
  });
  await check('clear disables each binding without empty-value conflicts; reset restores and autosaves defaults', async () => {
    const h = harness({chatHotkey:'Alt+K',actionHotkey:'Alt+K'});
    h.button('chat-hotkey','停用').onclick(); h.button('action-hotkey','停用').onclick();
    assert.equal(h.cfg.chatHotkey,''); assert.equal(h.cfg.actionHotkey,'');
    assert.equal(h.get('chat-hotkey').value,''); assert.equal(h.get('chat-hotkey').checkValidity(),true); assert.equal(h.get('action-hotkey').getAttribute('aria-invalid'),'false');
    await h.flush(); assert.equal(h.calls[0].chatHotkey,''); assert.equal(h.calls[0].actionHotkey,'');
    h.button('chat-hotkey','恢复默认').onclick(); h.button('action-hotkey','恢复默认').onclick();
    await h.flush(); assert.equal(h.calls[1].chatHotkey,'CommandOrControl+Shift+Space'); assert.equal(h.calls[1].actionHotkey,'CommandOrControl+Alt+Space');
  });
  await check('icon controls keep accessible names and decorative SVG hidden from assistive technology', () => {
    const h = harness();
    for (const field of h.get('shortcut-list').querySelectorAll('input')) {
      const label = field.parentElement.children.find(child => child.tagName === 'LABEL');
      assert.equal(label.htmlFor,field.id); assert.ok(label.textContent);
      assert.ok(label.title.includes(field.value || '未设置'), 'Hover description reflects the binding');
      assert.equal(label.getAttribute('aria-description'),label.title);
      assert.ok(field.getAttribute('aria-describedby').split(' ').every(id => h.document.getElementById(id)));
      assert.equal(h.get(field.id+'-error').getAttribute('aria-live'),'polite');
      for (const name of ['恢复默认','停用']) { const button = h.button(field.id,name); assert.equal(button.type,'button'); assert.equal(button.title,name); assert.match(button.innerHTML,/<svg\b[^>]*aria-hidden="true"/); }
    }
    h.button('chat-hotkey','停用').onclick();
    const label = h.get('chat-hotkey').parentElement.children[0];
    assert.match(label.title,/未设置/);
    h.button('chat-hotkey','恢复默认').onclick();
    assert.match(label.title,/Ctrl\+Shift\+Space/);
    assert.equal(label.getAttribute('aria-description'),label.title);
  });
  await check('failed persistence reports failure and keeps the edited binding for retry', async () => {
    const h = harness(); h.failSave(Error('registration fixture failure'));
    await h.get('chat-hotkey').focus();
    h.key('chat-hotkey',{ctrlKey:true}); await h.flush();
    assert.equal(h.calls.length,1); assert.equal(h.cfg.chatHotkey,'Control+K'); assert.equal(h.get('chat-hotkey').value,'Ctrl+K');
    assert.match(h.get('shortcuts-status').textContent,/registration fixture failure/); assert.match(h.get('shortcuts-status').className,/\berr\b/); assert.match(h.get('msg').textContent,/保存失败/);
    h.failSave(null); await h.run('save()'); assert.equal(h.calls.length,2); assert.equal(h.get('shortcuts-status').textContent,'已生效');
  });
  if (!coreOnly) {
    await check('actual private shortcut hook follows module activity and never materializes defaults', async () => {
      const h = harness({},false); assert.equal(h.document.getElementById('screenshot-hotkey'),null);
      h.setActive(true); assert.ok(h.document.getElementById('screenshot-hotkey')); assert.equal(Object.hasOwn(h.cfg,'screenshot'),false);
      h.setActive(false); assert.equal(h.document.getElementById('screenshot-hotkey'),null);
      await h.run('save()'); assert.equal(Object.hasOwn(h.calls[0],'screenshot'),false);
    });
    await check('disabled screenshot conflicts do not block unrelated saves; enabling makes the conflict actionable', async () => {
      const h = harness({chatHotkey:'Control+K',screenshot:{enabled:false,hotkey:'CmdOrCtrl+KeyK',future:'keep'}});
      assert.equal(h.get('screenshot-hotkey').checkValidity(),true); assert.equal(h.get('chat-hotkey').checkValidity(),true);
      assert.match(h.get('screenshot-hotkey').parentElement.children[0].textContent,/未启用/);
      await h.run('save()'); assert.equal(h.calls.length,1); assert.deepEqual(h.calls[0].screenshot,{enabled:false,hotkey:'CmdOrCtrl+KeyK',future:'keep'});
      h.cfg.screenshot.enabled = true; h.run('renderShortcuts()');
      assert.equal(h.get('screenshot-hotkey').checkValidity(),false); await h.run('save()'); assert.equal(h.calls.length,1);
      h.button('screenshot-hotkey','停用').onclick(); await h.flush(); assert.equal(h.calls.length,2); assert.equal(h.calls[1].screenshot.hotkey,'');
      h.button('screenshot-hotkey','恢复默认').onclick(); await h.flush(); assert.equal(h.calls[2].screenshot.hotkey,'CommandOrControl+Shift+O'); assert.equal(h.calls[2].screenshot.future,'keep');
    });
    await check('disabled screenshot binding can be recorded while retaining disabled state and opaque data', async () => {
      const h = harness({screenshot:{enabled:false,future:'keep'}});
      await h.get('screenshot-hotkey').focus();
      h.key('screenshot-hotkey',{key:'O',code:'KeyO',altKey:true,shiftKey:true}); await h.flush();
      assert.deepEqual(h.calls[0].screenshot,{enabled:false,hotkey:'Alt+Shift+O',future:'keep'});
    });
  }
  console.log('PASS '+checks+' shortcut settings checks ('+(coreOnly?'core-only':'core + actual private hook')+'); VM/DOM + mock IPC only; native registration and real WebView rendering are outside scope.');
})().catch(error => { console.error(error); process.exitCode = 1; });
