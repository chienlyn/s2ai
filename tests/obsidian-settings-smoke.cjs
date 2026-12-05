// Isolated settings smoke: no UI process, dependencies, config writes or real IPC.
// Usage: node tests/obsidian-settings-smoke.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {build, defaultOverlay} = require('../scripts/build.cjs');
const scratchRoot = path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT || path.join(__dirname, '../.amp/in'));
fs.mkdirSync(scratchRoot, {recursive:true});
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'obsidian-settings-smoke-'));
const outputDirectory = path.join(scratch, 'pro');
const artifactDirectory = path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR || process.env.ARTIFACT_DIR || path.join(scratch, 'artifacts'));
fs.mkdirSync(artifactDirectory, {recursive:true});
const reportPath = path.join(artifactDirectory, 'obsidian-settings-smoke.json');
fs.rmSync(reportPath, {force:true});
const buildMetadata = build({edition:'pro',output:outputDirectory,overlayPath:process.env.CORE_PRO_FRONTEND_OVERLAY || defaultOverlay,quiet:true});
assert.equal(buildMetadata.edition, 'pro');
const html = fs.readFileSync(path.join(outputDirectory, 'settings.html'), 'utf8');
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].map(match => {
  const src = match[1].match(/\bsrc=["']([^"']+)["']/i)?.[1];
  if (!src) return {name:'settings.html:inline',source:match[2]};
  assert.match(src, /^[\w.-]+\.js$/, 'Only local built settings scripts may execute');
  return {name:src,source:fs.readFileSync(path.join(outputDirectory, src), 'utf8')};
});
for (const name of ['modules.js','extension-registry.js','pro-modules.js']) assert.ok(scripts.some(script => script.name === name), 'Built settings loads '+name);
// IPC snapshot fixture only: production Modules/Extensions retain their real guards.
const moduleSnapshot = () => ({revision:1,edition:'pro',development:false,license:{state:'valid'},
  modules:['mcp','local-agents','hermes','obsidian','ocr'].map(id => ({id,available:true,entitled:true,enabled:true,active:true}))});
const clone = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
const defaults = {
  enabled: false, vaultPath: '', captureNotePath: 'quotes.md', captureFormat: 'quote',
  createIfMissing: true, createParentFolders: false, includeSourceTitle: true,
  includeSourceLink: true, includeTimestamp: true, sessionFolder: 'AI/Sessions',
  defaultFolder: 'Clippings/AI'
};
const target = {
  vaultPath: 'C:\\Fixture Vault', relativePath: 'quotes.md',
  absolutePath: 'C:\\Fixture Vault\\quotes.md', exists: true, parentExists: true,
  warnings: ['fixture warning']
};

class Element {
  constructor(tag = 'div', attributes = {}) {
    this.tagName = tag.toUpperCase();
    this.attributes = { ...attributes };
    this.id = attributes.id || '';
    this.type = attributes.type || '';
    this.value = '';
    this.checked = false;
    this.disabled = Object.hasOwn(attributes, 'disabled');
    this.hidden = Object.hasOwn(attributes, 'hidden');
    this.tabIndex = Number(attributes.tabindex || 0);
    this.textContent = '';
    this.className = attributes.class || '';
    this.children = [];
    this.dataset = Object.fromEntries(Object.entries(attributes).filter(([key]) => key.startsWith('data-')).map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]));
    this.listeners = {};
    this.scrollTop = 0;
    this.style = {};
    this.classList = {
      add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(' '); },
      contains: name => this.className.split(/\s+/).includes(name),
      remove: (...names) => { this.className = this.className.split(/\s+/).filter(name => !names.includes(name)).join(' '); }
    };
  }
  setAttribute(key, value) { this.attributes[key] = String(value); if (key === 'id' || key === 'title') this[key] = String(value); }
  getAttribute(key) { return this.attributes[key] ?? null; }
  removeAttribute(key) { delete this.attributes[key]; }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  append(...children) { for (const child of children) { if (child instanceof Element) child.parentElement = this; this.children.push(child); } }
  replaceChildren(...children) { for (const child of this.children) if (child instanceof Element) child.parentElement = null; this.children = []; this.append(...children); }
  get lastElementChild() { return this.children.filter(c => c instanceof Element).at(-1); }
  get childNodes() { return this.children; }
  get options() { return this.children.filter(c => c.tagName === 'OPTION'); }
  after(...nodes) { const parent=this.parentElement; parent.children.splice(parent.children.indexOf(this)+1,0,...nodes); for(const node of nodes)node.parentElement=parent; }
  before(...nodes) { const parent=this.parentElement; parent.children.splice(parent.children.indexOf(this),0,...nodes); for(const node of nodes)node.parentElement=parent; }
  add(option) { this.append(option); }
  set innerHTML(value) {
    this.html = value; this.children = [];
    const stack=[this];
    for(const match of value.replace(/<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>/gi,'').matchAll(/<(\/?)([a-z][\w-]*)\b([^>]*)>/gi)){
      const tag=match[2].toLowerCase();
      if(match[1]){if(stack.at(-1).tagName===tag.toUpperCase())stack.pop();continue;}
      const attributes=Object.fromEntries([...match[3].matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(a=>[a[1],a[2]??'']));
      const node=new Element(tag,attributes);node.ownerDocument=this.ownerDocument;
      if(attributes.value!==undefined)node.value=attributes.value;
      stack.at(-1).append(node);
      if(!/\/$/.test(match[3])&&!['input','meta','link','img','br','hr'].includes(tag))stack.push(node);
    }
  }
  get innerHTML() { return this.html || ''; }
  matches(selector) {
    if (selector.includes(',')) return selector.split(',').some(part => this.matches(part.trim()));
    const attribute=selector.match(/^(\w+)?\[([\w-]+)(?:=["']?([^"'\]]+)["']?)?\]$/);
    if(attribute){
      const dataKey=attribute[2].startsWith('data-')?attribute[2].slice(5).replace(/-([a-z])/g,(_,letter)=>letter.toUpperCase()):null;
      const value=dataKey?this.dataset[dataKey]:this.getAttribute(attribute[2]);
      return (!attribute[1]||this.tagName===attribute[1].toUpperCase())&&(attribute[3]===undefined?value!==undefined&&value!==null:value===attribute[3]);
    }
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    const data = selector.match(/^\[data-(field|group)=["']?([^"'\]]+)["']?\]$/);
    if (data) return this.dataset[data[1]] === data[2];
    if (selector === 'details[open]') return this.tagName === 'DETAILS' && this.open;
    if (selector === 'button[data-icon]') return this.tagName === 'BUTTON' && Object.hasOwn(this.dataset, 'icon');
    return selector === '*' || this.tagName.toLowerCase() === selector;
  }
  closest(selector) { for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node; return null; }
  querySelectorAll(selector) {
    if(selector.includes(','))return [...new Set(selector.split(',').flatMap(part=>this.querySelectorAll(part.trim())))];
    const parts=selector.split(/\s+/);
    if(parts.length>1){let matches=[this];for(const part of parts)matches=matches.flatMap(node=>node.querySelectorAll(part));return matches;}
    const nodes = this.children.filter(c => c instanceof Element).flatMap(c => [c, ...c.querySelectorAll('*')]);
    return nodes.filter(c => c.matches(selector));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  setCustomValidity(message) { this.validationMessage = message; }
  checkValidity() { return !this.validationMessage; }
  focus() { this.ownerDocument.activeElement = this; return this.onfocus?.(); }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null; this.onblur?.(); }
}

async function harness(obsidian = null, omit = false, extra = {}) {
  const elements = new Map();
  const dom=new Element();dom.innerHTML=html;
  for(const node of dom.querySelectorAll('*'))if(node.id)elements.set(node.id,node);
  const nav = new Element('nav');
  const document = {
    activeElement: null,
    listeners: {},
    addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); },
    getElementById(id) {
      const element = elements.get(id) || [...elements.values()].flatMap(root => root.querySelectorAll('*')).find(node => node.id === id);
      return element || null;
    },
    querySelector(selector) {
      if (selector === '.nav') return nav;
      if (/^#[\w-]+$/.test(selector)) return this.getElementById(selector.slice(1));
      return dom.querySelector(selector);
    },
    querySelectorAll(selector) {
      if (selector === '.nav [role=tab]') return [...elements.values()].filter(element => element.getAttribute('role') === 'tab');
      if (selector === 'button[data-icon]') return [...elements.values()].filter(element => element.matches(selector));
      if (selector.includes('#shortcut-list input')) return ['actions','profiles','mcps','shortcut-list'].flatMap(id => elements.get(id).querySelectorAll('*')).filter(element => ['INPUT','TEXTAREA'].includes(element.tagName));
      return dom.querySelectorAll(selector);
    },
    createElement(tag) { const el = new Element(tag); el.ownerDocument = document; return el; }
  };
  document.head = new Element('head'); document.head.ownerDocument = document;
  for (const element of [dom,...dom.querySelectorAll('*')]) element.ownerDocument = document;
  const config = { aiProviders: [], mcpServers: [], actionItems: [], promptProfiles: [], ...extra };
  if (!omit) config.obsidian = obsidian;
  const calls = [];
  let snapshot = moduleSnapshot();
  const timers = new Map(); let nextTimer = 0;
  const confirmations = [];
  const handlers = {
    get_ui_locale: () => ({requested:'zh-CN',effective:'zh-CN',systemLocale:'zh-CN'}),
    ocr_languages_list: () => [],
    get_modules: () => clone(snapshot),
    set_module_enabled: ({id,enabled}) => {
      assert.ok(['local-agents','hermes','obsidian','ocr'].includes(id), 'Only paid modules have toggles');
      snapshot = {...snapshot,revision:snapshot.revision+1,modules:snapshot.modules.map(row=>row.id===id?{...row,enabled,active:row.available&&row.entitled&&enabled}:row)};
    },
    import_module_license: ({licenseText}) => { assert.equal(licenseText,'fixture signed envelope'); snapshot = {...snapshot,revision:snapshot.revision+1}; },
    get_config: () => clone(config),
    save_config: () => null,
    set_shortcut_recording: ({recording}) => { assert.equal(typeof recording,'boolean'); },
    get_storage_info: () => ({ portable: false, dataDirectory: 'fixture', webviewDirectory: 'fixture' }),
    config_migration_hint: () => ({ currentConfigPath:'C:\\Current\\config.json', currentExists:true, normalConfigPath:'C:\\Normal\\Select2AI\\config.json', normalSummary:null }),
    choose_config_folder: () => null,
    inspect_config_import: () => { throw Error('inspect fixture not configured'); },
    import_config: () => { throw Error('import fixture not configured'); },
    hermes_connection_status: () => ({ state: 'setup-required' }),
    list_bots: () => [],
    choose_obsidian_vault: () => null,
    check_obsidian_config: () => clone(target),
    test_obsidian_capture: ({ requestId, expectedAbsolutePath }) => ({
      requestId, absolutePath: expectedAbsolutePath, relativePath: 'quotes.md', operation: 'append', bytesWritten: 42, status: 'written'
    })
  };
  const invoke = async (command, args) => {
    assert.ok(Object.hasOwn(handlers, command), 'Unexpected IPC: ' + command);
    calls.push({ command, args: args === undefined ? undefined : clone(args) });
    return handlers[command](args);
  };
  const window = {
    listeners: {},
    addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); },
    parent: { __TAURI__: { core: { invoke }, event: { listen: () => {} } } },
    confirm: text => { confirmations.push(text); return false; }
  };
  Object.assign(window, {window,document,console,TextEncoder,
    setTimeout:(callback,delay)=>{const id=++nextTimer;timers.set(id,{callback,delay});return id;},clearTimeout:id=>timers.delete(id),crypto:require('node:crypto').webcrypto,
    Option:function(text, value) { const el = new Element('option'); el.textContent = text; el.value = value; return el; }});
  const context = vm.createContext(window);
  const run = code => vm.runInContext(code, context, { timeout: 1000 });
  for (const script of scripts) vm.runInContext(script.source, context, { filename:script.name, timeout:1000 });
  await window.Modules.ready(); await tick();
  assert.equal(window.Modules.active('obsidian'), true, 'Real Modules accepts the Pro snapshot fixture');
  assert.equal(elements.get('msg').textContent, '', 'Settings startup must succeed');
  const get = id => {const node=document.getElementById(id);assert.ok(node,'Missing DOM element: '+id);return node;};
  return {
    run, get, calls, handlers, window, nav, document, confirmations, timers,
    flushAutoSave: async () => {
      const pending = [...timers].filter(([,timer])=>timer.delay===300);
      assert.equal(pending.length,1,'Exactly one debounced save must be pending');
      for(const [id,timer] of pending){timers.delete(id);await timer.callback();}
      await tick();
    },
    state: () => JSON.parse(run('JSON.stringify(cfg)')),
    draft: () => JSON.parse(run('JSON.stringify(obsidianDraft())')),
    message: () => get('obsidian-result').textContent,
    writeMessage: () => get('obsidian-write-result').textContent,
    count: command => calls.filter(call => call.command === command).length,
    saved: () => calls.filter(call => call.command === 'save_config').at(-1).args.config,
    click: id => {
      const element = get(id);
      if (element.disabled) return;
      return run(element.getAttribute('onclick'));
    },
    edit: (key, value) => {
      const field = get('obsidian-' + key);
      const checkbox = typeof defaults[key] === 'boolean';
      if (checkbox) field.checked = value; else field.value = value;
      const handler = field[checkbox || key === 'captureFormat' ? 'onchange' : 'oninput'];
      assert.equal(typeof handler, 'function', 'Field must have a real edit handler');
      handler();
    }
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
function assertBusy(h, busy) {
  for (const id of ['choose', 'check', 'test']) assert.equal(h.get('obsidian-' + id).disabled, busy);
}

(async () => {
  // Static assertions cover layout and accessible names without pretending to render CSS.
  assert.match(html, /@media\(max-width:560px\)[^\n]*\.nav \{[^}]*flex-wrap:wrap/);
  assert.match(html, /\.nav button \{ flex:1 1 100px/);
  assert.match(html, /#panel-obsidian \.row \{ flex-wrap:wrap/);
  const tagAttributes = id => {
    const tags = [...html.matchAll(/<([a-z][\w-]*)\b([^>]*)>/gi)].filter(match => [...match[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)].some(attribute => attribute[1] === 'id' && attribute[2] === id));
    assert.equal(tags.length, 1, 'One actual element must have id '+id);
    return Object.fromEntries([...tags[0][2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(attribute => [attribute[1], attribute[2] ?? '']));
  };
  const tabAttributes = tagAttributes('tab-obsidian');
  assert.equal(tabAttributes.role, 'tab'); assert.equal(tabAttributes['aria-controls'], 'panel-obsidian');
  const panelAttributes = tagAttributes('panel-obsidian');
  assert.equal(panelAttributes.role, 'tabpanel'); assert.equal(panelAttributes['aria-labelledby'], 'tab-obsidian'); assert.ok(Object.hasOwn(panelAttributes, 'hidden'));
  for (const id of ['obsidian-result', 'obsidian-write-result']) {
    const attributes = tagAttributes(id); assert.equal(attributes.role, 'status'); assert.equal(attributes['aria-live'], 'polite');
  }
  const panel = html.match(/<section\b(?=[^>]*\bid="panel-obsidian")[^>]*>([\s\S]*?)<\/section>/)[1];
  assert.doesNotMatch(panel, /<h3>Obsidian<\/h3>/);
  for (const id of [...Object.keys(defaults), 'choose', 'check', 'test', 'result', 'write-result']) {
    assert.ok(panel.includes('id="obsidian-' + id + '"'), 'Control must remain inside its tab panel: ' + id);
  }
  assert.equal((html.match(/<section\b/g) || []).length, (html.match(/<\/section>/g) || []).length, 'Balanced tab sections');
  for (const [key, fallback] of Object.entries(defaults)) {
    if (typeof fallback === 'boolean') {
      assert.match(html, new RegExp('<label><input id="obsidian-' + key + '" type="checkbox"/>[^<]+</label>'));
    } else {
      assert.match(html, new RegExp('<label for="obsidian-' + key + '">[^<]+</label>'));
    }
  }
  const testAttributes = tagAttributes('obsidian-test');
  const testContent = panel.match(/<button\b[^>]*id="obsidian-test"[^>]*>([\s\S]*?)<\/button>/)[1].replace(/<[^>]*>/g, '');
  const testName = testAttributes['aria-label'] || testContent;
  assert.match(testName, /测试写入/); assert.match(testName, /修改文件/);
  for (const id of ['obsidian-choose','obsidian-add-action']) {
    const attributes = tagAttributes(id);
    assert.ok(attributes['aria-label']); assert.equal(attributes.title, attributes['aria-label']);
    assert.match(panel.match(new RegExp('<button\\b[^>]*id="'+id+'"[^>]*>([\\s\\S]*?)<\\/button>'))[1], /<svg\b[^>]*aria-hidden="true"/);
  }
  assert.match(panel, /检查不写文件/); assert.match(panel, /(?:暂停同步|外部编辑)/);
  assert.match(panel, /此项暂不生效/); assert.match(panel, /现有路径不会自动更改/);
  assert.match(panel, /id="obsidian-add-action"[^>]*onclick="addObsidianAction\(\)"/);
  assert.match(panel, /自动保存/);

  const escaped = await harness(null, false, {
    aiProviders:[{id:'"><img src=x onerror=evil()>',name:'<b>注入</b>',baseUrl:'https://example.test',apiKey:'" onfocus="evil()',model:'m'}],
    mcpServers:[{id:'mcp',name:'<img src=x>',enabled:true,transport:'http',url:'"><script>evil()</script>'}]
  });
  assert.doesNotMatch(escaped.get('provs').innerHTML, /<img src=x|onfocus="evil/);
  assert.equal(escaped.get('provs').querySelector('h4').textContent,'<b>注入</b>','Provider names remain literal text with DOM-based rendering');
  assert.equal(escaped.get('provs').querySelector('input').value,'<b>注入</b>');
  assert.equal(escaped.get('provs').querySelectorAll('input').find(node=>node.type==='password').value,'" onfocus="evil()');
  for(const tag of ['img','script','b'])assert.equal(escaped.get('provs').querySelectorAll(tag).length,0,'Provider content cannot create '+tag);
  for(const node of escaped.get('provs').querySelectorAll('*'))assert.equal(node.getAttribute('onfocus'),null);
  assert.doesNotMatch(escaped.get('mcps').innerHTML, /<img src=x|<script>/);
  assert.match(escaped.get('mcps').innerHTML, /&lt;img src=x&gt;/);

  const h = await harness();
  const moduleControls = h.get('modules-list').querySelectorAll('*').filter(element=>element.dataset.module);
  assert.deepEqual(moduleControls.map(element=>element.dataset.module).sort(),['hermes','local-agents','obsidian','ocr'],'Only four paid module toggles are rendered');
  assert.equal(h.window.Modules.setEnabled,undefined,'Shared facade contains no private mutation API');
  assert.equal(h.window.Modules.importLicense,undefined,'Shared facade contains no license import API');
  assert.deepEqual(Array.from(h.window.ProModules.toggleIds),['local-agents','hermes','obsidian','ocr']);
  const localToggle=moduleControls.find(element=>element.dataset.module==='local-agents');
  await localToggle.onclick();
  assert.equal(h.window.Modules.active('local-agents'),false);assert.equal(h.window.Modules.active('mcp'),true);
  assert.deepEqual(h.calls.find(call=>call.command==='set_module_enabled').args,{id:'local-agents',enabled:false});
  await h.window.ProModules.setEnabled('local-agents',true);
  await assert.rejects(h.window.ProModules.setEnabled('mcp',false),/模块参数无效/);
  h.get('module-license').value='fixture signed envelope';await h.run('importModuleLicense()');
  assert.equal(h.count('import_module_license'),1);assert.equal(h.get('module-license').value,'');
  assert.equal(h.get('module-license-result').textContent,'许可证已导入');
  const auto = await harness();
  auto.edit('captureNotePath','autosaved/quotes.md');
  for(const type of ['input','change']) auto.get('content').listeners[type]({target:{closest:()=>null}});
  assert.equal(auto.count('save_config'),0,'Edits debounce before IPC');
  await auto.flushAutoSave();
  assert.equal(auto.count('save_config'),1,'Input/change share one automatic save');
  assert.equal(auto.calls.find(call=>call.command==='save_config').args.config.obsidian.captureNotePath,'autosaved/quotes.md');
  assert.equal(auto.get('msg').className,'msg ok','Successful autosave retains status for the error-only footer');
  auto.get('content').listeners.input({target:{closest:()=>({})}});
  assert.equal(auto.timers.size,0,'Separately saved panels never schedule shared config saves');
  for (const absolutePath of ['C:\\Vault\\quotes.md', 'C:/Vault/quotes.md', '\\\\server\\share\\quotes.md', '/vault/quotes.md']) {
    assert.equal(h.run('isObsidianAbsolutePath(' + JSON.stringify(absolutePath) + ')'), true, absolutePath);
  }
  assert.deepEqual(h.draft(), defaults);
  for (const [key, fallback] of Object.entries(defaults)) {
    assert.equal(h.get('obsidian-' + key)[typeof fallback === 'boolean' ? 'checked' : 'value'], fallback);
  }
  assert.equal(h.state().obsidian, null, 'Rendering defaults must not initialize cfg.obsidian');
  await h.run('save()');
  assert.deepEqual(h.calls.slice(-2).map(call=>call.command), ['save_config','get_ui_locale'],'Successful save refreshes the shared locale');
  assert.equal(h.saved().obsidian, null);
  const absent = await harness(null, true);
  await absent.run('save()');
  assert.equal(Object.hasOwn(absent.saved(), 'obsidian'), false, 'Missing must remain missing');

  h.run("setTab('obsidian')");
  assert.equal(h.get('panel-obsidian').hidden, false);
  assert.equal(h.get('tab-obsidian').getAttribute('aria-selected'), 'true');
  assert.equal(h.get('tab-obsidian').tabIndex, 0);
  assert.equal(h.get('panel-ai').hidden, true);
  const key = value => {
    let prevented = false;
    h.nav.listeners.keydown({ key: value, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
  };
  key('ArrowLeft'); assert.equal(h.document.activeElement.id, 'tab-bots');
  key('ArrowRight'); assert.equal(h.document.activeElement.id, 'tab-obsidian');
  key('ArrowDown'); assert.equal(h.document.activeElement.id, 'tab-screenshot');
  key('ArrowUp'); assert.equal(h.document.activeElement.id, 'tab-obsidian');
  key('End'); assert.equal(h.document.activeElement.id, 'tab-general');
  key('Home'); assert.equal(h.document.activeElement.id, 'tab-ai');
  key('ArrowLeft'); assert.equal(h.document.activeElement.id, 'tab-general');

  await h.click('obsidian-check');
  assert.equal(h.count('test_obsidian_capture'), 0, 'Check must never write');
  assert.equal(h.count('save_config'), 1, 'Check must not save');
  assert.equal(h.state().obsidian, null);
  assert.deepEqual(h.calls.at(-1).args.config, defaults, 'Backend sees full draft including view defaults');
  assert.ok(h.message().includes(target.absolutePath));
  assert.match(h.message(), /fixture warning/);
  assert.match(h.message(), /ACL/);
  await h.click('obsidian-test');
  assert.equal(h.count('test_obsidian_capture'), 0, 'Cancel confirm means no write');
  assert.equal(h.confirmations.length, 1);
  assert.ok(h.confirmations[0].includes(target.absolutePath));
  assert.match(h.confirmations[0], /会修改文件/);
  assert.match(h.message(), /已取消/);
  assert.equal(h.state().obsidian, null);

  // First edit adds only the edited key, never materializing all view defaults.
  h.edit('captureNotePath', 'inbox/quotes.md');
  assert.deepEqual(h.state().obsidian, { captureNotePath: 'inbox/quotes.md' });
  assert.equal(h.message(), '', 'Editing clears old check/result');
  for (const [key, value] of Object.entries({
    enabled: true, vaultPath: 'C:\\Fixture Vault', captureFormat: 'plain',
    createIfMissing: false, createParentFolders: true, includeSourceTitle: false,
    includeSourceLink: false, includeTimestamp: false, sessionFolder: 'Sessions', defaultFolder: 'Legacy'
  })) h.edit(key, value);
  await h.run('save()');
  assert.deepEqual(h.saved().obsidian, h.state().obsidian);
  assert.equal(h.saved().obsidian.captureFormat, 'plain');
  assert.equal(h.saved().obsidian.enabled, true);

  const old = { defaultFolder: 'D:\\Old Output', template: 'keep', future: { enabled: 'unknown', freeformPromptBackup: 'opaque nested field' }, freeformPromptBackup: 'opaque field', captureFormat: 'plain' };
  const legacy = await harness(old);
  assert.equal(legacy.get('obsidian-migration').hidden, false);
  assert.match(legacy.get('obsidian-migration').textContent, /(?:Vault|vault).*相对路径|相对路径.*(?:Vault|vault)/);
  assert.match(legacy.get('obsidian-migration').textContent, /保留/);
  assert.equal(legacy.get('obsidian-defaultFolder').value, old.defaultFolder);
  assert.deepEqual(legacy.state().obsidian, old, 'No migration on load');
  legacy.edit('enabled', true);
  await legacy.run('save()');
  assert.deepEqual(legacy.saved().obsidian, { ...old, enabled: true });
  for (const folder of ['../escape', 'AI/../../escape', '..\\escape', '/absolute', '\\\\server\\share']) {
    legacy.edit('defaultFolder', folder);
    assert.equal(legacy.get('obsidian-migration').hidden, false, folder);
    assert.equal(legacy.state().obsidian.defaultFolder, folder, 'Never redirect unsafe legacy paths');
  }
  legacy.edit('defaultFolder', 'Clippings/AI');
  assert.equal(legacy.get('obsidian-migration').hidden, true);

  const picked = await harness();
  await picked.click('obsidian-choose');
  assert.equal(picked.state().obsidian, null, 'Picker cancel preserves null');
  picked.handlers.choose_obsidian_vault = () => 'C:\\Chosen';
  await picked.click('obsidian-choose');
  assert.deepEqual(picked.state().obsidian, { vaultPath: 'C:\\Chosen' });
  assert.equal(picked.get('obsidian-vaultPath').value, 'C:\\Chosen');
  picked.handlers.choose_obsidian_vault = () => { throw Error('picker fixture error'); };
  await picked.click('obsidian-choose');
  assert.match(picked.message(), /picker fixture error/); assertBusy(picked, false);

  // Writes require a fresh check every time and use its draft snapshot, not saved config.
  const write = await harness({ template: 'preserve', future: { x: 1 } });
  write.edit('vaultPath', 'C:\\Draft Only');
  const savedBefore = write.state();
  write.window.confirm = text => {
    assert.equal(write.count('test_obsidian_capture'), 0, 'No write before confirm');
    assertBusy(write, true);
    assert.ok(text.includes(target.absolutePath));
    return true;
  };
  await write.click('obsidian-test');
  assert.equal(write.count('save_config'), 0);
  assert.equal(write.count('check_obsidian_config'), 1);
  assert.equal(write.count('test_obsidian_capture'), 1);
  assert.deepEqual(write.state(), savedBefore, 'Testing must not mutate cfg');
  const firstWrite = write.calls.at(-1);
  assert.deepEqual(firstWrite.args.config, { ...defaults, template: 'preserve', future: { x: 1 }, vaultPath: 'C:\\Draft Only' });
  assert.equal(typeof firstWrite.args.requestId, 'string');
  assert.ok(firstWrite.args.requestId.length > 0);
  assert.equal(firstWrite.args.expectedAbsolutePath, target.absolutePath, 'IPC must pin the confirmed absolute target');
  assert.match(write.writeMessage(), /written/);
  assert.match(write.writeMessage(), /append.*42/);
  assert.ok(write.writeMessage().includes('实际绝对目标：' + firstWrite.args.expectedAbsolutePath));
  assert.equal(write.get('obsidian-write-result').className, 'msg ok');
  write.window.confirm = () => true;
  for (const status of ['alreadyWritten', 'uncertain']) {
    write.handlers.test_obsidian_capture = ({ requestId, expectedAbsolutePath }) => ({ requestId, absolutePath: expectedAbsolutePath, relativePath: 'quotes.md', operation: 'append', bytesWritten: 42, status });
    await write.click('obsidian-test');
    assert.ok(write.writeMessage().includes(status));
    assert.equal(write.get('obsidian-write-result').className, status === 'uncertain' ? 'msg err' : 'msg ok');
  }
  const ids = write.calls.filter(call => call.command === 'test_obsidian_capture').map(call => call.args.requestId);
  assert.equal(new Set(ids).size, ids.length, 'Each explicit test gets a unique requestId');
  assert.equal(write.count('check_obsidian_config'), 3);
  assert.equal(write.count('save_config'), 0);
  write.handlers.test_obsidian_capture = () => { throw Error('write fixture error'); };
  await write.click('obsidian-test');
  assert.match(write.writeMessage(), /write fixture error/);
  assert.match(write.writeMessage(), /不确定/); assertBusy(write, false);
  write.handlers.test_obsidian_capture = () => ({ requestId: 'wrong', absolutePath: target.absolutePath, status: 'written' });
  await write.click('obsidian-test');
  assert.equal(write.get('obsidian-write-result').className, 'msg err');
  assert.match(write.writeMessage(), /回执无效/);

  // A successful status alone is insufficient: path must be absolute and match confirmation exactly.
  for (const status of ['written', 'alreadyWritten', 'uncertain']) {
    for (const absolutePath of [undefined, null, '', 'relative.md', 'C:relative.md', '\\root-relative.md', 'C:\\bad\u0000path']) {
      write.handlers.test_obsidian_capture = ({ requestId }) => ({ requestId, status, absolutePath });
      await write.click('obsidian-test');
      assert.equal(write.get('obsidian-write-result').className, 'msg err');
      assert.match(write.writeMessage(), /缺少有效绝对路径.*不能确认/);
      assert.match(write.writeMessage(), /勿直接重试/);
      assert.doesNotMatch(write.writeMessage(), /测试写入成功|此请求此前已写入/);
    }
    const wrongTarget = 'D:\\Other Vault\\unexpected.md';
    write.handlers.test_obsidian_capture = ({ requestId }) => ({ requestId, status, absolutePath: wrongTarget });
    await write.click('obsidian-test');
    assert.equal(write.get('obsidian-write-result').className, 'msg err');
    assert.match(write.writeMessage(), /目标与确认目标不一致，不能确认/);
    assert.ok(write.writeMessage().includes('原确认目标：' + target.absolutePath));
    assert.ok(write.writeMessage().includes('回执绝对目标：' + wrongTarget));
    assert.doesNotMatch(write.writeMessage(), /测试写入成功|此请求此前已写入/);
  }

  // Block both buttons while checking, discard stale check results, then unlock.
  const race = await harness();
  const pending = deferred();
  race.handlers.check_obsidian_config = () => pending.promise;
  const checking = race.click('obsidian-check');
  assertBusy(race, true);
  await race.run('checkObsidianConfig()');
  await race.run('testObsidianCapture()');
  assert.equal(race.count('check_obsidian_config'), 1);
  race.edit('captureNotePath', 'new.md');
  pending.resolve(clone(target)); await checking;
  assert.equal(race.message(), '', 'Stale check must not be shown'); assertBusy(race, false);
  const preflight = deferred();
  race.handlers.check_obsidian_config = () => preflight.promise;
  race.window.confirm = () => { throw Error('Stale preflight must not confirm'); };
  const testing = race.click('obsidian-test');
  race.edit('vaultPath', 'C:\\Changed');
  preflight.resolve(clone(target)); await testing;
  assert.equal(race.count('test_obsidian_capture'), 0);
  assert.equal(race.message(), '');

  // Issued writes must report every outcome despite draft changes, and survive later edits too.
  for (const outcome of ['written', 'alreadyWritten', 'uncertain', 'exception', 'mismatch', 'invalid']) {
    const active = await harness();
    const inFlight = deferred();
    active.handlers.test_obsidian_capture = async ({ requestId, expectedAbsolutePath, config }) => {
      assert.equal(expectedAbsolutePath, target.absolutePath);
      assert.equal(config.captureNotePath, 'quotes.md', 'Write uses the pre-edit snapshot');
      await inFlight.promise;
      if (outcome === 'exception') throw Error('late write fixture error');
      return {
        requestId, status: ['mismatch', 'invalid'].includes(outcome) ? 'written' : outcome,
        absolutePath: outcome === 'mismatch' ? 'D:\\Unexpected\\target.md' : outcome === 'invalid' ? '' : expectedAbsolutePath,
        relativePath: 'quotes.md', operation: 'append', bytesWritten: 42
      };
    };
    active.window.confirm = () => true;
    const writing = active.click('obsidian-test'); await tick();
    assertBusy(active, true);
    await active.run('testObsidianCapture()'); await active.run('checkObsidianConfig()');
    assert.equal(active.count('test_obsidian_capture'), 1, 'No duplicate in-flight writes');
    active.edit('vaultPath', 'E:\\New Draft');
    active.edit('captureNotePath', 'new-target.md');
    inFlight.resolve(); await writing;
    const receipt = active.writeMessage();
    assert.ok(receipt.includes('原草稿/原目标的操作结果，不代表当前设置已检查。'));
    assert.ok(receipt.includes('原确认目标：' + target.absolutePath));
    assert.equal(active.message(), '', 'Changed draft must not retain old preflight checks');
    assert.doesNotMatch(receipt, /E:\\New Draft|new-target\.md/);
    if (['written', 'alreadyWritten'].includes(outcome)) {
      assert.equal(active.get('obsidian-write-result').className, 'msg ok');
      assert.ok(receipt.includes(outcome));
      assert.ok(receipt.includes('实际绝对目标：' + target.absolutePath));
    } else {
      assert.equal(active.get('obsidian-write-result').className, 'msg err');
      assert.match(receipt, /勿直接重试/);
      assert.doesNotMatch(receipt, /测试写入成功|此请求此前已写入/);
      if (outcome === 'uncertain') assert.match(receipt, /uncertain/);
      if (outcome === 'exception') assert.match(receipt, /late write fixture error/);
      if (outcome === 'mismatch') assert.match(receipt, /目标与确认目标不一致，不能确认/);
      if (outcome === 'invalid') assert.match(receipt, /缺少有效绝对路径/);
    }
    active.edit('includeTimestamp', false);
    assert.equal(active.writeMessage(), receipt, 'Further edits cannot erase write receipts');
    assert.equal(active.count('test_obsidian_capture'), 1, 'Never auto-retry an uncertain or failed write');
    assert.equal(active.count('save_config'), 0);
    assertBusy(active, false);
  }

  // Explicit migration: inspect is read-only, cancellation writes nothing, apply replaces
  // settings only after confirmation and reports the automatic backup.
  const summary = {
    sourcePath:'C:\\Old Package\\data\\Select2AI\\config.json', sourceKind:'portable', bytes:2048, modifiedMs:1700000000000,
    providers:[{id:'p',name:'旧提供商',baseUrl:'https://old.example/v1',model:'old-model',hasKey:true}],
    actionCount:2, enabledActions:1, profileCount:3, mcpCount:1, obsidianEnabled:true
  };
  const migration = await harness();
  migration.handlers.config_migration_hint = () => ({ currentConfigPath:'C:\\Current\\config.json', currentExists:true, normalConfigPath:'C:\\Normal\\Select2AI\\config.json', normalSummary:summary });
  await migration.run('loadStorage()'); await tick();
  assert.equal(migration.get('migration-hint').hidden, false);
  assert.match(migration.get('migration-hint-text').textContent, /1 个 AI 端点、2 个动作、3 个 Profile/);
  migration.handlers.choose_config_folder = () => 'C:\\Old Package';
  await migration.click('migration-choose');
  assert.equal(migration.get('migration-folder').value, 'C:\\Old Package');
  migration.handlers.inspect_config_import = ({ folder }) => {
    assert.equal(folder, 'C:\\Old Package');
    return clone(summary);
  };
  await migration.click('migration-check'); await tick();
  assert.equal(migration.get('migration-apply').disabled, false);
  assert.equal(migration.get('migration-summary').hidden, false);
  assert.match(migration.get('migration-summary').textContent, /旧提供商/);
  assert.match(migration.get('migration-summary').textContent, /已配置密钥/);
  assert.doesNotMatch(migration.get('migration-summary').textContent, /secret-key-value/);
  migration.window.confirm = text => { migration.confirmations.push(text); return false; };
  await migration.click('migration-apply');
  assert.equal(migration.count('import_config'), 0, 'Cancelled migration writes nothing');
  assert.match(migration.confirmations[0], /备份.*替换/);
  assert.match(migration.confirmations[0], /重启后生效/);
  migration.window.confirm = () => true;
  migration.handlers.config_migration_hint = () => ({ currentConfigPath:'C:\\Current\\config.json', currentExists:true, normalConfigPath:'C:\\Normal\\Select2AI\\config.json', normalSummary:null });
  migration.handlers.import_config = ({ folder }) => {
    assert.equal(folder, 'C:\\Old Package');
    return { summary:clone(summary), backupPath:'C:\\Current\\config.backup-1.json', config:{...clone(migration.state()), promptProfiles:[{id:'imported',name:'导入的 Profile'}]} };
  };
  await migration.click('migration-apply'); await tick();
  assert.equal(migration.count('import_config'), 1);
  assert.equal(migration.state().promptProfiles[0].id, 'imported');
  assert.equal(migration.state().promptProfiles[0].name, '导入的 Profile');
  assert.match(migration.get('migration-result').textContent, /已导入：端点 1/);
  assert.match(migration.get('migration-result').textContent, /重启后生效/);
  assert.match(migration.get('migration-result').textContent, /config.backup-1.json/);
  assert.equal(migration.get('migration-apply').disabled, true, 'A second import needs a fresh inspection');
  migration.get('migration-folder').value = 'C:\\Changed Later';
  await migration.click('migration-apply');
  assert.equal(migration.count('import_config'), 1, 'Changed folder cannot reuse old inspection');
  const migrationFailure = await harness();
  migrationFailure.handlers.choose_config_folder = () => { throw Error('picker fixture error'); };
  await migrationFailure.click('migration-choose');
  assert.match(migrationFailure.get('migration-result').textContent, /picker fixture error/);
  migrationFailure.handlers.inspect_config_import = () => { throw Error('inspect fixture error'); };
  migrationFailure.get('migration-folder').value = 'C:\\Broken';
  await migrationFailure.click('migration-check');
  assert.match(migrationFailure.get('migration-result').textContent, /inspect fixture error/);
  assert.equal(migrationFailure.get('migration-apply').disabled, true);

  const failure = await harness();
  failure.handlers.check_obsidian_config = () => { throw Error('check fixture error'); };
  await failure.click('obsidian-check');
  assert.match(failure.message(), /check fixture error/); assertBusy(failure, false);
  await failure.click('obsidian-test');
  assert.match(failure.message(), /未写入文件/);
  assert.equal(failure.count('test_obsidian_capture'), 0);
  assert.equal(failure.confirmations.length, 0);
  failure.handlers.check_obsidian_config = () => ({ ...target, absolutePath: '' });
  await failure.click('obsidian-test');
  assert.equal(failure.count('test_obsidian_capture'), 0, 'No test without resolved absolute target');
  assert.equal(failure.confirmations.length, 0);

  // Phase 2 is opt-in and its dedicated card cannot expose AI controls.
  const existing = {id:'ai', name:'Existing', enabled:true, prompt:'Keep {{text}}'};
  const local = await harness(null, false, {actionItems:[existing]});
  const original = local.state().actionItems;
  await local.click('obsidian-add-action');
  assert.deepEqual(local.state().actionItems[0], original[0], 'Never convert existing AI actions');
  const added = local.state().actionItems[1];
  assert.deepEqual(added, {id:added.id, enabled:true, isBuiltIn:false, name:'摘录到 Obsidian', obsidianCapture:{}});
  assert.equal(local.count('save_config'), 0,'Adding waits for debounced autosave');
  await local.flushAutoSave();
  assert.equal(local.count('save_config'), 1,'Adding an Obsidian action schedules an automatic save');
  assert.deepEqual(local.calls.find(call=>call.command==='save_config').args.config.actionItems[1],added);
  const card = local.get('actions').lastElementChild;
  assert.equal(card.open, true);
  const controls = card.querySelectorAll('*');
  assert.equal(controls.filter(c => c.tagName === 'TEXTAREA').length, 0);
  assert.deepEqual(controls.filter(c => c.tagName === 'SELECT').map(c => c.dataset.field), ['obsidian-mode','obsidian-format','obsidian-createIfMissing']);
  assert.ok(controls.some(c => c.textContent.includes('本地动作')));
  for (const name of ['上移','下移','删除动作']) {
    const button = controls.find(c => c.tagName === 'BUTTON' && c.getAttribute('aria-label') === name);
    assert.ok(button, 'Accessible action control: '+name);
    assert.equal(button.title, name); assert.match(button.innerHTML, /<svg\b[^>]*aria-hidden="true"/);
  }
  const pathField = controls.find(c => c.dataset.field === 'obsidian-notePath');
  pathField.value = '摘录/研究.md'; pathField.oninput();
  assert.equal(local.state().actionItems[1].obsidianCapture.notePath, pathField.value);
  pathField.value = ' '; pathField.oninput();
  assert.equal(Object.hasOwn(local.state().actionItems[1].obsidianCapture, 'notePath'), false);
  for (const [key, value, expected] of [['format','plain','plain'], ['createIfMissing','false',false]]) {
    const field = controls.find(c => c.dataset.field === 'obsidian-'+key);
    field.value = value; field.onchange(); assert.equal(local.state().actionItems[1].obsidianCapture[key], expected);
    field.value = ''; field.onchange(); assert.equal(Object.hasOwn(local.state().actionItems[1].obsidianCapture, key), false);
  }
  await local.run('save()');
  assert.deepEqual(local.saved().actionItems[1], added);
  for (const key of ['prompt','searchEngine','freeform','pi','opencode','cli','mcpAnswer','mcpRetrieval','mcpServerIds']) {
    local.run('cfg.actionItems[1]['+JSON.stringify(key)+'] = '+(key === 'mcpServerIds' ? '["mcp"]' : key === 'freeform' ? 'false' : '"conflict"'));
    const before = local.count('save_config'); await local.run('save()');
    assert.equal(local.count('save_config'), before, key+' conflict rejected');
    local.run('delete cfg.actionItems[1]['+JSON.stringify(key)+']');
  }
  local.run('cfg.actionItems[1].obsidianCapture.notePath = ""');
  const beforeInvalid = local.count('save_config'); await local.run('save()');
  assert.equal(local.count('save_config'), beforeInvalid);
  assert.match(local.get('msg').textContent, /删除字段表示继承/);

  // Explicit opt-in only; render/load/save never promote a legacy capture.
  const provider = {id:'p1',name:'测试提供商',baseUrl:'https://ai.example.test/v1',model:'fixture-model'};
  const templates = await harness(null, false, {aiProviders:[provider], defaultProviderId:'p1', actionItems:[added]});
  const fields = () => templates.get('actions').querySelectorAll('*');
  const field = name => fields().find(c => c.dataset.field === 'obsidian-'+name);
  const change = (name, value) => { const el = field(name); el.value = value; el.onchange(); };
  const editTemplate = value => { const el = field('ai-template'); el.value = value; el.oninput(); };
  const savedCapture = () => templates.calls.filter(c => c.command === 'save_config').at(-1).args.config.actionItems[0].obsidianCapture;
  assert.equal(field('mode').value, 'local');
  assert.equal(field('ai-template'), undefined);
  assert.doesNotMatch(panel, /引用/);
    assert.doesNotMatch(templates.run('renderObsidianAction.toString() + renderObsidianAi.toString()'), /引用/);
  assert.match(panel, /<option value="quote">Callout 卡片（原文）<\/option>/);
  assert.match(panel, /<option value="plain">仅原文（纯文本）<\/option>/);
  assert.deepEqual(field('format').children.map(c => [c.value,c.textContent]), [['','继承全局'],['quote','原文卡片（callout）'],['plain','仅原文（纯文本）']]);
  assert.equal(field('collapsed').checked, false, 'Cards default to expanded without changing legacy config');
  await templates.run('save()'); assert.deepEqual(savedCapture(), {});
  change('mode', 'ai');
  assert.equal(field('mode').value, 'ai');
    assert.equal(field('format'), undefined, 'AI always uses Callout, not the legacy format override');
    assert.ok(field('createIfMissing'), 'AI retains path creation policy');
    assert.ok(field('notePath'), 'AI retains target path');
  assert.equal(field('ai-providerId').value, '');
  assert.deepEqual(field('ai-providerId').children.map(c => c.value), ['', 'p1']);
  assert.match(field('ai-template').value, /60个汉字/);
  assert.match(field('ai-template').value, /{{text}}/);
  assert.equal(field('ai-templateFormat'), undefined, 'No output format selector');
  assert.doesNotMatch(html, /templateFormat|JSON 模板|JSON 摘要/);
  const guidance = fields().map(c => c.textContent).join('\n');
  for (const slot of ['{{text}}','{{title}}','{{url}}','{{source}}','{{timestamp}}']) assert.ok(guidance.includes(slot), slot);
  assert.match(guidance, /其他 {{指令}}.*AI/); assert.match(guidance, /1–32/); assert.match(guidance, /一次请求/);
  assert.match(guidance, /不发送 (?:Vault|vault) 内容/);
  change('ai-providerId', 'p1');
  await templates.run('save()');
  assert.equal(savedCapture().ai.providerId, 'p1');
  const markdownAi = clone(savedCapture().ai);
  const roundtrip = await harness(null, false, {aiProviders:[provider],actionItems:[{...added,obsidianCapture:{ai:markdownAi}}]});
  await roundtrip.run('save()');
  assert.deepEqual(roundtrip.saved().actionItems[0].obsidianCapture.ai, markdownAi);
  const presetTemplates = new Set();
  for (const [title, expected] of [['摘要＋原文', /不超过60个汉字/], ['要点＋原文', /Markdown 列表/], ['翻译＋原文', /美式英语/]]) {
    fields().find(c => c.textContent === '预设：'+title).onclick();
    const template = field('ai-template').value;
    presetTemplates.add(template);
    assert.match(template, /^### /); assert.match(template, expected);
    assert.match(template, /\n\n### 原文\n\n{{text}}$/);
    assert.doesNotMatch(template, /> \[!note\]|{{title}}|{{url}}|{{timestamp}}|拟.*标题/, 'No outer card, automatic footer or AI title in presets');
    await templates.run('save()');
    assert.equal(savedCapture().ai.template, template, 'Each preset persists the exact body');
    assert.deepEqual(Object.keys(savedCapture().ai).sort(), ['providerId','template']);
    const reloaded = await harness(null, false, {aiProviders:[provider], actionItems:[{...added,obsidianCapture:savedCapture()}]});
    assert.equal(reloaded.get('actions').querySelectorAll('*').find(c => c.dataset.field === 'obsidian-ai-template').value, template);
  }
  assert.equal(presetTemplates.size, 3);
  assert.match(guidance, /(?:无需写|不要写) > \[!note\]/);
  assert.match(guidance, /来源页脚自动添加/);
  assert.match(guidance, /所选文字和模板指令至所选提供商/);
  assert.match(guidance, /来源信息在本地填入/);
  const rejects = async (template, pattern) => {
    editTemplate(template);
    const before = templates.count('save_config'); await templates.run('save()');
    assert.equal(templates.count('save_config'), before, 'Must reject '+template.slice(0,80));
    assert.match(templates.get('msg').textContent, pattern);
  };
  for (const value of ['', ' \n\t']) await rejects(value, /非空字符串/);
  for (const value of ['{{摘要', '{{摘要 {{text}} }}', '{{摘要}} }}', '{{ }}']) await rejects(value, /闭合或嵌套|不能为空/);
  await rejects('{{text}}{{title}}{{url}}{{source}}{{timestamp}}', /1–32/);
  await rejects('{{摘要}}'.repeat(33), /1–32/);
  await rejects('中'.repeat(10923)+'{{摘要}}', /32768 字节/);
  const boundary = '{{摘要}}' + 'a'.repeat(32768 - Buffer.byteLength('{{摘要}}'));
  editTemplate(boundary);
  await templates.run('save()'); assert.equal(savedCapture().ai.template, boundary);
  await rejects(boundary+'a', /32768 字节/);
  editTemplate('{{摘要}}'.repeat(32)); await templates.run('save()');
  assert.equal(savedCapture().ai.template, '{{摘要}}'.repeat(32));
  const literalBody = '# 自定义正文\n\n{{摘要}}\n\n{{text}}\n{{title}} {{url}} {{source}} {{timestamp}}';
  editTemplate(literalBody); await templates.run('save()');
  assert.equal(savedCapture().ai.template, literalBody, 'Preserve user body verbatim; substitutions belong to backend');
  change('ai-providerId', ''); await templates.run('save()');
  assert.equal(Object.hasOwn(savedCapture().ai, 'providerId'), false, 'Default provider inherits by omission');
  field('collapsed').checked = true; field('collapsed').onchange(); await templates.run('save()');
  assert.equal(savedCapture().collapsed, true);
  const foldedRoundtrip = await harness(null, false, {actionItems:[{...added,obsidianCapture:{collapsed:true}}]});
  assert.equal(foldedRoundtrip.get('actions').querySelectorAll('*').find(c => c.dataset.field === 'obsidian-collapsed').checked, true);
  field('collapsed').checked = false; field('collapsed').onchange(); await templates.run('save()');
  assert.equal(savedCapture().collapsed, false);
  templates.run('cfg.actionItems[0].obsidianCapture.collapsed = "false"');
  const beforeBadFold = templates.count('save_config'); await templates.run('save()');
  assert.equal(templates.count('save_config'), beforeBadFold);
  assert.match(templates.get('msg').textContent, /collapsed.*布尔值/);
  templates.run('delete cfg.actionItems[0].obsidianCapture.collapsed');
  templates.run('cfg.actionItems[0].obsidianCapture.ai.providerId = "missing"');
  const beforeMissingProvider = templates.count('save_config'); await templates.run('save()');
  assert.equal(templates.count('save_config'), beforeMissingProvider);
  assert.match(templates.get('msg').textContent, /提供商不存在/);
  change('mode', 'local'); await templates.run('save()'); assert.deepEqual(savedCapture(), {});
  assert.ok(field('format'), 'Local mode restores format choices');
  const minimalAi = await harness(null, false, {actionItems:[{...added,obsidianCapture:{ai:{template:'{{摘要}}'}}}]});
  await minimalAi.run('save()');
  assert.deepEqual(minimalAi.saved().actionItems[0].obsidianCapture.ai, {template:'{{摘要}}'});
  const titleField = minimalAi.get('actions').querySelectorAll('*').find(c=>c.dataset.field==='obsidian-ai-titleTemplate');
  titleField.value='{{A succinct title for the following content}}';titleField.oninput();
  minimalAi.run('cfg.actionItems[0].obsidianCapture.ai.template="{{text}}"');
  await minimalAi.run('save()');
  assert.equal(minimalAi.saved().actionItems[0].obsidianCapture.ai.titleTemplate,'{{A succinct title for the following content}}');
  minimalAi.run('delete cfg.actionItems[0].obsidianCapture.ai.titleTemplate');
  for (const bad of [[], 'invalid', {}, {template:42}, {template:'{{摘要}}',providerId:''}, {template:'{{摘要}}',providerId:42}]) {
    minimalAi.run('cfg.actionItems[0].obsidianCapture.ai = '+JSON.stringify(bad));
    const before = minimalAi.count('save_config'); await minimalAi.run('save()');
    assert.equal(minimalAi.count('save_config'), before, 'Reject invalid AI schema');
  }

  const profiles = await harness(null, false, {actionItems:[{...added,id:'old-local'},{...added,id:'new-local'}], promptProfiles:[{id:'p',name:'Profile',actionIds:['old-local']}]});
  const boxes = () => profiles.get('profiles').querySelectorAll('*').filter(c => c.dataset.action);
  assert.deepEqual(boxes().map(c => c.dataset.action), ['old-local'], 'New local associations are filtered out');
  assert.equal(boxes()[0].checked, true); assert.equal(boxes()[0].disabled, false);
  assert.ok(profiles.get('profiles').querySelectorAll('*').some(c => c.textContent.includes('仅支持划词')));
  boxes()[0].checked = false; boxes()[0].onchange();
  assert.deepEqual(profiles.state().promptProfiles[0].actionIds, []);
  assert.equal(boxes().length, 0);

  // Screenshot defaults must not materialize missing/null legacy data or strip opaque fields.
  for (const extra of [{}, {screenshot:null}, {screenshot:{enabled:false, actionId:'gone', providerId:'retired', opaque:{freeformPromptBackup:'keep'}}}]) {
    const shot = await harness(null, true, extra);
    await shot.run('save()');
    const saved = shot.calls.find(c => c.command === 'save_config').args.config;
    assert.equal(Object.hasOwn(saved, 'screenshot'), Object.hasOwn(extra, 'screenshot'));
    if (Object.hasOwn(extra, 'screenshot')) assert.deepEqual(saved.screenshot, extra.screenshot);
    if (extra.screenshot) {
      assert.match(shot.get('screenshot-actionId').children.at(-1).textContent, /不可用/);
      assert.match(shot.get('screenshot-providerId').children.at(-1).textContent, /不可用/);
    }
  }
  const shot = await harness(null, true, {actionItems:[{id:'capture',name:'Capture',enabled:true,obsidianCapture:{}},{id:'disabled',enabled:false,obsidianCapture:{}},{id:'ordinary',enabled:true,prompt:'hi'}]});
  assert.deepEqual(shot.get('screenshot-actionId').children.map(c => c.value), ['', 'capture', 'ordinary'], 'Independent OCR accepts enabled ordinary actions as well as Obsidian actions');
  const shotEdit = (key,value) => {
    const field = shot.get('screenshot-'+key);
    if (typeof value === 'boolean') { field.checked=value; field.onchange(); }
    else { field.value=value; (field.onchange || field.oninput)(); }
  };
  shotEdit('enabled',true); shot.run('renderShortcuts()');
  const screenshotHotkey = shot.get('screenshot-hotkey');
  assert.equal(screenshotHotkey.readOnly, true, 'Screenshot uses the shared key recorder');
  await screenshotHotkey.focus();
  screenshotHotkey.onkeydown({key:'O',code:'KeyO',altKey:true,shiftKey:true,ctrlKey:false,metaKey:false,preventDefault(){},stopPropagation(){}});
  shotEdit('language','eng');
  shotEdit('actionId','capture'); shotEdit('providerId',''); shotEdit('previewBeforeSave',true);
  await shot.run('save()');
  const shotSaved = shot.calls.find(c => c.command === 'save_config').args.config.screenshot;
  assert.deepEqual(shotSaved,{enabled:true,hotkey:'Alt+Shift+O',language:'eng',actionId:'capture',providerId:null,previewBeforeSave:true,allowImageUpload:false});
  const screenshotRoundtrip = await harness(null,true,{screenshot:shotSaved});
  assert.equal(screenshotRoundtrip.get('screenshot-hotkey').value,'Alt+Shift+O');
  assert.equal(screenshotRoundtrip.get('screenshot-previewBeforeSave').checked,true);
  shot.handlers.start_screenshot = () => ({taskId:'saved-task',state:'selecting'});
  shot.handlers.screenshot_show = () => null;
  await shot.click('screenshot-start'); await shot.click('screenshot-reopen');
  assert.equal(shot.calls.find(c => c.command === 'start_screenshot').args,undefined,'Start must use backend saved settings, never send draft');
  assert.equal(shot.count('screenshot_show'),1);
  shotEdit('mode','vision');
  assert.equal(shot.get('screenshot-language').disabled,true);
  assert.equal(shot.get('screenshot-allowImageUpload').disabled,false);
  shotEdit('allowImageUpload',true);
  shotEdit('visionAdapter','qwenOcr');
  assert.equal(shot.get('screenshot-allowImageUpload').checked,false,'Adapter changes reset image-upload permission');
  shotEdit('allowImageUpload',true);
  shotEdit('providerId','new-endpoint');
  assert.equal(shot.get('screenshot-allowImageUpload').checked,false,'Endpoint selection changes reset image-upload permission');
  shotEdit('mode','local');
  assert.equal(shot.get('screenshot-providerId').disabled,true);
  assert.equal(shot.get('screenshot-allowImageUpload').disabled,true);

  fs.writeFileSync(reportPath, JSON.stringify({passed:true,scope:'Mock IPC/DOM; real built Pro scripts and module guards',outputDirectory,buildMetadata}, null, 2)+'\n');
  console.log('Evidence: '+reportPath);
  console.log('PASS: AI explicit opt-in, provider/body template roundtrip, preset persistence, automatic Callout/footer guidance, folding boolean validation, UTF-8 byte/slot limits and malformed slots; Phase-2 opt-in dedicated local cards, overrides/inheritance, conflict validation, legacy Profile unlinking; Obsidian tab/keyboard, defaults/save, migration, checks, pinned confirmed draft writes, absolute receipt path validation, target mismatch rejection, all in-flight outcomes retained across edits, no auto-retry, cancellation/errors, narrow-screen CSS and accessible labels. Mock IPC only; no real UI or config writes.');
})().catch(error => { console.error(error); process.exitCode = 1; });
