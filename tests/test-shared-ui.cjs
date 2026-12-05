'use strict';
// VM/controller and build ownership tests, not native selection or backend authorization evidence.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const acorn = require('acorn');
const {build,renderSource,validatePrivateScript,assertCoreAssets,coreFiles,defaultOverlay} = require('../scripts/build.cjs');
const root=path.resolve(__dirname,'..');
const overlayPath=path.resolve(process.env.CORE_PRO_FRONTEND_OVERLAY || defaultOverlay);
const coreOnly=process.argv.includes('--core-only') || !fs.existsSync(overlayPath);
if(process.argv.includes('--pro')&&!fs.existsSync(overlayPath))throw Error('Private frontend overlay required');
const scratch=path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT || path.join(root,'.amp','in'));
fs.mkdirSync(scratch,{recursive:true});
const temp=fs.mkdtempSync(path.join(scratch,'shared-ui-'));
const artifacts=path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR || temp);
fs.mkdirSync(artifacts,{recursive:true});
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const plain=value=>JSON.parse(JSON.stringify(value));
let checks=0;
async function check(name,fn){await fn();checks++;console.log('PASS '+name);}
class Element {
  constructor(){this.children=[];this.dataset={};this.hidden=false;this.scrollWidth=50;this.disabled=false;}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this.children=[...children];}
  getBoundingClientRect(){return {width:50};}
}
function harness(){
  const bar=new Element(),calls=[],errors=[],listeners=new Map();
  const modules={ready:async()=>{},permits:()=>true,require:()=>{},subscribe:()=>{}};
  const window={document:{getElementById:()=>bar,createElement:()=>new Element()},screen:{availWidth:1200}};
  const context=vm.createContext({window,Modules:modules,crypto:{randomUUID:()=> 'uuid'},console});
  vm.runInContext(fs.readFileSync(path.join(root,'frontend','extension-registry.js'),'utf8'),context);
  context.Extensions=window.Extensions;
  vm.runInContext(fs.readFileSync(path.join(root,'frontend','toolbar-controller.js'),'utf8'),context);
  const config={actionItems:[{id:'ordinary',name:'普通',enabled:true},{id:'search',name:'搜索',enabled:true,searchEngine:'Example|https://example.test/?q={{queryString}}'}]};
  let transport=async(command,args)=>command==='get_config'?config:command==='get_selection'?{text:' hello 世界 '}:undefined;
  const controller=window.ToolbarController.create({modules,document:window.document,screen:window.screen,extensions:window.Extensions,
    invoke:async(command,args)=>{calls.push({command,args});return transport(command,args);},listen:(name,callback)=>listeners.set(name,callback),onError:error=>errors.push(String(error))});
  return {controller,registry:window.Extensions,factory:window.ToolbarController,bar,calls,errors,config,modules,setTransport:fn=>transport=fn};
}
(async()=>{
  await check('every source slot has whitespace-only fallback, for both editions',()=>{
    for(const file of coreFiles){
      const source=fs.readFileSync(path.join(root,'frontend',file),'utf8');
      renderSource(source,'core');
      for(const match of source.matchAll(/(?:\/\*|<!--) @pro-slot ([\w-]+) (?:\*\/|-->)([\s\S]*?)(?:\/\*|<!--) @end-pro-slot \1 (?:\*\/|-->)/g))assert.equal(match[2].trim(),'');
    }
    for(const edition of ['core','pro'])assert.throws(()=>renderSource('/* @pro-slot x */ function send(){} /* @end-pro-slot x */',edition,{x:''}),/Nonempty/);
  });
  await check('AST rejects core redeclaration, monkeypatches, aliases and computed/reflection variants',()=>{
    for(const source of ['function send(){}','async function refresh(){}','const addAction=()=>{}','doAction=()=>{}','window.stopPi=()=>{}',
      "window['se'+'nd']=()=>{}","const host=window;host['refresh']=()=>{}","const key='send';window[key]=()=>{}",
      "Object.assign(window,{send:()=>{}})","Object.defineProperty(globalThis,'doAction',{value(){}})",
      "Reflect.set(window,'stopPi',()=>{})","const host=window;Object.assign(host,{refresh(){}})","window[unknownName]=()=>{}",
      'Extensions.call=()=>{}','ToolbarController.create=()=>{}','Object.assign(Modules,{invoke(){}})',
      'eval("send=()=>{}")','Function("return 1")'])assert.throws(()=>validatePrivateScript(source),/core handler|Dynamic code/,'reject '+source);
    validatePrivateScript("Extensions.registerHook('chat.stop',()=>stopBot()); function stopBot(){} ");
    validatePrivateScript("Extensions.registerActionKind('cli-example',action=>{action.name='CLI';});");
  });
  await check('private fragments cannot return out of shared handlers; nested callback returns remain legal',()=>{
    assert.throws(()=>validatePrivateScript('return undefined;'),/return.*outside/i);
    validatePrivateScript('(()=>{return undefined;})();');
    for(const [file,id] of [['modules.js','modules-pro-1'],['action.html','action-pro-2']]) {
      const source=fs.readFileSync(path.join(root,'frontend',file),'utf8');
      const slots=Object.fromEntries([...source.matchAll(/@pro-slot ([\w-]+)/g)].map(match=>[match[1],'']));slots[id]='return undefined;';
      assert.throws(()=>renderSource(source,'pro',slots),/return.*outside/i);
    }
  });
  const builds={};
  await check('two editions have byte-identical common script digests and manifested assets',()=>{
    for(const edition of coreOnly?['core']:['core','pro']){
      const directory=path.join(temp,edition),metadata=build({edition,output:directory,overlayPath,quiet:true});
      builds[edition]={directory,metadata};
      for(const asset of metadata.assets)assert.equal(hash(fs.readFileSync(path.join(directory,asset.path))),asset.sha256);
    }
    if(!coreOnly)for(const file of coreFiles.filter(file=>file.endsWith('.js'))){
      const source=fs.readFileSync(path.join(root,'frontend',file),'utf8');
      const normalized=[];
      for(const edition of ['core','pro']){
        const actual=fs.readFileSync(path.join(builds[edition].directory,file),'utf8');
        // Product labels are rendered in the shared catalog, not edition-specific implementations.
        if(source.includes('__PRODUCT_NAME__'))assert.equal(actual,renderSource(source,edition).replaceAll('__PRODUCT_NAME__',builds[edition].metadata.productName));
        normalized.push(source.includes('__PRODUCT_NAME__')?actual.replaceAll(builds[edition].metadata.productName,'__PRODUCT_NAME__'):actual);
      }
      assert.equal(hash(normalized[0]),hash(normalized[1]),file+' is one implementation');
    }
  });
  await check('Core build rejects paid UI and license execution even when hidden',()=>{
    for(const fragment of ['<section id="panel-modules" hidden></section>','function renderModules(){}',
      "if(false)invoke('import_module_license')",'<script src="pro-modules.js"></script>',
      "<script defer src='./pro-backends.js?edition=pro'></script>",
      '<SCRIPT SRC="../private/PRO-toolbar.js#entry"></SCRIPT>',
      '<iframe src="screenshot.html"></iframe>']) {
      assert.throws(()=>assertCoreAssets(new Map([['settings.html',fragment]])),/Private frontend/);
    }
    assertCoreAssets(new Map([['modules.js',"const dto={license:{state:'not-applicable'},modules:[{id:'mcp',active:true}]};"]]));
  });
  await check('settings structural mutations queue the real autosave and preserve opaque configuration',async()=>{
    const html=fs.readFileSync(path.join(builds.core.directory,'settings.html'),'utf8');
    const source=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match=>match[1]).find(text=>text.includes('function scheduleAutoSave'));
    const tree=acorn.parse(source,{ecmaVersion:'latest'}),functions=new Map(tree.body.filter(node=>node.type==='FunctionDeclaration').map(node=>[node.id.name,source.slice(node.start,node.end)]));
    const callbacks=[];
    function visit(node){if(!node||typeof node!=='object')return;if(node.type==='AssignmentExpression'&&node.left.type==='MemberExpression'&&node.left.property.name==='onclick')callbacks.push(source.slice(node.right.start,node.right.end));for(const value of Object.values(node))if(Array.isArray(value))value.forEach(visit);else if(value&&typeof value==='object')visit(value);}
    visit(tree);
    const timers=new Map(),payloads=[],field={scrollIntoView(){},focus(){},select(){}},message={setAttribute(){},removeAttribute(){}};let timerId=0;
    const cfg={aiProviders:[],promptProfiles:[],actionItems:[{id:'opaque',cli:{command:'keep'},freeformPromptBackup:'opaque-backup',future:{x:1}}],mcpServers:[],futureTop:{preserve:true}};
    const context=vm.createContext({cfg,document:{querySelector:()=>field,querySelectorAll:()=>[],getElementById:()=>message},window:{},
      Modules:{permits:value=>!value?.cli},Extensions:{createAction:()=>({id:'new-action',name:'New',enabled:true,prompt:''})},crypto:{randomUUID:()=> 'new'},
      render(){},renderActions(){},renderProfiles(){},renderMcp(){},clearTimeout:id=>timers.delete(id),setTimeout:callback=>{timers.set(++timerId,callback);return timerId;},
      // Shortcut recording/validation is covered by test-shortcut-settings; this case owns structural autosave and opaque payload preservation.
      validateShortcuts:()=>true,
      invoke:async(command,args)=>{assert.equal(command,'save_config');payloads.push(plain(args.config));}});
    context.window.parent=context.window;
    context.window.navigator={language:'zh-CN'};
    vm.runInContext(fs.readFileSync(path.join(builds.core.directory,'i18n.js'),'utf8'),context);
    context.I18n=context.window.I18n;
    vm.runInContext(fs.readFileSync(path.join(builds.core.directory,'i18n-messages.js'),'utf8'),context);
    await context.I18n.ready();
    vm.runInContext('let autoSaveTimer=null,saveQueue=Promise.resolve();\n'+['scheduleAutoSave','save','addAction','addProfile','addProv','delProv','addMcp','delMcp'].map(name=>functions.get(name)).join('\n'),context);
    async function mutate(code,verify){const before=payloads.length;vm.runInContext(code,context);verify();assert.equal(timers.size,1,'mutation queues save without input/change');const callback=[...timers.values()][0];timers.clear();callback();await new Promise(resolve=>setImmediate(resolve));assert.equal(payloads.length,before+1);assert.deepEqual(payloads.at(-1),plain(cfg));}
    await mutate('addAction()',()=>assert.equal(cfg.actionItems.length,2));
    await mutate('addProfile()',()=>assert.equal(cfg.promptProfiles.length,1));
    await mutate('addProv()',()=>assert.equal(cfg.aiProviders.length,1));
    await mutate('delProv(0)',()=>assert.equal(cfg.aiProviders.length,0));
    await mutate('addMcp()',()=>assert.equal(cfg.mcpServers.length,1));
    await mutate('delMcp(0)',()=>assert.equal(cfg.mcpServers.length,0));
    // Sorting is exercised through real mouse/touch/arrow controls in test-action-settings.
    context.i=1;
    const removeAction=callbacks.find(text=>text.includes('cfg.actionItems.splice(i, 1)')&&!text.includes('delta'));
    assert.ok(removeAction);await mutate('('+removeAction+')()',()=>assert.equal(cfg.actionItems.length,1));
    context.p=cfg.promptProfiles[0];cfg.defaultProfileId=context.p.id;
    const removeProfile=callbacks.find(text=>text.includes('cfg.promptProfiles.splice'));
    // Model quick-switch profiles are curated directly in the Profiles tab (the
    // provider editor's "add as option" generator was removed with 0.7.9).
    await mutate('cfg.promptProfiles.push({id:"model-prov-1",name:"gpt-6.1-sol",systemPrompt:"",modelOverride:"openrouter/openai/gpt-6.1-sol",mcpServerIds:[],actionIds:[]});scheduleAutoSave();',()=>{const p=cfg.promptProfiles[1];assert.equal(p.name,'gpt-6.1-sol');assert.equal(p.modelOverride,'openrouter/openai/gpt-6.1-sol');});
    assert.ok(removeProfile);await mutate('('+removeProfile+')()',()=>{assert.equal(cfg.promptProfiles.length,1);assert.equal(cfg.defaultProfileId,null);});
    assert.deepEqual(payloads.at(-1).actionItems,[{id:'opaque',cli:{command:'keep'},freeformPromptBackup:'opaque-backup',future:{x:1}}]);
    assert.deepEqual(payloads.at(-1).futureTop,{preserve:true});
  });
  if(!coreOnly)await check('actual build rejects core handler definitions in private empty injections and additional assets',()=>{
    const fixture=path.join(temp,'invalid-overlay');fs.mkdirSync(path.join(fixture,'frontend'),{recursive:true});
    const original=JSON.parse(fs.readFileSync(overlayPath,'utf8'));
    for(const kind of ['slot','asset']){
      const overlay=JSON.parse(JSON.stringify(original));
      if(kind==='slot')overlay.files['chat.html'].slots['chat-pro-7']='function stopPi(){}';
      else {overlay.extraFiles.push('bad-extension.js');fs.writeFileSync(path.join(fixture,'frontend','bad-extension.js'),"window['send']=()=>{};");}
      // Make the copied overlay self-contained, without mutating customer files.
      for(const file of original.extraFiles)fs.copyFileSync(path.join(path.dirname(overlayPath),'frontend',file),path.join(fixture,'frontend',file));
      const file=path.join(fixture,'frontend-overlay.json');fs.writeFileSync(file,JSON.stringify(overlay));
      assert.throws(()=>build({edition:'pro',output:path.join(temp,'bad-'+kind),overlayPath:file,quiet:true}),/core handler/);
    }
  });
  await check('core factories retain API labels and ordinary enabled action, extensions add unique kinds only',()=>{
    const h=harness();
    assert.deepEqual(plain(h.registry.createAction('default',()=> 'fixed')),{id:'a-fixed',name:'新动作',enabled:true,isBuiltIn:false,prompt:''});
    assert.equal(h.registry.backendLabel('message',{}),'API');
    assert.equal(h.registry.backendLabel('chat',{},{}),'API · 未配置模型');
    assert.equal(h.registry.cliAction({}),false);
    h.registry.registerActionKind('extra',action=>{action.enabled=false;});
    assert.equal(h.registry.createAction('extra').enabled,false);
    assert.throws(()=>h.registry.registerActionKind('default',()=>{}),/Invalid/);
    assert.throws(()=>h.registry.registerHook('refresh',()=>{}),/Unknown/);
    h.registry.registerHook('chat.stop',()=>true);
    assert.throws(()=>h.registry.registerHook('chat.stop',()=>false),/Duplicate/);
  });
  await check('ordinary action and search share get_selection, busy lock, close and search URL builder',async()=>{
    const h=harness();await h.controller.refresh();
    await h.controller.doAction(h.config.actionItems[0]);
    assert.deepEqual(h.calls.filter(call=>['get_selection','run_action','hide_toolbar'].includes(call.command)).map(call=>call.command),['get_selection','run_action','hide_toolbar']);
    assert.equal(h.calls.find(call=>call.command==='run_action').args.selectedText,' hello 世界 ');
    assert.equal(h.controller.state().busy,false);
    await h.controller.reopen();await h.controller.doAction(h.config.actionItems[1]);
    assert.equal(h.calls.find(call=>call.command==='open_search').args.url,'https://example.test/?q=hello%20%E4%B8%96%E7%95%8C');
    assert.equal(h.factory.searchUrl('https://example.test/{{queryString}}',' a b '),'https://example.test/a%20b');
    assert.throws(()=>h.factory.searchUrl('', 'x'),/URL/);
  });
  await check('latest-wins config refresh and pre-selection busy ownership are observable production APIs',async()=>{
    const h=harness();let releaseOld,releaseSelection,enterSelection;
    const older=new Promise(resolve=>releaseOld=resolve),selection=new Promise(resolve=>releaseSelection=resolve),selectionEntered=new Promise(resolve=>enterSelection=resolve);
    let configCalls=0;
    h.setTransport(async command=>{if(command==='get_config')return ++configCalls===1?older:{actionItems:[{id:'new',enabled:true}]};if(command==='get_selection'){enterSelection();return selection;}});
    const first=h.controller.refresh();await h.controller.refresh();releaseOld({actionItems:[{id:'old',enabled:true}]});await first;
    assert.equal(h.bar.children[0].dataset.id,'new');
    const action={id:'new',enabled:true};const pending=h.controller.doAction(action);await selectionEntered;
    assert.equal(h.controller.state().busy,true);
    await h.controller.doAction(action);assert.equal(h.calls.filter(call=>call.command==='get_selection').length,1);
    releaseSelection({text:'selected'});await pending;
    assert.equal(h.controller.state().busy,false);
    assert.equal(h.calls.filter(call=>call.command==='run_action').length,1);
  });
  fs.writeFileSync(path.join(artifacts,'result.json'),JSON.stringify({passed:true,checks,mode:coreOnly?'core-only':'core/pro',scope:'AST/build/shared-controller VM; no native selection or backend authorization proof',
    commonScripts:coreFiles.filter(file=>file.endsWith('.js')).map(file=>({path:file,sha256:hash(fs.readFileSync(path.join(builds.core.directory,file)))})),temp},null,2)+'\n');
  console.log('PASS '+checks+' shared frontend checks; evidence: '+artifacts);
})().catch(error=>{console.error(error);process.exitCode=1;});
