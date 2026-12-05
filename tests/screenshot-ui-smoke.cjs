// Mock IPC/DOM regression suite. No native window, image upload or real file writes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {build, defaultOverlay} = require('../scripts/build.cjs');
const scratchRoot = path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT || path.join(__dirname, '../.amp/in'));
fs.mkdirSync(scratchRoot, {recursive:true});
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'screenshot-ui-smoke-'));
const outputDirectory = path.join(scratch, 'pro');
const artifactDirectory = path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR || process.env.ARTIFACT_DIR || path.join(scratch, 'artifacts'));
fs.mkdirSync(artifactDirectory, {recursive:true});
const reportPath = path.join(artifactDirectory, 'screenshot-ui-smoke.json');
fs.rmSync(reportPath, {force:true});
const buildMetadata = build({edition:'pro',output:outputDirectory,overlayPath:process.env.CORE_PRO_FRONTEND_OVERLAY || defaultOverlay,quiet:true});
assert.equal(buildMetadata.edition, 'pro');
const html = fs.readFileSync(path.join(outputDirectory, 'screenshot.html'), 'utf8');
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].map(match => {
  const src = match[1].match(/\bsrc=["']([^"']+)["']/i)?.[1];
  if (!src) return {name:'screenshot.html:inline',source:match[2]};
  assert.match(src, /^[\w.-]+\.js$/, 'Only local built screenshot scripts may execute');
  return {name:src,source:fs.readFileSync(path.join(outputDirectory, src), 'utf8')};
});
for (const name of ['modules.js','extension-registry.js','pro-modules.js']) assert.ok(scripts.some(script => script.name === name), 'Built screenshot loads '+name);
const script = scripts.filter(script => script.name === 'screenshot.html:inline').map(script => script.source).join('\n');
// IPC snapshot fixture only: production Modules and its command protection execute unchanged.
const moduleSnapshot = () => ({revision:1,edition:'pro',development:false,license:{state:'valid'},
  modules:['mcp','local-agents','hermes','obsidian','ocr'].map(id => ({id,available:true,entitled:true,enabled:true,active:true}))});
const tick = () => new Promise(resolve => setImmediate(resolve));
const clone = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve=r; }); return {promise,resolve}; };
const task = (state='selecting',extra={}) => ({taskId:'shot-1',state,rawText:'OCR original',formattedText:'Formatted',warnings:[],width:2400,height:1600,x:-1200,y:0,actionName:'Capture',busy:false,mode:'local',dispatched:false,canSave:['preview','failed'].includes(state),canSaveRaw:['preview','failed'].includes(state),canRetry:state==='failed',...extra});
class Element {
  constructor(id='') { this.id=id; this.hidden=false; this.disabled=false; this.value=''; this.textContent=''; this.listeners={}; this.width=0; this.height=0; }
  addEventListener(name,fn) { this.listeners[name]=fn; }
  setAttribute(key,value) { this[key]=String(value); }
  focus() { this.focused=true; }
  setPointerCapture() {}
  getBoundingClientRect() { return {left:20,top:40,width:1200,height:800}; }
  getContext() { return {clearRect(){},drawImage(){},fillRect(){},strokeRect(){}}; }
  toDataURL() { return 'data:image/png;base64,LOCALONLY'; }
}
async function harness(initial=task()) {
  const elements=new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1],new Element(m[1])]));
  const document={listeners:{},getElementById:id => { assert.ok(elements.has(id),id); return elements.get(id); },createElement:() => new Element(),addEventListener(name,fn){ this.listeners[name]=fn; }};
  const events={},calls=[],timers=new Map(); let timerId=0;
  const handlers={screenshot_get:() => clone(initial),screenshot_image:() => 'data:image/bmp;base64,MOCK',screenshot_ready:() => null,screenshot_select:() => task('preview'),screenshot_cancel:() => null,screenshot_hide:() => null,screenshot_retry:() => task('preview'),screenshot_save:() => task('written')};
  handlers.get_modules = moduleSnapshot;
  handlers.get_ui_locale = () => ({requested:'zh-CN',effective:'zh-CN',systemLocale:'zh-CN'});
  class Image { set src(value) { this.source=value; Promise.resolve().then(() => this.onload?.()); } }
  const window={confirm:() => false,__TAURI__:{core:{invoke:async(name,args) => { assert.ok(handlers[name],name); calls.push({name,args:args === undefined ? undefined : clone(args)}); return handlers[name](args); }},event:{listen:(name,fn) => { const previous=events[name];events[name]=async event=>{await previous?.(event);return fn(event);};return Promise.resolve(() => {}); }}}};
  Object.assign(window, {window,parent:window,document,Image,console,setTimeout:fn => {const id=++timerId;timers.set(id,fn);return id;},clearTimeout:id => timers.delete(id)});
  const context=vm.createContext(window);
  const run=code => vm.runInContext(code,context);
  for (const script of scripts) vm.runInContext(script.source,context,{filename:script.name,timeout:1000});
  await window.Modules.ready(); await tick();
  assert.equal(window.Modules.active('obsidian'), true, 'Real Modules accepts the Pro snapshot fixture');
  return {elements,document,events,calls,handlers,timers,run,get:id => elements.get(id),count:name => calls.filter(c => c.name===name).length};
}
(async() => {
  const h=await harness();
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(imagePoint(620,440,{left:20,top:40,width:1200,height:800},2400,1600))')),{x:1200,y:800});
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(normalizedRegion({x:100.9,y:200.1},{x:-5,y:1700},2400,1600))')),{x:0,y:200,width:101,height:1400});
  const canvas=h.get('frame');
  canvas.listeners.pointerdown({button:0,pointerId:1,clientX:120,clientY:140,preventDefault(){}});
  canvas.listeners.pointerup({button:0,clientX:620,clientY:440}); await tick();
  assert.deepEqual(h.calls.find(c => c.name==='screenshot_select').args,{taskId:'shot-1',x:200,y:200,width:1000,height:600},'CSS pixels map to physical frozen-image pixels, without monitor origin offset');
  assert.equal(h.get('preview').hidden,false);
  h.get('formatted-text').value='Human edited'; h.get('formatted-text').oninput();
  await h.get('save').onclick();
  assert.deepEqual(h.calls.find(c => c.name==='screenshot_save').args,{taskId:'shot-1',formattedText:'Human edited',raw:false});
  assert.equal(h.get('status').textContent,'','No persistent success panel');
  assert.equal(h.get('raw-text').disabled,false,'Editors recover after awaited command');
  assert.equal(h.run('frameImage'),null,'Terminal success releases full-monitor image');
  assert.equal(h.get('frame').width,0,'Terminal success releases canvas');
  assert.equal(h.get('raw-text').value,'','Terminal success clears private editor text');
  assert.ok(!script.includes('toDataURL'),'Recognition submission must not wait for synchronous preview encoding');

  for(const mode of ['escape','context','close']) {
    const cancel=await harness();
    if(mode==='escape') cancel.document.listeners.keydown({key:'Escape',preventDefault(){}});
    else if(mode==='context') cancel.document.listeners.contextmenu({preventDefault(){}});
    else await cancel.get('close').onclick();
    await tick(); assert.equal(cancel.count('screenshot_cancel'),1); assert.equal(cancel.count('screenshot_hide'),0);
    const count=cancel.count('screenshot_get'); await cancel.events['screenshot-refresh'](); await tick();
    assert.equal(cancel.count('screenshot_get'),count,'Late refresh cannot reactivate hidden task');
  }
  const hide=await harness(task('recognizing',{busy:true}));
  assert.equal(hide.get('close').disabled,false); await hide.get('close').onclick();
  assert.equal(hide.count('screenshot_hide'),1); assert.equal(hide.count('screenshot_cancel'),0); assert.equal(hide.timers.size,0);
  await hide.events['tauri://focus'](); await tick(); assert.equal(hide.count('screenshot_get'),2,'Explicit refocus reopens polling');

  const raw=await harness(task('failed',{error:'typesetting failed'}));
  await raw.get('save-raw').onclick();
  assert.deepEqual(raw.calls.find(c => c.name==='screenshot_save').args,{taskId:'shot-1',raw:true},'Raw fallback uses frozen backend OCR, not editor text');
  assert.match(html, /<textarea\b(?=[^>]*\bid="raw-text")(?=[^>]*\breadonly(?:\s|=|>))[^>]*>/);

  const pending=await harness(task('preview'));
  const stale=deferred(); pending.handlers.screenshot_get=() => stale.promise;
  const oldRefresh=pending.run('screenshotRefresh()'); await tick();
  pending.get('formatted-text').value='Current edit'; pending.get('formatted-text').oninput();
  await pending.get('save').onclick();
  stale.resolve(task('preview',{formattedText:'STALE'})); await oldRefresh;
  assert.equal(pending.run('view.state'),'written','Old fetch cannot overwrite save result');
  assert.equal(pending.get('status').textContent,'');

  const poll=await harness(task('recognizing',{busy:true}));
  const inFlight=deferred(); poll.handlers.screenshot_get=() => inFlight.promise;
  const fetch=poll.run('screenshotRefresh()'); await tick(); await poll.events['screenshot-refresh'](); await poll.events['screenshot-refresh']();
  assert.equal(poll.count('screenshot_get'),2,'No overlapping polling requests');
  poll.handlers.screenshot_get=() => task('preview'); inFlight.resolve(task('recognizing',{busy:true})); await fetch; await tick();
  assert.equal(poll.count('screenshot_get'),3,'Coalesced refresh fetches newest view');
  assert.equal(poll.run('view.state'),'preview'); assert.equal(poll.timers.size,0);

  const long=await harness();
  const longSelect=deferred(); long.handlers.screenshot_select=() => longSelect.promise;
  long.handlers.screenshot_get=() => task('typesetting',{busy:true});
  const selecting=long.run('selectRegion({x:0,y:0,width:100,height:100})');
  assert.equal(long.run('view.state'),'recognizing','Region submission immediately exits selecting');
  assert.equal(long.get('selection').hidden,true);
  await long.events['screenshot-refresh'](); await tick();
  assert.equal(long.run('view.state'),'typesetting','Read polling continues during mutation');
  await long.get('close').onclick();
  assert.equal(long.count('screenshot_hide'),1); assert.equal(long.count('screenshot_cancel'),0,'Closing after selection hides the running task');
  await long.events['tauri://focus'](); await tick();
  long.handlers.screenshot_get=() => task('preview');
  longSelect.resolve(task('failed',{error:'stale command response'})); await selecting; await tick();
  assert.equal(long.run('view.state'),'preview','Late command after close/reopen fetches latest view');
  assert.equal(long.run('commandBusy'),false); assert.equal(long.get('formatted-text').disabled,false);

  const edit=await harness(task('preview'));
  edit.get('formatted-text').value='<img src=x onerror=alert(1)>'; edit.get('formatted-text').oninput();
  edit.handlers.screenshot_get=() => task('preview',{formattedText:'Backend refresh'}); await edit.run('screenshotRefresh()');
  assert.equal(edit.get('formatted-text').value,'<img src=x onerror=alert(1)>','User edits survive refresh and remain text');
  assert.ok(!script.includes('innerHTML'));
  const uncertain=await harness(task('uncertain'));
  await uncertain.get('retry').onclick(); assert.equal(uncertain.count('screenshot_retry'),0,'Uncertain writes cannot be retried');
  assert.equal(uncertain.get('retry').hidden,true);
  await uncertain.get('abandon').onclick(); assert.equal(uncertain.count('screenshot_cancel'),0,'Abandon requires explicit confirmation');
  uncertain.run('window.confirm = text => { if (!text.includes("不会撤销") || !text.includes("重复")) throw Error("Missing abandon warning"); return true; }');
  await uncertain.get('abandon').onclick();
  assert.deepEqual(uncertain.calls.find(c => c.name==='screenshot_cancel').args,{taskId:'shot-1'});
  const active=await harness(task('uncertain',{busy:true}));
  active.run('window.confirm = () => true'); await active.get('abandon').onclick();
  assert.equal(active.count('screenshot_cancel'),0,'Cannot abandon an active dispatched operation');
  assert.equal(uncertain.get('save').hidden,true); assert.equal(uncertain.get('save-raw').hidden,true);
  const rejected=await harness(task('preview'));
  rejected.handlers.screenshot_save=() => { throw Error('validation rejected before write'); };
  await rejected.get('save').onclick();
  assert.equal(rejected.run('view.state'),'preview','Backend validation rejection must not become uncertain');
  assert.equal(rejected.get('save').hidden,false);
  const submitted=await harness(task('failed',{dispatched:true,canSave:false,canSaveRaw:false}));
  assert.equal(submitted.get('save').hidden,true);
  assert.equal(submitted.get('save-raw').hidden,true);
  assert.equal(submitted.get('retry').hidden,false);
  const vision=await harness(task('preview',{mode:'vision',rawText:'',canSaveRaw:false}));
  assert.equal(vision.get('save-raw').hidden,true,'Vision has no fake local OCR original');
  assert.equal(vision.get('save').hidden,false);
  const stopping=await harness(task('recognizing',{busy:true}));
  await stopping.get('cancel-processing').onclick();
  assert.equal(stopping.count('screenshot_cancel'),1);
  assert.equal(stopping.run('hidden'),true);
  const preparing=await harness();
  await preparing.events['screenshot-prepare']({payload:{taskId:'shot-1',generation:9}}); await tick();
  assert.equal(preparing.count('screenshot_ready'),0,'No show acknowledgement until frozen image draw settles');
  for (const [id,fn] of [...preparing.timers]) { preparing.timers.delete(id); fn(); }
  await tick();
  assert.deepEqual(preparing.calls.find(c=>c.name==='screenshot_ready').args,{taskId:'shot-1',generation:9});
  assert.match(html,/#selection-help\{display:none\}/,'No startup banner');
  assert.ok(script.indexOf('if (!dragStart || !dragEnd) return;',script.indexOf('function drawSelection')) < script.indexOf('ctx.fillStyle',script.indexOf('function drawSelection')),'Undragged frozen frame is not darkened');
  fs.writeFileSync(reportPath, JSON.stringify({passed:true,scope:'Mock IPC/DOM; real built Pro scripts and module guards',outputDirectory,buildMetadata}, null, 2)+'\n');
  console.log('Evidence: '+reportPath);
  console.log('PASS: screenshot coordinate mapping, frozen selection, Esc/right-click cancel, close-hide, edited preview save, raw fallback, success dismissal, stale fetch rejection, nonoverlap polling, edit retention and uncertain retry. Mock IPC/DOM only.');
})().catch(error => {console.error(error);process.exitCode=1;});
