'use strict';
// No build or app launch. Execute production chat controller functions with a
// small DOM/IPC harness; exercise the production SELECT on isolated Node SQLite.
// Rust matching/WAL regression tests live in session.rs and need a later Cargo run.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const acorn = require('acorn');
const {DatabaseSync} = require('node:sqlite');
const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'frontend/chat.html'), 'utf8');
const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]).find(s => s.includes('function renderHistory'));
assert.ok(script);
const tree = acorn.parse(script, {ecmaVersion:'latest'});
const functions = new Map(tree.body.filter(n => n.type === 'FunctionDeclaration').map(n => [n.id.name, script.slice(n.start, n.end)]));
const names = ['chatT','closeSessionMcp','historyT','historyQuery','historyKey','historyNotice','historyLabels','saveHistoryScroll','pauseHistory','setSide','toggleSide','setHistorySource','scheduleHistory','historyKeydown','chatKeydown','loadList','markHistoryText','historyItem','renderHistory','openS','addMsg','renderAssistant','scrollBottom'];
const state = tree.body.filter(n => n.type === 'VariableDeclaration' && n.start < script.indexOf('function historyT') && n.declarations.some(d => /^(history|loadListGen)/.test(d.id.name)));
const registrations = script.slice(script.indexOf('    const historyInput ='), script.indexOf('    const chatCommands ='));
const plain = value => JSON.parse(JSON.stringify(value));
class Element {
  constructor(document, tag = 'div') {
    this.ownerDocument = document; this.tagName = tag; this.children = []; this.dataset = {}; this.attributes = {};
    this.className = ''; this.value = ''; this._text = ''; this.scrollTop = 0; this.scrollHeight = 900; this.listeners = {};
    this.hidden = false; this.inert = false; this.isConnected = true;
    this.classList = {contains:name=>this.className.split(' ').includes(name),add:name=>{this.className+=' '+name;},remove:name=>{this.className=this.className.split(' ').filter(c=>c!==name).join(' ');}};
  }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  set textContent(value) { this._text = String(value); this.children = []; }
  set innerHTML(value) {
    assert.ok(value === '' || value === '<div class="role"></div><div class="c"></div>', 'Only static message shell may use innerHTML');
    this.replaceChildren();
    if (value) for (const name of ['role','c']) { const child=this.ownerDocument.createElement('div');child.className=name;this.append(child); }
  }
  append(...children) {
    for (const child of children) {
      if (child.tagName === '#fragment') { this.append(...[...child.children]); child.children=[]; continue; }
      if (child.parentElement) child.parentElement.children=child.parentElement.children.filter(c=>c!==child);
      child.parentElement=this;this.children.push(child);
    }
  }
  appendChild(child) { this.append(child); }
  replaceChildren(...children) { for(const c of this.children)c.parentElement=null;this.children=[];this._text='';this.append(...children); }
  get childNodes() { return this.children; }
  setAttribute(name,value) { this.attributes[name]=String(value); }
  getAttribute(name) { return this.attributes[name]; }
  contains(child) { return child === this || this.children.some(c=>c.contains(child)); }
  matches(selector) {
    if(selector.startsWith('#'))return this.id === selector.slice(1);
    if(selector.startsWith('.'))return this.classList.contains(selector.slice(1));
    const index = selector.match(/^\[data-message-index="(\d+)"\]$/);
    if(index)return String(this.dataset.messageIndex) === index[1];
    return this.tagName === selector;
  }
  querySelectorAll(selector) {
    const parts=selector.split(' '),last=parts.pop();
    return this.children.flatMap(c=>[c,...c.querySelectorAll('*')]).filter(c=>(last==='*'||c.matches(last)) && (!parts.length || c.closest(parts.join(' '))));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) { for(let node=this;node;node=node.parentElement)if(node.matches(selector))return node;return null; }
  focus() { if(this.closest('.slist')?.inert)return; this.ownerDocument.activeElement=this; }
  select() { this.selected=true; }
  scrollIntoView() { this.scrolled=true; }
  addEventListener(name,fn) { (this.listeners[name] ||= []).push(fn); }
  dispatch(name,event={}) { event.target ||= this; for(const fn of this.listeners[name]||[])fn(event); }
  click() { if(this.disabled)return;const e={stopPropagation(){this.stopped=true;}};this.onclick?.(e);if(!e.stopped)this.parentElement?.onclick?.(e); }
}
function harness(privateSlot = '') {
  const document={activeElement:null,createElement(tag){return new Element(this,tag);},createDocumentFragment(){return new Element(this,'#fragment');},createTextNode(text){const e=new Element(this,'#text');e.textContent=text;return e;}};
  document.addEventListener=()=>{};
  const body=document.createElement('body');
  document.getElementById=id=>body.querySelector('#'+id);
  document.querySelector=selector=>body.querySelector(selector);
  document.querySelectorAll=selector=>body.querySelectorAll(selector);
  const add=(id,parent=body,tag='div')=>{const e=document.createElement(tag);e.id=id;parent.append(e);return e;};
  const side=add('side');side.className='side';const tabs=add('history-tabs',side);
  for(const name of ['action','chat'])add('history-'+name,tabs,'button');
  const input=add('history-search',side,'input');add('history-notice',side).hidden=true;add('history-retry',side,'button').hidden=true;
  const list=add('slist',side);list.className='slist';
  add('settings-view').hidden=true;add('inp');add('msgs');add('retrieval-panel');
  add('session-mcp-panel').hidden=true;add('mcp-info',body,'button');
  const profile=add('profile');profile.options=[];profile.add=option=>profile.options.push(option);
  const calls=[],opened=[],timers=new Map();let timer=0,transport=async()=>({rows:[],hasMore:false,unsupportedCount:0});
  const context=vm.createContext({document,window:{},console,Map,Promise,
    setTimeout(fn,delay){const id=++timer;timers.set(id,{fn,delay});return id;},clearTimeout:id=>timers.delete(id),
    invoke:async(command,args)=>{calls.push({command,args:plain(args||{})});return transport(command,args);},
    updateControls(){},showError(error){if(error)throw Error(error);},botPendingBlocksSend:()=>context.botPending||false,
    openS:(...args)=>opened.push(args),newSession:async()=>{},showSettings(){},showChat(){},
    refreshProfiles:async()=>{},profileInfo(){},progressReset(){},
    messageTasks:{reset(){},restore:async()=>{}},artifacts:{reset(){},load:async()=>{}},
    MarkdownView:{artifactBlocks:()=>[],render:async element=>{element.textContent='rendered';}},
  });
  vm.runInContext(`let sid=null,busy=false,taskBusy=false,profileSwitching=false,requestId=null,bot=null,actionSession=false,actionContext=null,profileSnapshot=null;
    const botConvs=new Map();\n${state.map(n=>script.slice(n.start,n.end)).join('\n')}`,context);
  vm.runInContext(fs.readFileSync(path.join(root,'frontend/window-interactions.js'),'utf8'),context);
  context.WindowInteractions=context.window.WindowInteractions;
  context.chatConfig={};
  const commands=tree.body.find(n=>n.type==='VariableDeclaration'&&n.declarations.some(d=>d.id.name==='chatCommands'));
  const selected=names.filter(name=>!['openS','addMsg','scrollBottom'].includes(name)).map(name=>functions.get(name));
  vm.runInContext(selected.join('\n').replace('/* @pro-slot chat-pro-6 *//* @end-pro-slot chat-pro-6 */',privateSlot)+'\n'+script.slice(commands.start,commands.end)+'\n'+registrations,context);
  const run=code=>vm.runInContext(code,context,{timeout:1000});
  return {document,context,input,list,side,calls,opened,timers,run,
    get:id=>document.getElementById(id),setTransport:fn=>transport=fn,
    async flush(delay=180){const found=[...timers].find(([,t])=>t.delay===delay);assert.ok(found,'timer '+delay);timers.delete(found[0]);found[1].fn();await settle();},
    realOpen(){vm.runInContext(['openS','addMsg','scrollBottom'].map(n=>functions.get(n)).join('\n'),context);},
  };
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {resolve,reject,promise};};
const response=(id,source='chat',extra={})=>({rows:[{id,title:'标题 Translation',source,createdAt:1,updatedAt:new Date(2026,9,25,12).getTime(),messageIndex:2,snippet:'正文 <img src=x> Translation',...extra}],hasMore:false,unsupportedCount:0});
const event=(key,target,extra={})=>({key,target,prevented:false,preventDefault(){this.prevented=true;},stopPropagation(){this.stopped=true;},...extra});
let checks=0;
async function check(name,fn){await fn();checks++;console.log('PASS '+name);}
(async()=>{
  await check('literal highlights are text-only and default rows have no summary',async()=>{
    const h=harness();h.input.value='tion';h.setTransport(async()=>response('one'));
    await h.run('loadList()');
    assert.equal(h.list.querySelectorAll('mark').length,2);
    assert.equal(h.list.querySelectorAll('img').length,0);
    assert.match(h.list.textContent,/<img src=x>/);
    h.input.value='';await h.run('loadList()');assert.equal(h.list.querySelectorAll('.history-snippet').length,0);
    h.run(`markHistoryText(document.getElementById('history-notice'),'😀ÄA a %_', 'a')`);
    assert.equal(h.get('history-notice').querySelectorAll('mark').length,2);
  });
  await check('source tabs preserve query and independent scroll positions',async()=>{
    const h=harness();h.input.value='翻译';h.setTransport(async(_,args)=>response(args.source,args.source));
    await h.run('loadList()');h.list.scrollTop=120;
    h.run("setHistorySource('action')");await settle();assert.equal(h.list.scrollTop,0);
    assert.equal(h.input.value,'翻译');assert.equal(h.list.children[0].dataset.id,'action');h.list.scrollTop=45;
    h.run("setHistorySource('chat')");await settle();assert.equal(h.list.scrollTop,120);
    h.run("setHistorySource('action')");await settle();assert.equal(h.list.scrollTop,45);
    assert.equal(h.get('history-action').getAttribute('aria-selected'),'true');
  });
  await check('selection titles remove only one display quote prefix without changing saved data or chat titles',async()=>{
    const h=harness();const rows=['> Translate this','> > literal quote','a > b','> '].map((title,i)=>response(String(i),'action',{title}).rows[0]);
    h.run("historySource='action'");h.setTransport(async()=>({rows}));await h.run('loadList()');
    assert.deepEqual(h.list.querySelectorAll('.title').map(e=>e.textContent),['Translate this','> literal quote','a > b','(无标题)']);
    assert.equal(h.list.querySelector('.title').title,'Translate this');assert.equal(rows[0].title,'> Translate this');
    h.run("historySource='chat'");h.setTransport(async()=>response('chat','chat',{title:'> keep this'}));await h.run('loadList()');
    assert.equal(h.list.querySelector('.title').textContent,'> keep this');
  });
  await check('local activity dates sort newest first, count entries and default only the latest populated day open',async()=>{
    const h=harness(),time=(day,hour)=>new Date(2026,9,day,hour).getTime();
    const rows=[response('older','chat',{createdAt:time(27,12),updatedAt:time(23,23)}).rows[0],response('newer','chat',{createdAt:1,updatedAt:time(25,1)}).rows[0],response('newest','chat',{updatedAt:time(25,22)}).rows[0]];
    h.setTransport(async()=>({rows}));await h.run('loadList()');
    const groups=h.list.querySelectorAll('.history-day');assert.deepEqual(groups.map(e=>e.dataset.day),['2026-10-25','2026-10-23']);
    assert.deepEqual(groups.map(e=>e.open),[true,false]);assert.deepEqual(groups.map(e=>e.querySelector('.history-count').textContent),['(2)','(1)']);
    assert.deepEqual(h.list.querySelectorAll('.sitem').map(e=>e.dataset.id),['newest','newer','older']);
    groups[0].open=false;groups[1].open=true;await h.run('loadList()');assert.deepEqual(h.list.querySelectorAll('.history-day').map(e=>e.open),[false,true]);
    h.context.e=event('ArrowDown',h.input);h.run('historyKeydown(e)');assert.equal(h.document.activeElement.closest('.sitem').dataset.id,'older');
    h.input.value='title';await h.run('loadList()');assert.equal(h.list.querySelectorAll('.history-day').length,0);assert.equal(h.list.querySelectorAll('.sitem').length,3);
    h.input.value='';await h.run('loadList()');assert.deepEqual(h.list.querySelectorAll('.history-day').map(e=>e.open),[false,true]);
    h.run("setHistorySource('action')");h.setTransport(async()=>response('action','action'));await settle();await h.run('loadList()');
    assert.equal(h.list.querySelector('.history-day').open,true,'other tab starts independently');
    h.run("setHistorySource('chat')");h.setTransport(async()=>({rows}));await settle();await h.run('loadList()');
    assert.deepEqual(h.list.querySelectorAll('.history-day').map(e=>e.open),[false,true]);
  });
  await check('one in-flight request, debounce and latest-only tab/query painting',async()=>{
    const h=harness(),first=deferred(),second=deferred();
    h.setTransport((_,args)=>args.query==='first'?first.promise:second.promise);
    h.input.value='first';const loading=h.run('loadList()');
    h.input.value='second';h.input.dispatch('input');h.input.value='final';h.input.dispatch('input');
    await h.flush();assert.equal(h.calls.length,1);assert.equal(h.list.inert,true);
    first.resolve(response('stale'));await settle();assert.equal(h.calls.length,2);assert.equal(h.calls[1].args.query,'final');
    assert.equal(h.list.children.length,0);second.resolve(response('fresh'));await loading;
    assert.equal(h.list.querySelector('.sitem').dataset.id,'fresh');assert.equal(h.list.inert,false);
  });
  await check('IME suppresses requests and navigation until compositionend',async()=>{
    const h=harness();h.input.value='中';h.input.dispatch('compositionstart');h.input.dispatch('input');
    await h.run('loadList()');assert.equal(h.calls.length,0,'background refresh cannot search IME preedit');
    assert.equal(h.timers.size,0);h.context.e=event('Enter',h.input,{isComposing:true});h.run('historyKeydown(e)');assert.equal(h.context.e.prevented,false);
    h.input.value='中文';h.input.dispatch('compositionend');await h.flush();assert.equal(h.calls.length,1);assert.equal(h.calls[0].args.query,'中文');
  });
  await check('hide invalidates pending response; Ctrl+K and Escape restore composer focus',async()=>{
    const h=harness(),pending=deferred();h.setTransport(()=>pending.promise);h.get('inp').focus();
    h.context.e=event('k',h.get('inp'),{ctrlKey:true});h.run('chatKeydown(e)');assert.equal(h.document.activeElement,h.input);assert.equal(h.input.selected,true);
    h.run('setSide(false)');pending.resolve(response('late'));await settle();assert.equal(h.list.children.length,0);assert.equal(h.document.activeElement,h.get('inp'));
    h.setTransport(async()=>response('new'));h.run('setSide(true)');await settle();h.input.value='word';h.input.focus();
    h.context.e=event('Escape',h.input);h.run('historyKeydown(e)');await settle();assert.equal(h.input.value,'');assert.equal(h.side.hidden,false);
    h.context.e=event('Escape',h.input);h.run('historyKeydown(e)');assert.equal(h.side.hidden,true);
  });
  await check('busy/pending guards and keyboard activation never send or open stale rows',async()=>{
    const h=harness();h.input.value='tion';h.setTransport(async()=>response('one'));await h.run('loadList()');
    const button=h.list.querySelector('.history-open');button.click();assert.deepEqual(plain(h.opened),[['one',{messageIndex:2}]]);h.opened.length=0;
    h.run('busy=true');button.click();assert.equal(h.opened.length,0);assert.match(h.get('history-notice').textContent,/任务/);h.run('busy=false');
    h.context.e=event('ArrowDown',h.input);h.run('historyKeydown(e)');assert.equal(h.document.activeElement,button);
    h.context.e=event('Enter',h.input);h.run('historyKeydown(e)');assert.equal(h.context.e.prevented,true);assert.equal(h.opened.length,1);
    h.input.value='new';h.input.dispatch('input');button.click();assert.equal(h.opened.length,1);
  });
  await check('error, empty, truncation, partial data and retry are distinct',async()=>{
    const h=harness();h.setTransport(async()=>{throw Error('fixture failure');});await h.run('loadList()');
    assert.equal(h.get('history-retry').hidden,false);assert.match(h.get('history-notice').textContent,/无法搜索/);
    h.setTransport(async()=>({rows:[],hasMore:true,unsupportedCount:2}));h.input.value='not found';await h.run('loadList()');
    assert.match(h.get('history-notice').textContent,/未找到.*50.*旧历史/);assert.equal(h.get('history-retry').hidden,true);
  });
  await check('delete is guarded, does not open a row and keeps keyboard focus on refresh',async()=>{
    const h=harness();h.input.value='tion';h.setTransport(async()=>response('one'));await h.run('loadList()');
    const del=h.list.querySelector('.delete');del.focus();await h.run('loadList()');
    assert.equal(h.document.activeElement,h.list.querySelector('.delete'));
    h.run('profileSwitching=true');h.list.querySelector('.delete').click();await settle();assert.equal(h.calls.filter(c=>c.command==='delete_session').length,0);
    h.run('profileSwitching=false');h.list.querySelector('.delete').click();await settle();
    assert.equal(h.calls.filter(c=>c.command==='delete_session').length,1);assert.equal(h.opened.length,0);assert.equal(h.input.value,'tion');
  });
  await check('settings view suppresses search and Ctrl+K; late failures cannot replace the current tab',async()=>{
    const h=harness(),old=deferred();h.input.value='word';h.setTransport(()=>old.promise);const loading=h.run('loadList()');
    h.run('pauseHistory()');h.get('settings-view').hidden=false;
    await h.run('loadList()');assert.equal(h.calls.length,1);
    h.context.e=event('k',h.get('inp'),{ctrlKey:true});h.run('chatKeydown(e)');assert.equal(h.context.e.prevented,false);
    old.reject(Error('old failure'));await loading;assert.equal(h.get('history-retry').hidden,true);
  });
  await check('chat catalog is bilingual and missing keys use explicit fallback, not bracket text',async()=>{
    const h=harness();h.context.window.navigator={language:'en-US'};
    vm.runInContext(fs.readFileSync(path.join(root,'frontend/i18n.js'),'utf8'),h.context);
    h.context.I18n=h.context.window.I18n;
    vm.runInContext(fs.readFileSync(path.join(root,'frontend/i18n-messages.js'),'utf8'),h.context);
    vm.runInContext(script.slice(script.indexOf('    const chatMessages ='),script.indexOf('    const invoke =')),h.context);
    await h.context.window.I18n.ready();assert.equal(h.run("chatT('missing','fallback')"),'fallback');
    h.run('historyLabels()');assert.equal(h.get('history-chat').textContent,'Chats');assert.equal(h.input.placeholder,'Search history');
    h.context.window.__TAURI__={core:{invoke:async()=>({requested:'zh-CN',effective:'zh-CN'})}};
    await h.context.window.I18n.refresh();h.run('historyLabels()');assert.equal(h.get('history-chat').textContent,'聊天');
    for(const match of html.matchAll(/data-i18n(?:-[\w-]+)?="([^"]+)"/g))assert.notEqual(h.context.window.I18n.t(match[1]),'['+match[1]+']',match[1]);
  });
  await check('private slot navigation stays outside both tab/query filters',async()=>{
    // Synthetic extension only: do not load private services/data or execute builds.
    const slot=`const item=document.createElement('div');item.className='sitem';item.dataset.botId='fixture-bot';item.textContent='private navigation';frag.append(item);nextBotConvs=new Map([['fixture-bot',[]]]);`;
    const h=harness(slot);h.input.value='unmatched';h.setTransport(async()=>({rows:[],hasMore:false}));
    for(const source of ['action','chat']){h.run(`historySource='${source}'`);await h.run('loadList()');assert.match(h.list.textContent,/private navigation/);assert.match(h.list.textContent,/不参与搜索/);}
  });
  await check('real openS waits for Markdown, restores original index and preserves normal bottom scroll',async()=>{
    const h=harness();h.realOpen();const markdown=deferred();h.context.MarkdownView.render=()=>markdown.promise;
    h.setTransport(async command=>command==='get_session'?{id:'one',source:'action',messages:[{role:'system',content:'hidden'},{role:'user',content:'question'},{role:'assistant',content:'answer'}]}:{rows:[]});
    const opening=h.run("openS('one',{messageIndex:2})");await settle();assert.equal(h.run('busy'),true);
    markdown.resolve();await opening;const target=h.document.querySelector('#msgs [data-message-index="2"]');
    assert.equal(target.scrolled,true);assert.equal(target.classList.contains('history-hit'),true);assert.equal(h.run('actionSession'),true);
    await h.run("openS('one')");assert.equal(h.get('msgs').scrollTop,900);
  });
  await check('production SELECT is parameterized, unlimited before matching, stable and read-only',async()=>{
    const rust=fs.readFileSync(path.join(root,'src-tauri/src/session.rs'),'utf8');
    const sql=rust.match(/const SEARCH_ROWS_SQL: &str = "([\s\S]*?)";/)[1];
    assert.doesNotMatch(sql,/LIMIT/i);assert.match(sql,/source=\?1/);assert.match(sql,/updated_at DESC,id DESC/);
    assert.match(rust,/SQLITE_OPEN_READ_ONLY/);assert.doesNotMatch(rust.slice(rust.indexOf('pub fn search_sessions_at'),rust.indexOf('fn search_snippet')),/migrate\(|execute\(/);
    const scratch=path.join(root,'.amp/in');assert.match(fs.readFileSync(path.join(root,'.git/info/exclude'),'utf8'),/^\/\.amp\/in\/$/m);
    const directory=fs.mkdtempSync(path.join(scratch,'history-query-')),database=path.join(directory,'fixture.db');
    let writer,reader;
    try{
      writer=new DatabaseSync(database);writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,source TEXT,created_at INTEGER,updated_at INTEGER,messages TEXT,future TEXT DEFAULT 'keep')");
      const insert=writer.prepare('INSERT INTO sessions(id,title,source,created_at,updated_at,messages) VALUES (?,?,?,1,?,?)');
      for(let i=0;i<125;i++)insert.run('id-'+i,'title','chat',i,JSON.stringify([{role:'assistant',content:i===0?'old 中文 needle':'other'}]));
      reader=new DatabaseSync(database,{readOnly:true});const rows=reader.prepare(sql).all('chat');assert.equal(rows.length,125);assert.match(rows.at(-1).messages,/needle/);
      assert.equal(reader.prepare(sql).all("chat' OR 1=1 --").length,0);
      writer.exec('BEGIN IMMEDIATE');insert.run('pending','title','chat',999,'[]');assert.equal(reader.prepare(sql).all('chat').length,125);writer.exec('ROLLBACK');
      assert.throws(()=>reader.exec('DELETE FROM sessions'));assert.equal(reader.prepare('SELECT future FROM sessions LIMIT 1').get().future,'keep');
      // Validate the raw JSON regression fixture itself without claiming Rust ran.
      const fixture=rust.match(/let original = r#"(\[\{"role":"system"[\s\S]*?)"#;/)[1];assert.match(JSON.parse(fixture)[1].content,/翻译 Translation/);
    }finally{reader?.close();writer?.close();fs.rmSync(directory,{recursive:true,force:true});}
  });
  assert.match(html,/\.sitem:focus-within \.delete/);assert.match(html,/@media \(hover:none\), \(pointer:coarse\)/);
  assert.match(html,/flex:0 0 28px/);assert.match(html,/white-space:nowrap/);
  console.log(`PASS ${checks} history search checks (mock controller + isolated Node SQLite; no Rust/UI execution)`);
})().catch(error=>{console.error(error);process.exitCode=1;});
