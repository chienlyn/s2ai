'use strict';
// No build, browser, config files, credentials, or external services.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const acorn=require('acorn');
const root=path.resolve(__dirname,'..'),read=file=>fs.readFileSync(path.join(root,file),'utf8');
const runtime=read('frontend/i18n.js'),catalog=read('frontend/i18n-messages.js');
function element(attrs={},text='') {
  return {attrs:{...attrs},textContent:text,value:'draft 中文 {{text}}',children:[],
    setAttribute(k,v){this.attrs[k]=String(v)},getAttribute(k){return this.attrs[k]??null},removeAttribute(k){delete this.attrs[k]},
    closest(selector){return selector==='[data-i18n-skip]'&&this.skip?this:null},querySelectorAll(){return this.children},focus(){},remove(){this.removed=true}};
}
function harness(native,language='zh-CN') {
  const doc={nodeType:9,documentElement:{},readyState:'loading',addEventListener(){},querySelectorAll(){return this.nodes||[]}};
  const window={document:doc,navigator:{language},__TAURI__:native};window.parent=window;
  const ctx=vm.createContext({window,console,Intl});
  vm.runInContext(runtime,ctx);ctx.I18n=window.I18n;vm.runInContext(catalog,ctx);
  return {i:window.I18n,ctx,doc,window};
}
function functions(file,needle) {
  const html=read(file),source=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m=>m[1]).find(s=>s.includes(needle));
  assert.ok(source,file+' controller');
  const ast=acorn.parse(source,{ecmaVersion:'latest'});
  return {source,map:new Map(ast.body.filter(n=>n.type==='FunctionDeclaration').map(n=>[n.id.name,source.slice(n.start,n.end)]))};
}
async function runtimeTests() {
  const {i,doc,window,ctx}=harness();await i.ready();assert.equal(i.locale,'zh-CN');
  for(const [tag,want] of [['zh','zh-CN'],['zh_Hans_SG','zh-CN'],['zh-Hans-TW','en'],['zh-Hant-CN','en'],['zh-HK','en'],['fr','en'],['en-US','en'],['ar','en']])assert.equal(i.resolve(tag),want,tag);
  assert.equal(i.t('common.close'),'关闭');assert.equal(i.t('missing.key'),'[missing.key]');
  assert.equal(i.t('common.details',{detail:'<img onerror=x>'}),'详情：<img onerror=x>');
  assert.ok(i.t('mcp.directHelp',{prompt:'DO NOT SUBSTITUTE'}).includes('{{prompt}}'));
  assert.throws(()=>i.register('core',{en:{},'zh-CN':{}}),/namespace/);
  assert.throws(()=>i.register('settings',{en:{},'zh-CN':{}}),/Reserved/);
  i.register('pro',{en:{example:'English {name}',fallback:'fallback'},'zh-CN':{example:'中文 {name}'}});
  assert.equal(i.t('pro.example',{name:'user text'}),'中文 user text');assert.equal(i.t('pro.fallback'),'fallback');
  assert.equal(i.t('common.close'),'关闭');assert.throws(()=>i.register('pro',{en:{},'zh-CN':{}}));
  const ui=element({'data-i18n':'common.close'}),user=element({},'关闭'),skip=element({'data-i18n':'common.close'},'user data attribute');skip.skip=true;
  const input=element({'data-i18n-placeholder':'action.followup'});doc.nodes=[ui,user,skip,input];
  i.apply();assert.equal(ui.textContent,'关闭');assert.equal(user.textContent,'关闭');assert.equal(skip.textContent,'user data attribute');assert.equal(input.value,'draft 中文 {{text}}');
  assert.equal(input.attrs.placeholder,'追问');assert.equal(doc.documentElement.dir,'ltr');
  window.__TAURI__={core:{invoke:async()=>({requested:'en',effective:'en'})}};await i.refresh();
  assert.equal(ui.textContent,'Close');assert.equal(user.textContent,'关闭');assert.equal(skip.textContent,'user data attribute');assert.equal(input.value,'draft 中文 {{text}}');assert.equal(input.attrs.placeholder,'Follow-up');
  ctx.Modules={permits:()=>true};
  vm.runInContext(read('frontend/extension-registry.js'),ctx);
  const labels=window.Extensions;
  assert.equal(labels.backendLabel('chat',{}),'API · No model configured');
  assert.equal(labels.backendLabel('action',{mcpServerIds:['linked-but-not-authorized']}),'API · Default provider');
  assert.match(labels.backendLabel('action',{mcpServerIds:['trusted'],agentLoop:true}),/trusted.*On demand/);
  assert.match(labels.backendLabel('action',{mcpServerIds:['trusted'],retrieval:{}}),/trusted.*Retrieve before answering/);
  ctx.Modules.permits=()=>false;
  assert.equal(labels.backendLabel('chat',{}),'Historical backend unavailable (read-only)');
  let event;let requested='en';const native={core:{invoke:async command=>{assert.equal(command,'get_ui_locale');return {requested,effective:requested==='zh-CN'?'zh-CN':'en',systemLocale:'zh-CN'}}},event:{listen:async(name,fn)=>{assert.equal(name,'config-changed');event=fn}}};
  const n=harness(native);await n.i.ready();assert.equal(n.i.locale,'en');let changes=0;const off=n.i.subscribe(()=>changes++);
  requested='zh-CN';event();await new Promise(setImmediate);assert.equal(n.i.locale,'zh-CN');assert.equal(changes,1);off();
  requested='fr-FR';await n.i.refresh();assert.equal(n.i.snapshot.requested,'fr-FR');assert.equal(n.i.locale,'en');assert.equal(changes,1);
  assert.equal(n.i.error('原始错误详情'),'The operation failed.\nDetails: 原始错误详情');
  const broken=harness({core:{invoke:async()=>{throw Error('offline')}}});await broken.i.ready();assert.equal(broken.i.locale,'en','Native failure never consults navigator');
  const pending=[];const race=harness({core:{invoke:()=>new Promise(resolve=>pending.push(resolve))}});
  const first=race.i.refresh(),second=race.i.refresh();pending[1]({requested:'en',effective:'en'});await second;pending[0]({requested:'zh-CN',effective:'zh-CN'});await first;assert.equal(race.i.locale,'en');
  // Verify catalog parity and interpolation consistency without exposing/mutating runtime internals.
  let messages;vm.runInNewContext(catalog,{I18n:{register:(ns,value)=>{assert.equal(ns,'core');messages=value}}});
  assert.deepEqual(Object.keys(messages.en),Object.keys(messages['zh-CN']));
  const tokens=s=>[...s.matchAll(/(?<!\{)\{([a-zA-Z][\w]*)\}(?!\})/g)].map(m=>m[1]).sort();
  for(const key of Object.keys(messages.en))assert.deepEqual(tokens(messages.en[key]),tokens(messages['zh-CN'][key]),key);
  for(const file of ['settings.html','action.html','toolbar.html','index.html','message-actions.js','artifacts.js']) {
    const text=read('frontend/'+file);
    for(const m of text.matchAll(/data-i18n(?:-title|-placeholder|-aria-label|-aria-description)?="([\w.-]+)"/g))assert.ok(messages.en[m[1]],file+': '+m[1]);
  }
  console.log('PASS i18n runtime: native/preview/fallback/races, catalogs, isolation, namespace protection');
}
async function actionTests() {
  const {source,map}=functions('frontend/action.html','async function activateAction');
  function actionHarness() {
    const h=harness(),els=new Map(),calls=[];
    const get=id=>{if(!els.has(id))els.set(id,element());return els.get(id)};
    const ctx=h.ctx;
    Object.assign(ctx,{document:{getElementById:get},Modules:{ready:async()=>{},require(){},requirements:()=>[]},Extensions:{backendLabel:()=>''},
      crypto:{randomUUID:()=>`request-${calls.length}`},messageTasks:{reset(){calls.push(['reset'])},stop(){calls.push(['message-stop'])}},
      textLaunches:new Set(),textLaunchStarting:false,busy:false,taskBusy:false,item:null,sid:null,requestId:null,curAssistant:null,piReady:false,appConfig:{},pendingAction:null,
      out:{replaceChildren(){calls.push(['clear'])},querySelectorAll:()=>[]},progressBegin(){},progressStop(){},showError(error){ctx.lastError=error},updateControls(){},resetExecution(){},
      addMessage(role,text){return {answerText:text,remove(){}}},setExecutionState(state){ctx.executionState=state},cliAction:()=>false,recordExecution(){},MarkdownView:{render(){}},
      invoke:async(command,args)=>{calls.push([command,args]);if(command==='new_session')return 'old-session';if(command==='accept_text_action'&&args.accepted){assert.ok(ctx.sid);if(!ctx.item.awaitingInput){assert.ok(ctx.curAssistant);assert.ok(ctx.requestId)}return {sessionId:ctx.sid,requestId:ctx.requestId,awaitingInput:!!ctx.item.awaitingInput}}},
    });
    vm.runInContext(['run','activateAction','send','finish'].map(name=>map.get(name)).join('\n'),ctx);
    return {ctx,calls,get};
  }
  const payload=(id,freeform=false)=>({actionId:'a',name:'用户动作',message:'user prompt',selectedText:'用户原文',awaitingInput:freeform,actionContext:{providerTarget:{providerId:'frozen'}},textLaunch:{launchId:id,sessionId:'s-'+id,requestId:'r-'+id}});
  for(const busyField of ['busy','taskBusy','textLaunchStarting']) {
    const {ctx,calls}=actionHarness();ctx[busyField]=true;ctx.sid='original';ctx.requestId='original-request';ctx.item={name:'original'};
    await ctx.activateAction(payload(busyField));assert.equal(calls.length,1);assert.equal(calls[0][0],'accept_text_action');assert.equal(calls[0][1].accepted,false);assert.equal(ctx.sid,'original');assert.equal(ctx.item.name,'original');assert.equal(ctx.requestId,'original-request');
    await ctx.activateAction(payload(busyField));assert.equal(calls.length,1,'Duplicate rejected launch not retried');
  }
  {
    const {ctx,calls}=actionHarness();await ctx.activateAction(payload('normal'));assert.equal(ctx.sid,'s-normal');assert.equal(ctx.requestId,'r-normal');assert.equal(ctx.item.actionContext.providerTarget.providerId,'frozen');
    assert.equal(calls.filter(c=>c[0]==='accept_text_action').length,1);assert.ok(!calls.some(c=>['chat_send','new_session','stop_pi'].includes(c[0])));
    await ctx.activateAction(payload('normal'));assert.equal(calls.filter(c=>c[0]==='accept_text_action').length,1);
  }
  {
    const {ctx,calls,get}=actionHarness();await ctx.activateAction(payload('free',true));assert.equal(ctx.busy,false);assert.equal(ctx.sid,'s-free');assert.ok(!calls.some(c=>c[0]==='chat_send'));
    get('inp').value='Translate this';await ctx.send();assert.equal(calls.filter(c=>c[0]==='chat_send').length,1);assert.ok(!calls.some(c=>c[0]==='new_session'));assert.equal(calls.find(c=>c[0]==='chat_send')[1].actionContext.providerTarget.providerId,'frozen');
  }
  {
    const {ctx,calls}=actionHarness();const old=payload('old');delete old.textLaunch;await ctx.activateAction(old);assert.equal(calls.filter(c=>c[0]==='chat_send').length,1);assert.equal(calls.filter(c=>c[0]==='new_session').length,1);assert.ok(!calls.some(c=>c[0]==='accept_text_action'));
  }
  {
    const {ctx,calls}=actionHarness();ctx.invoke=async(command,args)=>{calls.push([command,args]);throw Error('expired')};await ctx.activateAction(payload('expired'));assert.equal(ctx.busy,false);assert.equal(ctx.requestId,null);assert.match(String(ctx.lastError),/expired/);await ctx.activateAction(payload('expired'));assert.equal(calls.filter(c=>c[0]==='accept_text_action').length,1);
  }
  {
    const {ctx,calls}=actionHarness();ctx.invoke=async(command,args)=>{calls.push([command,args]);throw Error('expired freeform')};await ctx.activateAction(payload('expired-free',true));assert.equal(ctx.sid,null);assert.equal(ctx.item.awaitingInput,false);assert.equal(ctx.busy,false);
  }
  {
    const {ctx,calls}=actionHarness();ctx.invoke=async(command,args)=>{calls.push([command,args]);if(command==='accept_text_action'){ctx.finish();return {sessionId:'s-fast',requestId:'r-fast',awaitingInput:false}}};await ctx.activateAction(payload('fast'));assert.equal(ctx.busy,false);assert.equal(ctx.requestId,null);assert.notEqual(ctx.executionState,'running');
  }
  {
    const {ctx,calls}=actionHarness();let release;ctx.Modules.ready=()=>new Promise(resolve=>{release=resolve});const p=ctx.activateAction(payload('race'));ctx.taskBusy=true;release();await p;assert.equal(calls.length,1);assert.equal(calls[0][1].accepted,false);assert.equal(ctx.item,null);
  }
  // Exercise the actual dispatcher: textLaunch takes precedence over legacy task interruption.
  const {ctx,calls}=actionHarness();let dispatch;ctx.listen=(name,fn)=>{dispatch=fn};ctx.taskBusy=true;
  vm.runInContext(source.slice(source.indexOf("listen('action-init'"),source.indexOf('function toggleContext')),ctx);
  dispatch({payload:payload('dispatch')});await new Promise(setImmediate);assert.equal(calls[0][1].accepted,false);assert.ok(!calls.some(c=>c[0]==='message-stop'));
  dispatch({payload:{name:'legacy'}});assert.equal(ctx.pendingAction.name,'legacy');assert.equal(calls.at(-1)[0],'message-stop');
  console.log('PASS action textLaunch: busy/async race rejection, legacy dispatcher, IDs-before-ack, no duplicate send, freeform, failure/early-terminal');
}
async function settingsTests() {
  const {map}=functions('frontend/settings.html','async function save');
  const h=harness(),ctx=h.ctx,els=new Map(),snapshots=[];
  const get=id=>{if(!els.has(id))els.set(id,element());return els.get(id)};
  let release;const blocked=new Promise(resolve=>{release=resolve});let writes=0;
  Object.assign(ctx,{clearTimeout(){},autoSaveTimer:null,saveQueue:Promise.resolve(),cfg:{uiLocale:'en',aiProviders:[],actionItems:[],future:{keep:true},prompt:'中文 {{text}}'},
    validateShortcuts:()=>true,Modules:{permits:()=>true},document:{getElementById:get,querySelectorAll:()=>[]},
    invoke:async(command,args)=>{assert.equal(command,'save_config');snapshots.push(JSON.parse(JSON.stringify(args.config)));if(++writes===1)await blocked}});
  vm.runInContext(map.get('save'),ctx);const first=ctx.save();await new Promise(setImmediate);ctx.cfg.uiLocale='zh-CN';ctx.cfg.unsaved='draft';const second=ctx.save();await new Promise(setImmediate);assert.equal(writes,1);release();await Promise.all([first,second]);
  assert.equal(snapshots[0].uiLocale,'en');assert.equal(snapshots[1].uiLocale,'zh-CN');assert.equal(snapshots[1].unsaved,'draft');assert.deepEqual(snapshots[1].future,{keep:true});assert.equal(snapshots[1].prompt,'中文 {{text}}');assert.equal(ctx.cfg.unsaved,'draft');
  assert.ok(!map.get('localizeSettings').includes('load('));assert.ok(!map.get('localizeSettings').includes('renderShortcuts('));
  console.log('PASS settings: serialized save, unknown fields/prompts/draft preserved, locale refresh never reloads draft');
}
async function mcpSelectionTests() {
  const h=harness();await h.i.ready();
  const nodes=new Map(),make=tag=>{
    const node=element();node.tagName=tag;node.dataset={};
    node.append=(...items)=>node.children.push(...items);
    node.replaceChildren=(...items)=>{node.children=[...items]};
    node.querySelectorAll=()=>node.children.flatMap(child=>typeof child==='object'?[child,...child.querySelectorAll('input')]:[]).filter(child=>child.tagName==='input');
    node.querySelector=()=>node.querySelectorAll('input').find(child=>!child.disabled);
    return node;
  };
  const get=id=>{if(!nodes.has(id))nodes.set(id,make('div'));return nodes.get(id)};
  const servers=[{id:'a',name:'Trusted A',enabled:true},{id:'b',name:'Disabled B',enabled:false},{id:'c',name:'Trusted C',enabled:true}];
  const old={id:'profile',mcpServerIds:['a','c'],future:{keep:true}};
  const ctx=h.ctx;
  Object.assign(ctx,{document:{getElementById:get,createElement:make,querySelectorAll:()=>[]},cfg:{mcpServers:servers},uiText:key=>h.i.t(key)});
  vm.runInContext(functions('frontend/settings.html','function renderMcpSelection').map.get('renderMcpSelection'),ctx);
  const parent=make('div');ctx.renderMcpSelection(old,parent);
  const boxes=parent.querySelectorAll('input'),a=boxes.find(box=>box.dataset.server==='a');
  assert.ok(boxes.every(box=>!box.checked),'Legacy links are not consent');assert.equal(boxes.find(box=>box.dataset.server==='b').disabled,true);
  assert.equal(old.agentLoop,undefined);assert.deepEqual(old.mcpServerIds,['a','c'],'Rendering preserves old settings');
  a.checked=true;a.onchange();assert.deepEqual(Array.from(old.mcpServerIds),['a'],'One selection does not grant other old links');assert.equal(old.agentLoop,true);
  a.checked=false;a.onchange();assert.equal(old.agentLoop,false);assert.equal(old.mcpServerIds.length,0);assert.equal(old.future.keep,true);
  const fixed={mcpServerIds:['a'],agentLoop:true,mcpRetrieval:{serverId:'a',toolName:'lookup'}};
  const fixedParent=make('div');ctx.renderMcpSelection(fixed,fixedParent);const fixedBoxes=fixedParent.querySelectorAll('input');
  fixedBoxes.find(box=>box.dataset.server==='a').checked=false;fixedBoxes.find(box=>box.dataset.server==='a').onchange();
  assert.equal(fixed.agentLoop,false);assert.deepEqual(Array.from(fixed.mcpServerIds),['a']);assert.equal(fixed.mcpRetrieval.toolName,'lookup');
  const calls=[];Object.assign(ctx,{sid:'saved',busy:false,taskBusy:false,profileSwitching:false,actionSession:false,actionContext:null,bot:null,
    profileSnapshot:{id:'profile',mcpServerIds:['a'],agentLoop:false},progressTimer:null,chatConfig:{aiProviders:[],promptProfiles:[{id:'profile',mcpServerIds:['a'],agentLoop:true}],mcpServers:servers},
    Modules:{permits:()=>true},Extensions:{backendLabel:()=>''},inBot:()=>false,updateControls(){},
    invoke:async(command,args)=>{calls.push([command,args]);return {profileSnapshot:{id:'profile',mcpServerIds:args.serverIds,agentLoop:args.serverIds.length>0},actionContext:null}}});
  get('profile').value='profile';get('session-mcp-panel').hidden=true;
  const chat=functions('frontend/chat.html','function profileInfo').map;
  vm.runInContext(['chatT','effectiveProfile','closeSessionMcp','profileInfo','setSessionMcpServers'].map(name=>chat.get(name)).join('\n'),ctx);
  ctx.profileInfo();assert.equal(get('mcp-info').textContent,'MCP · 0');assert.ok(!get('mcp-info').title.includes('Trusted'));
  await ctx.setSessionMcpServers(['c'],'c');assert.equal(calls.length,1);assert.equal(calls[0][0],'set_session_mcp_servers');
  assert.deepEqual(Array.from(calls[0][1].serverIds),['c']);assert.equal(calls[0][1].create,false);assert.equal(get('mcp-info').textContent,'MCP · 1');assert.equal(get('mcp-info').title,'Trusted C');
  assert.equal(ctx.chatConfig.mcpServers[1].enabled,false);assert.deepEqual(ctx.chatConfig.promptProfiles[0].mcpServerIds,['a']);
  assert.ok(!calls.some(([name])=>name==='save_config'),'Session changes never mutate global configuration');
  ctx.busy=true;await ctx.setSessionMcpServers([]);assert.equal(calls.length,1);ctx.busy=false;
  const snapshot=ctx.profileSnapshot;ctx.invoke=async()=>{throw Error('server disabled')};await ctx.setSessionMcpServers(['a']);
  assert.equal(ctx.profileSnapshot,snapshot);assert.equal(get('session-mcp-error').hidden,false);assert.equal(get('mcp-info').title,'Trusted C');
  ctx.profileSnapshot=null;ctx.sid=null;ctx.profileInfo();assert.equal(get('mcp-info').title,'Trusted A','New conversations inherit authorized Profile without another prompt');
  const creation=[];ctx.invoke=async(command,args)=>{creation.push([command,args]);if(command==='new_session')return 'new-explicit';throw Error('connection changed')};
  await ctx.setSessionMcpServers(['c']);assert.equal(creation[1][1].create,true);assert.equal(ctx.sid,null,'Failed explicit creation does not leave a stale session ID');
  assert.equal(ctx.profileSnapshot,null);
  ctx.actionSession=true;ctx.actionContext={cli:{launcher:'private'},mcpServerIds:['a'],agentLoop:true};ctx.profileInfo();assert.equal(get('mcp-info').hidden,true);
  console.log('PASS MCP: one selection, legacy opt-out, inheritance, fixed retrieval, busy/failure rollback, session-only IPC');
}
function syntaxTests() {
  for(const file of ['i18n.js','i18n-messages.js','toolbar-controller.js','message-actions.js','artifacts.js'])new vm.Script(read('frontend/'+file),{filename:file});
  for(const file of ['settings.html','action.html','toolbar.html','index.html'])for(const m of read('frontend/'+file).matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi))new vm.Script(m[1],{filename:file});
  console.log('PASS public owned JS and inline script syntax (no build)');
}
(async()=>{syntaxTests();await runtimeTests();await actionTests();await settingsTests();await mcpSelectionTests()})().catch(error=>{console.error(error);process.exitCode=1});
