'use strict';
// Frontend store/build regression checks only: fake IPC is NOT backend security evidence.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {build, coreFiles, defaultOverlay} = require('../scripts/build.cjs');

const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
if (args.length > 1 || args.some(arg => !['--core-only', '--pro'].includes(arg))) {
  throw Error('Usage: node tests/test-modules-ui.cjs [--core-only | --pro]');
}
const overlayPath = path.resolve(process.env.CORE_PRO_FRONTEND_OVERLAY || defaultOverlay);
const coreOnly = args[0] === '--core-only' || (args.length === 0 && !fs.existsSync(overlayPath));
if (!coreOnly && !fs.existsSync(overlayPath)) {
  throw Error('--pro requires the private frontend overlay: ' + overlayPath);
}
const editions = coreOnly ? ['core'] : ['core', 'pro'];
if (coreOnly) {
  console.log(args.length === 0
    ? 'Private frontend overlay not found; selecting core-only. Pro build/store checks will NOT run.'
    : 'Core-only requested. Pro build/store checks will NOT run.');
}
const scratch = path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT || path.join(root, '.amp', 'in'));
fs.mkdirSync(scratch, {recursive:true});
const temp = fs.mkdtempSync(path.join(scratch, 'modules-ui-'));
const ids = ['mcp', 'local-agents', 'hermes', 'obsidian', 'ocr'];
const artifactDirectory = path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR || temp);
fs.mkdirSync(artifactDirectory,{recursive:true});
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const plain = value => JSON.parse(JSON.stringify(value));
const buildsForHarness = {};
let activeHarnessEdition = 'core';
let checks = 0;
async function check(label, fn) {
  await fn();
  checks++;
  console.log('PASS ' + label);
}
function snapshot(revision = 1, edition = 'pro', enabled = ids) {
  const moduleIds = edition === 'core' ? ['mcp'] : ids;
  return {revision, edition, development:false, license:{state:edition === 'core' ? 'not-applicable' : 'valid'}, modules:moduleIds.map(id => ({
    id, name:id, available:true, entitled:true, enabled:id === 'mcp' || enabled.includes(id), active:id === 'mcp' || enabled.includes(id),
  }))};
}
function harness(source, options = {}) {
  const calls = [], listeners = new Map(), errors = [];
  const api = {
    core:{invoke:async (command, args) => {
      calls.push({command, args});
      if (command === 'get_modules') return options.get ? options.get() : snapshot();
      return options.invoke ? options.invoke(command, args) : {ok:true};
    }},
    event:{listen:async (name, callback) => {
      listeners.set(name, callback);
      if (options.listen) await options.listen(name, callback);
      return () => listeners.delete(name);
    }},
  };
  const window = options.parent ? {parent:{}} : {};
  const context = vm.createContext({window, setTimeout, clearTimeout, console:{error:e => errors.push(e)}});
  window.navigator={language:'zh-CN'};
  vm.runInContext(fs.readFileSync(path.join(buildsForHarness.core,'i18n.js'),'utf8'),context,{filename:'built/i18n.js'});
  context.I18n=window.I18n;
  vm.runInContext(fs.readFileSync(path.join(buildsForHarness.core,'i18n-messages.js'),'utf8'),context,{filename:'built/i18n-messages.js'});
  // No document is mounted yet: initialize browser locale without starting native IPC.
  window.I18n.refresh();
  if(options.parent)window.parent.__TAURI__=api;else window.__TAURI__=api;
  const registry = fs.readFileSync(path.join(buildsForHarness.core,'extension-registry.js'),'utf8');
  vm.runInContext(registry,context,{filename:'built/extension-registry.js'});
  context.Extensions = window.Extensions;
  vm.runInContext(source, context, {filename:'built/modules.js'});
  context.Modules = window.Modules;
  if (buildsForHarness.pro && source === fs.readFileSync(path.join(buildsForHarness.pro,'modules.js'),'utf8') && activeHarnessEdition === 'pro')
    vm.runInContext(fs.readFileSync(path.join(buildsForHarness.pro,'pro-modules.js'),'utf8'),context,{filename:'built/pro-modules.js'});
  context.ProModules = window.ProModules;
  return {store:window.Modules, pro:window.ProModules, context, calls, errors,
    emit:value => {
      assert.ok(listeners.has('modules-changed'), 'must subscribe before accepting events');
      listeners.get('modules-changed')({payload:value});
    },
  };
}
function assertBlocked(store, value) {
  assert.equal(store.permits(value), false);
  assert.throws(() => store.require(value), /能力/);
}
function verifyBuild(edition, directory, returned) {
  const metadata = JSON.parse(fs.readFileSync(path.join(directory, 'build-variant.json'), 'utf8'));
  assert.deepEqual(metadata, returned, 'inspect metadata actually written to output');
  assert.equal(metadata.schemaVersion, 1);
  assert.equal(metadata.edition, edition);
  assert.equal(metadata.productName, edition === 'core' ? 's2ai' : 'Hupomnema');
  assert.deepEqual(metadata.features, edition === 'core' ? [] : ['pro']);
  const assets = fs.readdirSync(directory).filter(file => file !== 'build-variant.json' && fs.statSync(path.join(directory,file)).isFile()).sort().map(file => ({
    path:file, sha256:sha256(fs.readFileSync(path.join(directory, file))),
  }));
  assert.deepEqual(metadata.assets, assets, 'metadata hashes cover the exact on-disk asset set');
  assert.equal(metadata.assetsSha256, sha256(JSON.stringify(assets)));
  let inlineScripts = 0;
  for (const asset of assets) {
    const text = fs.readFileSync(path.join(directory, asset.path), 'utf8');
    assert.doesNotMatch(text, /@(?:end-)?pro-slot|#if pro|#else|#endif/, asset.path + ' has no unresolved slots');
    assert.doesNotMatch(text, /__PRODUCT_NAME__/, 'brand resolved in '+asset.path);
    if (asset.path.endsWith('.html')) assert.match(text, new RegExp('<title(?: data-i18n="[\\w.-]+")?>'+metadata.productName+'(?: · [^<]+)?</title>'));
    if (asset.path.endsWith('.html')) inlineScripts += [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].filter(m => m[1].trim()).length;
  }
  assert.ok(inlineScripts > 0, 'build() syntax validation covers nonempty inline scripts');
  return {metadata, inlineScripts};
}

(async () => {
  const builds = {};
  await check((coreOnly ? 'core build' : 'core/pro private-overlay builds') + ', actual edition and asset hashes, resolved slots and inline syntax', () => {
    for (const edition of editions) {
      const directory = path.join(temp, edition);
      // build() validates every built JS file and every nonempty inline script with existing esbuild.
      const metadata = build({edition, output:directory, overlayPath, quiet:true});
      builds[edition] = {directory, ...verifyBuild(edition, directory, metadata)};
      buildsForHarness[edition]=directory;
    }
    const coreAssets = builds.core.metadata.assets.map(asset => asset.path);
    const proAssets = builds.pro?.metadata.assets.map(asset => asset.path);
    assert.deepEqual(coreAssets, [...coreFiles, ...(coreAssets.includes('katex.min.css') ? ['katex.min.css'] : [])].sort());
    assert.equal(coreAssets.includes('screenshot.html'), false);
    if (!coreOnly) assert.equal(proAssets.includes('screenshot.html'), true);
    const read = (edition, file) => fs.readFileSync(path.join(builds[edition].directory, file), 'utf8');
    const coreText = coreAssets.map(file => read('core', file)).join('\n');
    for (const token of ['start_screenshot', 'screenshot_save', 'bot_send', 'create_bot', 'list_opencode_mcp',
      'set_module_enabled', 'import_module_license', 'async function botSend', 'function saveToOb',
      '签名许可证', '导入许可证', '存到 Obsidian', 'module-license-import', 'screenshot-start',
      'tab-modules', 'panel-modules', 'modules-summary', 'modules-list', 'renderModules', 'reasonText', 'ProModules', 'license-expired']) {
      assert.equal(coreText.includes(token), false, 'core excludes private handler/UI: ' + token);
      if (!coreOnly) {
        const proText = proAssets.map(file => read('pro', file)).join('\n');
        assert.equal(proText.includes(token), true, 'pro includes private handler/UI: ' + token);
      }
    }
    if (!coreOnly) assert.match(read('pro', 'screenshot.html'), /<script\b/);
  });

  for (const edition of editions) {
    activeHarnessEdition=edition;
    const source = fs.readFileSync(path.join(builds[edition].directory, 'modules.js'), 'utf8');
    await check(edition + ': uninitialized fail closed, explicit ready and parent TAURI lookup', async () => {
      const h = harness(source, {parent:true, get:() => snapshot(1, edition)});
      assert.equal(h.store.snapshot, null);
      assert.deepEqual(plain(h.store.ids), []);
      for (const id of ids) assert.equal(h.store.active(id), false);
      assertBlocked(h.store, {});
      assertBlocked(h.store, {cli:{}});
      assert.equal(h.calls.length, 0, 'gating never invents IPC or lazy initialization');
      await Promise.all([h.store.ready(), h.store.ready()]);
      assert.equal(h.calls.filter(c => c.command === 'get_modules').length, 1);
      assert.equal(h.store.permits({}), true, 'ordinary API work has no module requirement');
      assert.equal(h.store.require(null), null);
      assert.equal(typeof h.pro?.setEnabled, edition === 'pro' ? 'function' : 'undefined');
      assert.equal(typeof h.pro?.importLicense, edition === 'pro' ? 'function' : 'undefined');
      assert.deepEqual(plain(h.store.ids), edition === 'core' ? ['mcp'] : ids);
    });
    await check(edition + ': subscribe before fetch, stale event/fetch revision discarded and immutable subscriptions', async () => {
      let resolveInitial;
      const initial = new Promise(resolve => { resolveInitial = resolve; });
      const h = harness(source, {get:() => initial, listen:(_name, callback) => callback({payload:snapshot(7, edition)})});
      const seen = [];
      const unsubscribe = h.store.subscribe(value => seen.push(value.revision));
      const ready = h.store.ready();
      await Promise.resolve();
      resolveInitial(snapshot(2, edition, []));
      await ready;
      assert.equal(h.store.snapshot.revision, 7, 'older initial response cannot undo an event');
      assert.deepEqual(seen, [7]);
      h.emit(snapshot(6, edition, []));
      assert.deepEqual(seen, [7], 'stale events do not notify');
      h.emit(snapshot(8, edition, []));
      assert.deepEqual(seen, [7, 8]);
      const immediate = [];
      const unsubscribeImmediate = h.store.subscribe(value => immediate.push(value.revision));
      assert.deepEqual(immediate, [8]);
      unsubscribe(); unsubscribeImmediate();
      h.emit(snapshot(9, edition));
      assert.deepEqual(seen, [7, 8]);
      assert.deepEqual(immediate, [8]);
      for (const value of [h.store, h.store.ids, h.store.snapshot, h.store.snapshot.modules, h.store.snapshot.modules[0], h.store.snapshot.license]) {
        assert.equal(Object.isFrozen(value), true);
      }
    });
    await check(edition + ': four module requirements, nested profiles and OpenCode native MCP isolation', async () => {
      const h = harness(source, {get:() => snapshot(1, edition)});
      await h.store.ready();
      const cases = [
        [{pi:{}}, ['local-agents']], [{cli:{}}, ['local-agents']], [{opencode:{mcpServers:['native-only']}}, ['local-agents']],
        [{opencode:{mcpServerIds:['native-only'], tools:true}}, ['local-agents']],
        [{mcpAnswer:{}}, []], [{mcpRetrieval:{}}, []], [{retrieval:{}}, []], [{mcpServerIds:['app-mcp']}, []],
        [{obsidianCapture:false}, ['obsidian']], [{obsidianCapture:{}}, ['obsidian']],
        [{botId:'bot'}, ['hermes']], [{backend:'hermes'}, ['hermes']],
        [{profile:{cli:{}, mcpServerIds:['app-mcp'], obsidianCapture:{}, botId:'bot'}}, ['local-agents', 'obsidian', 'hermes']],
        [{}, []], [null, []], [{mcpServerIds:[], obsidianCapture:null}, []],
      ];
      for (const [value, expected] of cases) {
        assert.deepEqual(plain(h.store.requirements(value)).sort(), [...expected].sort());
        assert.equal(h.store.permits(value), edition === 'pro' || expected.length === 0);
        if (edition === 'core' && expected.length) assertBlocked(h.store, value);
        else assert.equal(h.store.require(value), value);
      }
      h.emit(snapshot(2, edition, ['local-agents']));
      const native = {opencode:{mcpServers:['native-only'], tools:true}};
      assert.equal(h.store.permits(native), edition === 'pro', 'native OpenCode MCP does not require application MCP');
      assert.equal(h.store.permits({...native, mcpServerIds:['application-server']}), edition === 'pro');
      assertBlocked(h.store, {unknown:'mcp', profile:{botId:'bot'}});
    });
    await check(edition + ': generic snapshot flags are authoritative without MCP or edition overrides', async () => {
      const h = harness(source, {get:() => snapshot(1, edition)});
      await h.store.ready();
      let revision = 2;
      for (const id of edition === 'core' ? ['mcp'] : ids) {
        for (const flag of ['available', 'entitled', 'enabled', 'active']) {
          const value = snapshot(revision++, edition);
          value.modules.find(row => row.id === id)[flag] = false;
          h.emit(value);
          assert.equal(h.store.active(id), false, id + '/' + flag);
        }
      }
      const missing = snapshot(revision++, edition);
      missing.modules = [];
      h.emit(missing);
      for (const id of ids) assert.equal(h.store.active(id), false, 'absent capability stays unavailable, including MCP');
      const generic = snapshot(revision++, edition);
      generic.modules = [{id:'extra-capability',available:true,entitled:true,enabled:true,active:true}];
      h.emit(generic);
      assert.equal(h.store.active('extra-capability'), true, 'no hardcoded frontend module catalog');
      assert.equal(h.store.active('mcp'), false);
      assertBlocked(h.store, {cli:{}});
    });
    await check(edition + ': invalid event and initial IPC/listen failures refuse execution', async () => {
      const h = harness(source);
      await h.store.ready();
      let notifications = 0;
      h.store.subscribe(() => { notifications++; });
      h.emit({revision:'invalid', edition, modules:[]});
      assert.equal(notifications, 2, 'error state notifies existing subscribers');
      assertBlocked(h.store, {});
      assertBlocked(h.store, {cli:{}});
      for (const id of ids) assert.equal(h.store.active(id), false);
      h.emit(snapshot(2, edition));
      assert.equal(h.store.permits({}), true, 'valid authoritative event recovers the store');
      for (const options of [
        {get:() => { throw Error('fixture IPC failure'); }},
        {listen:() => { throw Error('fixture listen failure'); }},
        {get:() => ({revision:-1, edition, modules:[]})},
        {get:() => ({revision:1, edition:'unknown', modules:[]})},
        {get:() => ({revision:1, edition, modules:null})},
      ]) {
        const broken = harness(source, options);
        await assert.rejects(broken.store.ready());
        assertBlocked(broken.store, {});
        const count = broken.calls.length;
        await assert.rejects(broken.store.invoke('get_config'));
        assert.equal(broken.calls.length, count, 'failed initialization never forwards a command');
      }
    });
  }

  if (!coreOnly) {
  const proSource = fs.readFileSync(path.join(builds.pro.directory, 'modules.js'), 'utf8');
  activeHarnessEdition='pro';
  await check('pro: private license API, four toggles and live rendering follow snapshots',async()=>{
    const h=harness(proSource,{get:()=>snapshot(1,'pro')});
    await h.store.ready();
    assert.deepEqual(plain(h.pro.toggleIds),['local-agents','hermes','obsidian','ocr']);
    const before=h.calls.length;
    await assert.rejects(h.pro.setEnabled('mcp',false),/模块参数无效/);
    assert.equal(h.calls.length,before,'free MCP never enters the paid toggle IPC');
    await h.pro.setEnabled('hermes',false);
    assert.deepEqual(plain(h.calls.find(call=>call.command==='set_module_enabled').args),{id:'hermes',enabled:false});
    await h.pro.importLicense('signed-fixture');
    assert.deepEqual(plain(h.calls.find(call=>call.command==='import_module_license').args),{licenseText:'signed-fixture'});
    const nodes=new Map();
    const element=()=>({children:[],dataset:{},value:'',attrs:{},setAttribute(k,v){this.attrs[k]=v},getAttribute(k){return this.attrs[k]},append(...items){this.children.push(...items)},replaceChildren(){this.children=[]}});
    for(const id of ['modules-summary','modules-list','module-license-result','module-license-file','module-license','module-license-import','add-cli'])nodes.set(id,element());
    const tabs=['hermes','obsidian'].map(capability=>({...element(),dataset:{capability}}));
    Object.assign(h.context,{document:{getElementById:id=>nodes.get(id),createElement:element,querySelectorAll:()=>tabs},
      visibleTabs:()=>['ai','modules'],tab:'ai',setTab(){},refreshConnStatus(){},refreshBots(){}});
    const settings=fs.readFileSync(path.join(builds.pro.directory,'settings.html'),'utf8');
    const privateStart=settings.indexOf('const reasonText='),privateEnd=settings.indexOf('Modules.subscribe(snapshot=>',privateStart);
    assert.ok(privateStart>=0&&privateEnd>privateStart);
    vm.runInContext(settings.slice(privateStart,privateEnd),h.context,{filename:'built/private-module-ui.js'});
    h.store.subscribe(value=>h.context.Extensions.call('settings.capabilities',value));
    assert.equal(nodes.get('modules-summary').textContent,'许可证：有效');
    assert.deepEqual(nodes.get('modules-list').children.map(row=>row.children[1].dataset.module),['local-agents','hermes','obsidian','ocr']);
    h.emit(snapshot(20,'pro',[]));
    assert.equal(tabs.every(button=>button.hidden),true,'live disabled snapshot hides capability tabs');
    assert.equal(nodes.get('modules-list').children.every(row=>row.children[1].getAttribute('aria-pressed')==='false'),true);
    h.emit(snapshot(21,'pro',['hermes']));
    assert.equal(tabs[0].hidden,false,'live reactivation restores Hermes tab');
    assert.equal(tabs[1].hidden,true);
    assert.equal(h.store.active('mcp'),true,'paid switch changes leave free MCP available');
  });
  await check('pro: module-specific invoke gate, native MCP local-agents only and error-state refusal', async () => {
    const h = harness(proSource, {get:() => snapshot(1, 'pro', [])});
    await h.store.ready();
    const commands = {
      hermes:['bot_send', 'create_bot', 'update_bot', 'bot_provision_retry', 'bot_set_provider_key', 'create_bot_conversation', 'hermes_configure', 'hermes_reconnect'],
      'local-agents':['get_backend_defaults', 'list_opencode_mcp'],
      ocr:['start_screenshot', 'screenshot_save', 'screenshot_select', 'screenshot_retry', 'screenshot_runtime_status', 'ocr_language_download', 'ocr_language_import'],
      obsidian:['save_to_obsidian', 'test_obsidian_capture', 'obsidian_capture_test'],
    };
    let revision = 2;
    for (const [id, names] of Object.entries(commands)) {
      h.emit(snapshot(revision++, 'pro', []));
      for (const command of names) {
        const count = h.calls.length;
        await assert.rejects(h.store.invoke(command), /模块不可用/);
        assert.equal(h.calls.length, count, 'blocked command never reaches fake IPC');
      }
      h.emit(snapshot(revision++, 'pro', [id]));
      for (const command of names) {
        const args = {fixture:command};
        await h.store.invoke(command, args);
        assert.equal(h.calls.at(-1).command, command);
        assert.equal(h.calls.at(-1).args, args);
      }
    }
    h.emit({revision:null});
    const count = h.calls.length;
    await assert.rejects(h.store.invoke('bot_send'), /模块不可用/);
    await assert.rejects(h.store.invoke('list_opencode_mcp'), /模块不可用/);
    assert.equal(h.calls.length, count);
  });

  await check('pro: execute built botSend; frontend rejection does not invent/clear pending or dispatch send', async () => {
    const chat = fs.readFileSync(path.join(builds.pro.directory, 'chat.html'), 'utf8');
    const start = chat.indexOf('async function botSend()');
    const end = chat.indexOf('async function stopBot()', start);
    assert.ok(start >= 0 && end > start, 'test the actual built botSend, not a rewritten implementation');
    const h = harness(proSource, {get:() => snapshot(1, 'pro', [])});
    const input = {value:'fixture message'};
    let userMessages = 0, uuidCalls = 0;
    const errors = [];
    Object.assign(h.context, {
      Modules:h.store, bot:{convId:'fixture', pending:null}, busy:false, taskBusy:false, profileSwitching:false,
      requestId:null, curAssistant:null, document:{getElementById:() => input},
      crypto:{randomUUID:() => { uuidCalls++; return 'fixture-request'; }},
      showError:error => errors.push(error), updateControls:() => {}, botAddMsg:() => { userMessages++; },
      progressBegin:() => {}, progressEnd:() => {}, botHistoryResync:async () => {}, botErr:String,
      invoke:(...args) => h.store.invoke(...args),
    });
    vm.runInContext('function botPendingBlocksSend(){return !!bot?.pending;}\n' + chat.slice(start, end), h.context, {filename:'built/chat.botSend.js'});
    await h.context.botSend();
    assert.equal(h.context.bot.pending, null);
    assert.equal(h.context.requestId, null);
    assert.equal(input.value, 'fixture message');
    assert.equal(userMessages, 0);
    assert.equal(uuidCalls, 0);
    assert.equal(h.calls.some(call => call.command === 'bot_send'), false);
    assert.ok(errors.some(error => String(error).includes('Hermes')));
    const pending = {id:'uncertain-existing', uncertain:true, queued:null};
    h.context.bot.pending = pending;
    h.context.requestId = pending.id;
    h.emit(snapshot(2, 'pro', ['hermes']));
    await h.context.botSend();
    assert.equal(h.context.bot.pending, pending, 'existing uncertain pending remains authoritative and is not replaced');
    assert.equal(h.context.requestId, pending.id);
    assert.equal(uuidCalls, 0);
    assert.equal(userMessages, 0);
    assert.equal(h.calls.some(call => call.command === 'bot_send'), false, 'pending prevents an automatic resend');
    h.emit({revision:'bad'});
    await h.context.botSend();
    assert.equal(h.context.bot.pending, pending, 'module error cannot erase uncertain pending');
    assert.equal(input.value, 'fixture message');
    assert.equal(h.calls.some(call => call.command === 'bot_send'), false);
  });
  }

  assert.equal(checks, coreOnly ? 6 : 14, 'all checks for the selected mode must run');
  fs.writeFileSync(path.join(artifactDirectory, 'result.json'), JSON.stringify({
    passed:true, checks, scope:'Frontend VM/store and build assets only; not backend authorization or real WebView evidence',
    mode:coreOnly ? 'core-only' : 'core/pro', proChecks:coreOnly ? 'not run' : 'passed',
    overlayPath:coreOnly ? null : overlayPath, builds:Object.fromEntries(Object.entries(builds).map(([edition, value]) => [edition, {
      directory:value.directory, inlineScripts:value.inlineScripts, assetsSha256:value.metadata.assetsSha256,
    }])),
  }, null, 2) + '\n');
  console.log(`PASS ${checks} ${coreOnly ? 'core-only' : 'core/pro'} frontend/build checks; evidence: ${temp}`);
})().catch(error => { console.error(error); console.error('Test artifacts: ' + temp); process.exitCode = 1; });
