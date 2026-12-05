'use strict';
// Notes-mode of ArtifactPanel against a mocked DOM/IPC. No real app required.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const tick=()=>new Promise(r=>setImmediate(r));
class Element {
  constructor(tag='div',attributes={}) {
    this.tagName=tag.toUpperCase();this.attributes={...attributes};this.id=attributes.id||'';
    this.type=attributes.type||'';this.value='';this.checked=false;
    this.disabled=Object.hasOwn(attributes,'disabled');this.hidden=Object.hasOwn(attributes,'hidden');
    this.textContent='';this.className=attributes.class||'';this.children=[];this.listeners={};
    this.style={};this.scrollTop=0;this.clientWidth=800;this.parentElement=null;this.ownerDocument=null;
    this.dataset=Object.fromEntries(Object.entries(attributes).filter(([key])=>key.startsWith('data-')).map(([key,value])=>[key.slice(5).replace(/-([a-z])/g,(_,l)=>l.toUpperCase()),value]));
    this.classList={
      add:(...names)=>{this.className=[...new Set([...this.className.split(/\s+/).filter(Boolean),...names])].join(' ');},
      contains:name=>this.className.split(/\s+/).includes(name),
      remove:(...names)=>{this.className=this.className.split(/\s+/).filter(name=>!names.includes(name)).join(' ');},
      toggle:(name,force)=>{const on=force===undefined?!this.classList.contains(name):force;on?this.classList.add(name):this.classList.remove(name);return on;}
    };
  }
  setAttribute(key,value){this.attributes[key]=String(value);if(key==='id'||key==='title')this[key]=String(value);}
  getAttribute(key){return this.attributes[key]??null;}
  removeAttribute(key){delete this.attributes[key];}
  addEventListener(type,listener){this.listeners[type]=listener;}
  removeEventListener(type){delete this.listeners[type];}
  dispatchEvent(event){event.target=this;const handler=this.listeners[event.type]||this['on'+event.type];handler?.(event);}
  setPointerCapture(){} releasePointerCapture(){} hasPointerCapture(){return false;}
  getBoundingClientRect(){return{left:0,top:0,right:800,bottom:600,width:800,height:600};}
  append(...children){for(const child of children){if(child instanceof Element)child.parentElement=this;this.children.push(child);}}
  replaceChildren(...children){for(const child of this.children)if(child instanceof Element)child.parentElement=null;this.children=[];this.append(...children);}
  get lastElementChild(){return this.children.filter(c=>c instanceof Element).at(-1);}
  get options(){return this.children.filter(c=>c.tagName==='OPTION');}
  add(option){this.append(option);}
  set innerHTML(value){
    this.html=value;this.children=[];const stack=[this];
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
  get innerHTML(){return this.html||'';}
  matches(selector){
    if(selector.includes(','))return selector.split(',').some(part=>this.matches(part.trim()));
    const attribute=selector.match(/^(\w+)?\[([\w-]+)(?:=["']?([^"'\]]+)["']?)?\]$/);
    if(attribute){
      const dataKey=attribute[2].startsWith('data-')?attribute[2].slice(5).replace(/-([a-z])/g,(_,l)=>l.toUpperCase()):null;
      const value=dataKey?this.dataset[dataKey]:this.getAttribute(attribute[2]);
      return(!attribute[1]||this.tagName===attribute[1].toUpperCase())&&(attribute[3]===undefined?value!==undefined&&value!==null:value===attribute[3]);
    }
    if(selector.startsWith('#'))return this.id===selector.slice(1);
    if(selector.startsWith('.'))return this.classList.contains(selector.slice(1));
    return selector==='*'||this.tagName.toLowerCase()===selector;
  }
  closest(selector){for(let node=this;node;node=node.parentElement)if(node.matches(selector))return node;return null;}
  contains(node){for(let el=this;el;el=el.parentElement)if(el===node)return true;return false;}
  querySelectorAll(selector){
    if(selector.includes(','))return[...new Set(selector.split(',').flatMap(part=>this.querySelectorAll(part.trim())))];
    const parts=selector.split(/\s+/);
    if(parts.length>1){let matches=[this];for(const part of parts)matches=matches.flatMap(node=>node.querySelectorAll(part));return matches;}
    const nodes=this.children.filter(c=>c instanceof Element).flatMap(c=>[c,...c.querySelectorAll('*')]);
    return nodes.filter(c=>c.matches(selector));
  }
  querySelector(selector){return this.querySelectorAll(selector)[0]||null;}
  focus(){this.ownerDocument.activeElement=this;return this.onfocus?.();}
  setSelectionRange(){}
  click(){return this.onclick?.();}
}
const source=fs.readFileSync(path.join(__dirname,'../frontend/artifacts.js'),'utf8');
function harness({sessionId='s1',edition='pro',notes=[],artifacts=[]}={}) {
  const calls=[];let noteSeq=0;
  const store=new Map(notes.map(n=>[n.id,{...n}]));
  const rendered=[];
  const invoke=async(command,args={})=>{
    calls.push({command,args:{...args}});
    switch(command){
      case 'list_notes':return[...store.values()].sort((a,b)=>b.mtimeMs-a.mtimeMs).map(n=>({id:n.id,title:n.title,preview:n.body.slice(0,40),mtimeMs:n.mtimeMs}));
      case 'read_note':{const n=store.get(args.id);if(!n)throw'笔记不存在或无法读取';return{...n,created:'2026-10-29T00:00:00Z'};}
      case 'create_note':{if(args.text===undefined)throw'missing text';const id='n'+String(100+noteSeq++)+'-0';const n={id,title:args.text.split('\n').find(l=>l.trim())?.replace(/^#\s*/,'')||'',body:args.text,mtimeMs:1000+noteSeq};store.set(id,n);return{...n,created:'2026-10-29T00:00:00Z'};}
      case 'write_note':{const n=store.get(args.id);if(!n)throw'笔记不存在或无法读取';n.body=args.text;n.title=args.text.split('\n').find(l=>l.trim())?.replace(/^#\s*/,'')||'';return{...n};}
      case 'delete_note':if(!store.delete(args.id))throw'笔记不存在或无法删除';return null;
      case 'list_artifacts':return artifacts;
      case 'read_artifact':return artifacts.find(a=>a.id===args.id)?.data||{kind:'markdown',text:'# 产物\n\n内容'};
      case 'open_artifact':return null;
      default:throw'Unexpected IPC: '+command;
    }
  };
  const workspace=new Element('main'),button=new Element('button'),errors=[];
  const noteEvents=[];
  const I18n={t:k=>k,bind:(el,k,v,attr)=>{attr?el.setAttribute(attr,k):el.textContent=k;el.setAttribute('data-i18n',k);},subscribe(){},apply(){},error:e=>String(e&&e.message||e),number:n=>String(n)};
  const window={__TAURI__:{core:{invoke},event:{listen:async(name,handler)=>{if(name==='notes-changed')noteEvents.push(handler);}}},I18n,
    Modules:{snapshot:{edition},subscribe(){}},
    MarkdownView:{render:async(el,text)=>{rendered.push(text);el.textContent='MD:'+text;}},
    Option:function(text,value){const el=new Element('option');el.textContent=text;el.value=value;return el}};
  const document={activeElement:null,createElement:tag=>{const el=new Element(tag);el.ownerDocument=document;return el;}};
  workspace.ownerDocument=button.ownerDocument=document;
  window.document=document;window.I18n=I18n;
  const context=vm.createContext({window,document,I18n,MarkdownView:window.MarkdownView,Option:window.Option,TextEncoder,console,setTimeout,clearTimeout,setInterval,clearInterval});
  vm.runInContext(source,context);
  const panel=context.window.ArtifactPanel.mount({workspace,button,getSessionId:()=>sessionId,onError:e=>errors.push(e)});
  return{panel,workspace,button,calls,errors,store,rendered,noteEvents,
    emit:(id,kind='clipboard')=>Promise.all(noteEvents.map(handler=>handler({payload:{id,kind}}))),
    el:sel=>workspace.querySelector(sel),
    flush:async()=>{await tick();await tick();}};
}
(async()=>{
  const markdown=fs.readFileSync(path.join(__dirname,'../frontend/markdown.js'),'utf8');
  const mdContext=vm.createContext({mermaid:{initialize(){}},window:{},document:{}});
  vm.runInContext(markdown.replace(/^import .*;\r?\n/,'').replace(/export /g,''),mdContext);
  const blocks=text=>JSON.parse(JSON.stringify(vm.runInContext('artifactBlocks('+JSON.stringify(text)+')',mdContext)));
  const answer='说明\r\n````markdown\r\n# 文档\r\n```mermaid\r\ngraph TD; A-->B\r\n```\r\n````\r\n~~~json\r\n{"x":2}\r\n~~~\r\n```mermaid\r\ngraph TD; B-->C';
  const extracted=blocks(answer);
  assert.equal(extracted.length,2,'nested fences stay in document; unfinished output is not collected');
  assert.equal(extracted[0].language,'markdown');
  assert.ok(extracted[0].text.includes('```mermaid\r\ngraph TD; A-->B'));
  assert.equal(extracted[1].text,'{"x":2}');
  assert.ok(answer.slice(extracted[0].start,extracted[0].end).endsWith('````\r'));
  assert.equal(blocks('ordinary **answer**').length,0,'ordinary prose stays in chat');

  let inline=harness({edition:'core',artifacts:[{id:9,path:'disk.md',size:10}]});
  const ids=inline.panel.registerMessage('s1','2',blocks('```mermaid\ngraph TD; A-->B\n```\n```markdown\n# 报告\n```\n```html\n<script>alert(1)</script>\n```'));
  await inline.panel.load('s1',true);
  assert.equal(inline.el('.artifact-files').options.length,4,'disk and answer artifacts share the selector');
  await inline.panel.open(ids[0]);
  assert.ok(inline.rendered.includes('```mermaid\ngraph TD; A-->B\n```'),'inline diagram routed to diagram renderer');
  inline.el('.artifact-raw').click();await inline.flush();
  assert.equal(inline.el('.artifact-preview pre').textContent,'graph TD; A-->B','diagram source available');
  assert.equal(inline.el('.artifact-open').disabled,true,'inline output is not passed to OS');
  await inline.panel.open(ids[2]);
  assert.equal(inline.el('.artifact-preview pre').textContent,'<script>alert(1)</script>','HTML is inert text');
  assert.equal(inline.calls.filter(c=>c.command==='read_artifact').length,0,'message IDs never passed to file IPC');
  inline.panel.registerMessage('s1','2',blocks('```mermaid\ngraph TD; B-->C\n```'));
  await inline.panel.load('s1',true);
  assert.equal(inline.el('.artifact-files').options.length,2,'same message update replaces previous outputs');
  inline.el('.artifact-close').click();await inline.panel.load('s1',true);
  assert.equal(inline.el('#artifact-panel').hidden,true,'refresh respects explicit close');
  await inline.panel.open(ids[0]);
  assert.equal(inline.el('#artifact-panel').hidden,false,'chat entry explicitly reopens panel');
  inline.panel.reset();await inline.panel.load('s1',true);
  assert.equal(inline.el('.artifact-files').options.length,1,'reset clears answer-derived outputs');
  inline.panel.registerMessage('s1','2',blocks('```mermaid\ngraph TD; B-->C\n```'));
  await inline.panel.load('s1',true);
  assert.equal(inline.el('.artifact-files').options.length,2,'history can reconstruct from original saved answer');
  assert.equal(inline.panel.registerMessage('other','2',extracted).length,0,'foreign session ignored');

  let h=harness({notes:[{id:'n1-0',title:'旧笔记',body:'# 旧笔记\n\n内容',mtimeMs:5}]});
  await h.flush();
  assert.equal(h.calls.some(c=>c.command==='list_notes'),true,'mount lists notes');
  assert.equal(h.button.hidden,false,'panel button visible when only notes exist');
  h.el('[data-mode="notes"]').click();await h.flush();
  assert.equal(h.el('.notes-controls').hidden,false,'notes controls shown');
  assert.equal(h.el('.notes-files').options.length,1,'one note option');
  const openEditor=h.el('.note-editor');
  assert.ok(openEditor,'selected note opens directly in the editor');
  assert.equal(openEditor.value,'# 旧笔记\n\n内容','editor holds the note body');

  h=harness({notes:[{id:'n3-0',title:'T',body:'old',mtimeMs:5}]});
  h.el('[data-mode="notes"]').click();await h.flush();
  const editor=h.el('.note-editor');assert.ok(editor,'editor appears without an explicit edit toggle');
  editor.value='new body';editor.oninput();await sleep(350);
  assert.equal(h.calls.find(c=>c.command==='write_note')?.args.text,'new body','debounced autosave writes');
  assert.equal(h.store.get('n3-0').body,'new body','store updated');
  const renderEl=h.el('.note-render');assert.ok(renderEl,'render element present');
  editor.dispatchEvent({type:'blur'});
  await h.flush();
  assert.equal(renderEl.hidden,false,'blur swaps to rendered view');
  assert.equal(editor.hidden,true,'editor hidden while rendered');
  assert.equal(renderEl.textContent,'MD:new body','rendered current text on blur');
  renderEl.onclick();await h.flush();
  assert.equal(editor.hidden,false,'click on render refocuses source');
  assert.equal(renderEl.hidden,true,'render hidden while editing');

  const grip=h.el('.artifact-resize');
  assert.ok(grip,'resize grip present');
  grip.dispatchEvent({type:'pointerdown',button:0,isPrimary:true,pointerId:1,clientX:600,preventDefault(){}});
  grip.listeners.pointermove({pointerId:1,clientX:400});
  assert.equal(h.el('#artifact-panel').style.width,'400px','drag resizes panel width');
  grip.listeners.pointermove({pointerId:1,clientX:790});
  assert.equal(h.el('#artifact-panel').style.width,'240px','clamped to minimum');
  grip.listeners.pointermove({pointerId:1,clientX:50});
  assert.equal(h.el('#artifact-panel').style.width,'640px','clamped to maximum');
  grip.listeners.pointerup({pointerId:1});
  grip.dispatchEvent({type:'pointerdown',button:0,isPrimary:true,pointerId:1,detail:2,preventDefault(){}});
  assert.equal(h.el('#artifact-panel').style.width,'','double-tap resets to default width');

  h=harness({});
  h.el('[data-mode="notes"]').click();await h.flush();
  assert.equal(h.el('.artifact-preview .artifact-notice')?.textContent,'notes.empty','empty state notice');
  h.el('.notes-new').click();await h.flush();
  const draft=h.el('.note-editor');assert.ok(draft,'draft editor');
  let resolveCreate;const original=2;
  draft.value='# 新标题\n\ntext';draft.oninput();
  draft.value+=' more';draft.oninput();
  await h.flush();await sleep(20);
  const creates=h.calls.filter(c=>c.command==='create_note');
  assert.equal(creates.length,1,'fast double input creates exactly one note');
  assert.equal('sourceSession' in creates[0].args,false,'no provenance field sent');
  await sleep(350);
  assert.ok(h.calls.some(c=>c.command==='write_note'&&c.args.text.includes('more')),'trailing input persisted via write_note');

  h=harness({artifacts:[{id:9,path:'a.md',size:10}]});
  await h.panel.load('s1',true);await h.flush();
  const saveBtn=h.el('.artifact-note');
  assert.equal(saveBtn.hidden,false,'save-as-note offered for markdown artifact');
  saveBtn.onclick();await h.flush();
  const created=h.calls.find(c=>c.command==='create_note');
  assert.equal(created.args.text,'# 产物\n\n内容','artifact text saved');
  assert.equal('sourceSession' in created.args,false,'no provenance field sent');
  assert.equal(h.el('.notes-controls').hidden,false,'switched to notes mode');
  assert.equal(h.el('.note-editor')!==null,true,'new note opened in editor');

  // A generation notification must show the generated file, not leave the panel in notes mode.
  const pendingNote=h.el('.note-editor');pendingNote.value='unsaved note';pendingNote.oninput();
  await h.panel.load('s1',true);await h.flush();
  assert.equal(h.el('.artifact-controls').hidden,false,'generation switches from notes to artifacts');
  assert.equal(h.el('.notes-controls').hidden,true,'notes no longer obscure generated files');
  assert.ok(h.rendered.includes('# 产物\n\n内容'),'generated artifact rendered');
  await sleep(350);
  assert.ok(h.calls.some(c=>c.command==='write_note'&&c.args.text==='unsaved note'),'switch preserves pending note edits');
  h.el('.artifact-close').click();
  await h.panel.load('s1',true);await h.flush();
  assert.equal(h.el('#artifact-panel').hidden,true,'generation respects explicitly closed panel');

  h=harness({notes:[{id:'n5-0',title:'T',body:'x',mtimeMs:5}]});
  h.el('[data-mode="notes"]').click();await h.flush();
  h.el('.notes-delete').click();await h.flush();
  assert.equal(h.store.size,1,'first click only arms');
  h.el('.notes-delete').click();await h.flush();
  assert.equal(h.store.size,0,'second click deletes');
  assert.equal(h.calls.some(c=>c.command==='delete_note'&&c.args.id==='n5-0'),true);

  h=harness({notes:[{id:'n3-0',title:'T',body:'old',mtimeMs:5}]});
  h.el('[data-mode="notes"]').click();await h.flush();
  assert.equal(h.noteEvents.length,1,'panel subscribes to notes-changed');
  h.store.get('n3-0').body='old\n\nappended';
  await h.emit('n3-0');await h.flush();
  assert.equal(h.el('.note-editor').value,'old\n\nappended','background append refreshes the displayed note in place');
  assert.equal(h.el('.notes-files').options.length,1,'list refreshed after append');
  const typing=h.el('.note-editor');
  typing.value='typing';typing.oninput();
  await h.emit('n3-0');await h.flush();
  assert.equal(h.el('.note-editor')===typing,true,'dirty editor element is not replaced');
  assert.equal(h.el('.note-editor').value,'typing','dirty editor content is not clobbered by a background append');
  await sleep(350);

  h=harness({edition:'core',notes:[{id:'n9-0',title:'T',body:'x',mtimeMs:5}]});
  await h.flush();
  assert.equal(h.el('[data-mode="notes"]').hidden,true,'notes mode hidden on core edition');
  assert.equal(h.calls.some(c=>c.command==='list_notes'),false,'no notes IPC on core edition');
  h.el('[data-mode="notes"]').click();await h.flush();
  assert.equal(h.el('.notes-controls').hidden,true,'core cannot enter notes mode');

  console.log('PASS notes panel: mode toggle, list, direct edit, draft race, autosave, live preview, save-as-note, two-step delete, notes-changed live refresh, core edition gating');
})().catch(error=>{console.error(error);process.exitCode=1;});
