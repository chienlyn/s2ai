'use strict';
// Source controllers in isolated VM: no build, real config, native windows or services.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'..'),read=p=>fs.readFileSync(path.join(root,p),'utf8');
const action=read('frontend/action.html'),chat=read('frontend/chat.html');
function fn(source,name){const match=source.match(new RegExp('    (?:async )?function '+name+'\\([^]*?^    }','m'));assert.ok(match,name);return match[0];}
function el(){return {hidden:true,open:false,children:[],scrollTop:0,scrollHeight:100,clientHeight:100,textContent:'',append(...rows){this.children.push(...rows);},replaceChildren(){this.children=[];}};}
const elements=Object.fromEntries(['src-panel','context-panel','execution-panel','execution-log','execution-empty','tool-status','retrieval-panel'].map(id=>[id,el()]));
const context=vm.createContext({document:{getElementById:id=>elements[id],createElement:el},item:{context:{contextText:'context'}},I18n:{t:x=>x},cliAction:()=>false,updateControls(){}});
vm.runInContext("let executionVisibility='auto';let executionState='';"+['toggleContext','toggleExecution','recordExecution','resetExecution','setExecutionState'].map(n=>fn(action,n)).join('\n'),context);
vm.runInContext('toggleContext()',context);assert.equal(elements['src-panel'].open,true);assert.equal(elements['context-panel'].hidden,false);
vm.runInContext('toggleContext()',context);assert.equal(elements['src-panel'].hidden,true);
vm.runInContext('item.context=null;toggleContext()',context);assert.equal(elements['context-panel'].hidden,true);
elements['src-panel'].open=false;vm.runInContext('toggleContext()',context);assert.equal(elements['src-panel'].open,true);
vm.runInContext('toggleExecution()',context);assert.equal(elements['execution-empty'].hidden,false);
vm.runInContext('toggleExecution();recordExecution("new event")',context);assert.equal(elements['execution-panel'].hidden,true);assert.equal(elements['execution-empty'].hidden,true);
vm.runInContext('resetExecution();recordExecution("next run")',context);assert.equal(elements['execution-panel'].hidden,false);
elements['execution-log'].scrollHeight=1000;elements['execution-log'].scrollTop=100;vm.runInContext('recordExecution("reading old rows")',context);assert.equal(elements['execution-log'].scrollTop,100);
const inputHandler=new Function('event','send',action.match(/<textarea id="inp"[^>]* onkeydown="([^"]+)"/)[1]);
for(const modifier of ['ctrlKey','altKey','metaKey','shiftKey']){let sends=0;inputHandler({key:'Enter',[modifier]:true,preventDefault(){throw Error('modifier consumed');}},()=>sends++);assert.equal(sends,0);}
let sends=0;inputHandler({key:'Enter',preventDefault(){}},()=>sends++);assert.equal(sends,1);
const printHandler=action.match(/document.addEventListener\('keydown',event=>\{if\(event.ctrlKey[^]*?\}\);/)[0];let printListener;vm.runInNewContext(printHandler,{document:{addEventListener:(name,handler)=>printListener=handler}});for(const repeat of [false,true]){let prevented=false;printListener({ctrlKey:true,key:'p',repeat,preventDefault(){prevented=true}});assert.equal(prevented,true);}
assert.ok(!chat.includes('#status-spacer:hover'));assert.ok(!/bind\(document.getElementById\('status-spacer'\)[^\n]*'title'/.test(chat));assert.ok(chat.includes("'chat.newProfile',{},'aria-label'"));
let resetCalls=0;const failure=vm.createContext({busy:false,taskBusy:false,profileSwitching:false,invoke:async()=>{throw Error('fixture unavailable')},messageTasks:{reset(){resetCalls++}}});vm.runInContext(fn(chat,'newSession'),failure);
(async()=>{await assert.rejects(vm.runInContext('newSession()',failure),/fixture unavailable/);assert.equal(resetCalls,0);
const settings=read('frontend/settings.html');assert.ok(fn(settings,'setTab').includes("Extensions.call('settings.activate', next)"));
const overlay=JSON.parse(fs.readFileSync(path.resolve(root,'../hupomnema/frontend-overlay.json'),'utf8')).files['settings.html'].slots;
assert.ok(overlay['settings-overview-nav'].includes('概览'));assert.ok(!overlay['settings-pro-2'].includes('tab-quickstart'));
const quick=overlay['settings-pro-17'];new vm.Script(quick);assert.ok(quick.includes('generation!==proQuickstartGeneration'));assert.ok(quick.includes("registerHook('settings.activate'"));
const hooks={};const host=el();host.append=function(card){this.children.push(card)};const panel={hidden:false};
const overview=vm.createContext({document:{getElementById:id=>id==='quickstart-list'?host:panel,createElement:el},cfg:{aiProviders:[],promptProfiles:[],actionItems:[],mcpServers:[]},tab:'quickstart',Modules:{snapshot:{license:{state:'missing'},modules:[]},active:()=>false},Extensions:{registerHook:(name,cb)=>hooks[name]=cb},setInterval(){throw Error('unexpected retry')},clearInterval(){},setTab(){}});
vm.runInContext('let proQuickstartTimer=0,proQuickstartGeneration=0;'+fn(quick,'proRenderQuickstart'),overview);await vm.runInContext('proRenderQuickstart()',overview);assert.equal(host.children.length,10);assert.ok(host.children.some(card=>card.children[0].textContent==='快捷键与鼠标操作'));console.log('PASS window status, source/context, logs, print, Enter modifiers, Profile failure, overview navigation and rendering');
const pending=[];overview.Modules.active=id=>id==='hermes';overview.invoke=()=>new Promise(resolve=>pending.push(resolve));overview.botStateText={ready:'已连接',failed:'连接失败'};overview.botErrorText=String;
const older=vm.runInContext('proRenderQuickstart()',overview),newer=vm.runInContext('proRenderQuickstart()',overview);pending[1]({state:'ready'});await newer;pending[0]({state:'failed'});await older;
assert.ok(host.children.find(card=>card.children[0].textContent==='Hermes Bots').children[2].textContent.includes('已连接'));
let sourceClicks=0,logClicks=0,prevented=0,stopped=0;const status={};vm.runInNewContext(action.slice(action.indexOf('    const actionStatus='),action.indexOf("    document.getElementById('src-panel').addEventListener")),{document:{getElementById:()=>status},toggleContext:()=>sourceClicks++,toggleExecution:()=>logClicks++});
status.onclick();status.oncontextmenu({preventDefault(){prevented++},stopPropagation(){stopped++}});status.onkeydown({key:'Enter',preventDefault(){prevented++}});status.onkeydown({key:'F10',shiftKey:true,preventDefault(){prevented++}});assert.equal(sourceClicks,2);assert.equal(logClicks,2);assert.equal(prevented,3);assert.equal(stopped,1);
console.log('PASS status bar mouse/keyboard routes and latest-wins overview refresh');
})().catch(error=>{console.error(error);process.exitCode=1});
