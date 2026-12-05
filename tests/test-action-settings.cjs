'use strict';
// Real Edge DOM and trusted CDP input; source-rendered settings, mocked local IPC.
// No Cargo build, model call, live configuration or new browser dependency.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {spawn,spawnSync}=require('node:child_process'),acorn=require('acorn');
const {renderSource}=require('../scripts/build.cjs');
const server=require('node:http').createServer((request,response)=>{response.setHeader('Content-Type','text/html; charset=utf-8');response.end('<!doctype html><html><body></body></html>')});
const root=path.resolve(__dirname,'..'),pro=path.resolve(root,'../hupomnema');
const scratch=path.join(root,'.amp/in'),out=path.resolve(process.env.TAURI_TEST_ARTIFACT_DIR||path.join(scratch,'artifacts/actions-075-browser'));
fs.mkdirSync(out,{recursive:true});
const profile=fs.mkdtempSync(path.join(scratch,'actions-browser-'));
const edge=process.env.TAURI_TEST_BROWSER||'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const child=spawn(edge,['--headless=new','--disable-gpu','--no-first-run','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const report={passed:false,scope:'Source-rendered Edge UI; real mouse/touch input and Escape; simulated cancellation/blur/capture-loss events; mocked save_config, not native EXE or external services',checks:[]};
let browser;
async function connect(url){
  const ws=new WebSocket(url);await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject});
  let id=0;const pending=new Map();
  ws.onmessage=e=>{const r=JSON.parse(e.data);if(pending.has(r.id)){pending.get(r.id)(r);pending.delete(r.id)}};
  const call=(method,params={})=>new Promise((resolve,reject)=>{const key=++id;const timer=setTimeout(()=>{pending.delete(key);reject(Error(method+' timeout'))},15000);pending.set(key,r=>{clearTimeout(timer);r.error?reject(Error(JSON.stringify(r.error))):resolve(r.result)});ws.send(JSON.stringify({id:key,method,params}))});
  return {call,close:()=>ws.close(),evaluate:async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value}};
}
async function check(name,fn){await fn();report.checks.push(name);console.log('PASS '+name)}
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const portFile=path.join(profile,'DevToolsActivePort');for(let i=0;!fs.existsSync(portFile)&&i<100;i++)await sleep(100);
  const port=fs.readFileSync(portFile,'utf8').split('\n')[0];
  browser=await connect('ws://127.0.0.1:'+port+fs.readFileSync(portFile,'utf8').split('\n')[1]);
  const editions=fs.existsSync(path.join(pro,'frontend-overlay.json'))?['core','pro']:['core'];
  for(const edition of editions){
    const target=await browser.call('Target.createTarget',{url:origin});
    const targets=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();
    const page=await connect(targets.find(t=>t.id===target.targetId).webSocketDebuggerUrl);
    const {evaluate,call}=page;
    await call('Page.bringToFront');
    await call('Emulation.setDeviceMetricsOverride',{width:1000,height:720,deviceScaleFactor:1,mobile:false});
    const slots=edition==='pro'?JSON.parse(fs.readFileSync(path.join(pro,'frontend-overlay.json'),'utf8')).files['settings.html'].slots:{};
    const html=renderSource(fs.readFileSync(path.join(root,'frontend/settings.html'),'utf8'),edition,slots);
    const source=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m=>m[1]).find(s=>s.includes('function enableActionDrag'));
    const ast=acorn.parse(source,{ecmaVersion:'latest'});
    const functions=ast.body.filter(n=>n.type==='FunctionDeclaration').map(n=>source.slice(n.start,n.end)).join('\n');
    await call('Page.enable');const frame=(await call('Page.getFrameTree')).frameTree.frame.id;
    await call('Page.setDocumentContent',{frameId:frame,html:html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'')});
    await evaluate(`var errors=[];window.addEventListener('error',e=>errors.push(e.message));var locale='zh-CN',agents=${edition==='pro'},saved=[];var invoke=async(command,args)=>{if(command==='get_ui_locale')return{requested:locale,effective:locale};if(command==='save_config'){saved.push(structuredClone(args.config));window.notifyModules?.({revision:1});return;}if(command==='set_shortcut_recording')return;throw Error('Unexpected IPC: '+command)};window.__TAURI__={core:{invoke}};window.Modules={ids:['mcp','local-agents'],active:id=>id==='local-agents'&&agents,permits:a=>!a.cli||agents,subscribe(callback){window.notifyModules=callback}};`);
    for(const file of ['i18n.js','i18n-messages.js','extension-registry.js'])await evaluate(fs.readFileSync(path.join(root,'frontend',file),'utf8'));
    if(edition==='pro')await evaluate(fs.readFileSync(path.join(pro,'frontend/pro-modules.js'),'utf8'));
    await evaluate(`var cfg,entrySelection={},cancelActionDrag=null,autoSaveTimer=null,saveQueue=Promise.resolve();var uiText=(key,params={})=>I18n.bind(document.createElement('span'),key,params);${functions}`);
    if(edition==='pro'){
      const registrations=ast.body.filter(n=>n.type==='ExpressionStatement'&&n.expression.type==='CallExpression'&&n.expression.callee.object?.name==='Extensions'&&(n.expression.callee.property?.name==='registerActionKind'||n.expression.arguments[0]?.value==='settings.actionBackend'));
      await evaluate(registrations.map(n=>source.slice(n.start,n.end)).join('\n'));
    }
    const subscription=ast.body.find(n=>n.type==='ExpressionStatement'&&n.expression.type==='CallExpression'&&n.expression.callee.object?.name==='Modules'&&n.expression.callee.property?.name==='subscribe');
    await evaluate(`var settingsCapabilities=null,tab='actions',visibleTabs=()=>['actions'];${source.slice(subscription.start,subscription.end)}`);
    await evaluate(`I18n.ready()`);
    await evaluate(`document.getElementById('panel-ai').hidden=true;document.getElementById('panel-actions').hidden=false;document.getElementById('tab-ai').setAttribute('aria-selected','false');document.getElementById('tab-actions').setAttribute('aria-selected','true');document.getElementById('content').addEventListener('input',()=>scheduleAutoSave());document.getElementById('content').addEventListener('change',()=>scheduleAutoSave());`);
    const reset=async(count=4)=>{
      await evaluate(`clearTimeout(autoSaveTimer);cfg={aiProviders:[],mcpServers:[],promptProfiles:[],shortcuts:[{id:'bind-b',command:'run-action',actionId:'b',hotkey:'Control+Alt+B'}],future:{keep:true},actionItems:Array.from({length:${count}},(_,i)=>({id:String.fromCharCode(97+i),name:['翻译为美式英语','校对译文','提取术语','总结要点'][i]||'动作 '+(i+1),enabled:true,isBuiltIn:false,prompt:'{{text}}',future:{index:i}}))};entrySelection.actions={id:'b',index:1};renderActions();notifyModules({revision:1});decorateIcons();I18n.apply();${edition==='pro'?"document.getElementById('add-cli').hidden=!agents;":''}saved=[];document.getElementById('actions-list').scrollTop=0;document.getElementById('content').scrollTop=0;`);
    };
    const rect=async selector=>evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2,top:r.top,bottom:r.bottom}})()`);
    const mouse=async(type,p,extra={})=>call('Input.dispatchMouseEvent',{type,x:p.x,y:p.y,...extra});
    const click=async selector=>{const p=await rect(selector);await mouse('mouseMoved',p);await mouse('mousePressed',p,{button:'left',buttons:1,clickCount:1});await mouse('mouseReleased',p,{button:'left',buttons:0,clickCount:1});};
    const start=async(from,to,after=true)=>{const a=await rect('#actions-list button[data-id="'+from+'"]'),b=await rect('#actions-list button[data-id="'+to+'"]');b.y=after?b.bottom-6:b.top+6;await mouse('mouseMoved',a);await mouse('mousePressed',a,{button:'left',buttons:1,clickCount:1});for(let i=1;i<=8;i++)await mouse('mouseMoved',{x:a.x+(b.x-a.x)*i/8,y:a.y+(b.y-a.y)*i/8},{buttons:1});return b};
    const release=async p=>{await mouse('mouseReleased',p,{button:'left',buttons:0,clickCount:1});await sleep(30)};
    const order=()=>evaluate('cfg.actionItems.map(a=>a.id).join("")');
    const clean=async()=>assert.equal(await evaluate(`document.querySelectorAll('#actions-list .dragging,#actions-list .drop-before,#actions-list .drop-after').length`),0);
    const shot=async name=>{const r=await call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(out,edition+'-'+name+'.png'),Buffer.from(r.data,'base64'))};
    await reset();
    await check(edition+' unchanged module broadcasts preserve focused edits and active drag',async()=>{
      await evaluate(`var focusedName=document.querySelector('#actions [data-id="b"] > input');focusedName.focus();focusedName.value='正在编辑';focusedName.dispatchEvent(new Event('input',{bubbles:true}));notifyModules({revision:2});`);
      assert.equal(await evaluate('document.activeElement===focusedName'),true);
      assert.equal(await evaluate('focusedName.value'),'正在编辑');
      const p=await start('a','c');await evaluate('notifyModules({revision:3})');await release(p);
      assert.equal(await order(),'bcad');await sleep(400);assert.equal(await evaluate('document.activeElement.dataset.id'),'a');
      await reset();const canceled=await start('a','c');
      await evaluate('agents=!agents;notifyModules({revision:4})');await release(canceled);assert.equal(await order(),'abcd');await clean();
      await evaluate('agents=!agents;notifyModules({revision:5})');
    });
    await reset();
    await check(edition+' mouse sorting, selection, focus and persisted IDs',async()=>{
      const p=await start('a','c');await shot('drag');
      await release(p);assert.deepEqual(await evaluate('errors'),[]);assert.equal(await order(),'bcad');await clean();
      assert.equal(await evaluate('entrySelection.actions.id'),'b');
      assert.equal(await evaluate('document.activeElement.dataset.id'),'a');
      await sleep(400);assert.equal(await evaluate('saved.at(-1).actionItems.map(a=>a.id).join("")'),'bcad');
      assert.equal(await evaluate('saved.at(-1).shortcuts[0].actionId'),'b');
      assert.deepEqual(await evaluate('saved.at(-1).future'),{keep:true});
      await release(await start('d','b',false));assert.equal(await order(),'dbca');
    });
    await reset();
    await check(edition+' no-op drop does not save',async()=>{await release(await start('a','b',false));assert.equal(await order(),'abcd');await sleep(350);assert.equal(await evaluate('saved.length'),0)});
    for(const kind of ['escape','cancel','blur','capture','outside','rerender']){
      await reset();
      await check(edition+' '+kind+' cancels without reorder and next click works',async()=>{
        const p=await start('a','c');
        if(kind==='escape')await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        if(kind==='cancel')await evaluate(`(()=>{const b=document.querySelector('#actions-list [data-id="a"]');b.dispatchEvent(new PointerEvent('pointercancel',{pointerId:1,bubbles:true}));})()`);
        if(kind==='blur')await evaluate(`window.dispatchEvent(new Event('blur'))`);
        if(kind==='capture')await evaluate(`document.querySelector('#actions-list [data-id="a"]').dispatchEvent(new PointerEvent('lostpointercapture',{pointerId:1,bubbles:true}))`);
        if(kind==='rerender')await evaluate('renderActions()');
        if(kind==='outside'){p.x=950;p.y=650;await mouse('mouseMoved',p,{buttons:1})}
        await release(p);assert.equal(await order(),'abcd');await clean();
        await sleep(350);assert.equal(await evaluate('saved.length'),0);
        await click('#actions-list [data-id="c"]');assert.equal(await evaluate('entrySelection.actions.id'),'c');
      });
    }
    await reset();
    await check(edition+' arrow sorting restores focus and preserves selection',async()=>{
      await click('#actions [data-id="b"] [data-reorder="down"]');assert.equal(await order(),'acbd');
      assert.equal(await evaluate('document.activeElement.dataset.reorder'),'down');assert.equal(await evaluate('entrySelection.actions.id'),'b');
      await click('#actions [data-id="b"] [data-reorder="down"]');assert.equal(await order(),'acdb');assert.equal(await evaluate('document.activeElement.dataset.id'),'b');
    });
    await reset();
    await check(edition+' rename/enable/add/delete synchronize shortcuts',async()=>{
      await evaluate(`var n=document.querySelector('#actions [data-id="b"] > input');n.focus();n.value='已校对';n.dispatchEvent(new Event('input',{bubbles:true}));`);
      assert.equal(await evaluate('document.activeElement===n'),true);assert.match(await evaluate('document.querySelector("#action-shortcut-b").parentElement.querySelector("label").textContent'),/已校对/);
      assert.equal(await evaluate('document.querySelectorAll("#actions [data-id=b] input[type=checkbox]").length'),0,'detail card carries no Enabled checkbox');
      await click('#actions-list .entry-toggle[data-for="b"]');
      assert.equal(await evaluate('cfg.actionItems.find(a=>a.id==="b").enabled'),false);
      assert.equal(await evaluate('document.querySelector("#actions-list .entry-toggle[data-for=b]").getAttribute("aria-pressed")'),'false');
      assert.match(await evaluate('document.querySelector("#action-shortcut-b").parentElement.querySelector("label").textContent'),/未启用/);
      await click('#actions-list .entry-toggle[data-for="b"]');
      assert.equal(await evaluate('cfg.actionItems.find(a=>a.id==="b").enabled'),true);
      await click('#actions-add');assert.equal(await evaluate('document.querySelector("#actions-add-menu").matches(":popover-open")'),true);
      await click('#actions-add-menu > button:first-child');assert.deepEqual(await evaluate('errors'),[]);assert.equal(await evaluate('cfg.actionItems.length'),5);
      const id=await evaluate('cfg.actionItems.at(-1).id');assert.ok(await evaluate(`document.getElementById(${JSON.stringify('action-shortcut-'+id)})!==null`));
      assert.equal(await evaluate('document.querySelector("#actions-add-menu").matches(":popover-open")'),false);
      await click('#actions > .prov:last-child .del');assert.equal(await evaluate(`document.getElementById(${JSON.stringify('action-shortcut-'+id)})`),null);
    });
    await reset(35);
    await check(edition+' long-list auto-scroll and cancellation stops scrolling',async()=>{
      // Edge scrolling is requestAnimationFrame-driven; headless targets can be
      // reported occluded after captures/resizes, which pauses animation frames.
      await call('Page.setWebLifecycleState',{state:'active'}).catch(()=>{});
      const a=await rect('#actions-list [data-id="a"]'),box=await rect('#actions-list');
      await mouse('mousePressed',a,{button:'left',buttons:1,clickCount:1});const p={x:a.x,y:box.bottom-8};await mouse('mouseMoved',p,{buttons:1});await sleep(300);
      for(let i=0;i<15&&await evaluate('document.getElementById("actions-list").scrollTop')<=50;i++)await sleep(100);
      assert.ok(await evaluate('document.getElementById("actions-list").scrollTop')>50,JSON.stringify(await evaluate(`({active:!!cancelActionDrag,errors,scroll:document.getElementById('actions-list').scrollTop,drag:document.querySelector('#actions-list .dragging')?.dataset.id})`)));
      await evaluate(`window.dispatchEvent(new Event('blur'))`);await release(p);
      const stopped=await evaluate('document.getElementById("actions-list").scrollTop');await sleep(100);assert.equal(await evaluate('document.getElementById("actions-list").scrollTop'),stopped);await clean();
    });
    await reset();
    await check(edition+' touch drag sorts',async()=>{
      const a=await rect('#actions-list [data-id="a"]'),b=await rect('#actions-list [data-id="c"]');b.y=b.bottom-6;
      await call('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:a.x,y:a.y,id:0}]});
      for(let i=1;i<=8;i++)await call('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:a.x,y:a.y+(b.y-a.y)*i/8,id:0}]});
      await call('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await sleep(100);assert.equal(await order(),'bcad');await clean();
    });
    await reset();
    await check(edition+' pen sorting and actual touch cancellation',async()=>{
      const a=await rect('#actions-list [data-id="a"]'),b=await rect('#actions-list [data-id="c"]');b.y=b.bottom-6;
      await mouse('mousePressed',a,{pointerType:'pen',button:'left',buttons:1,clickCount:1});await mouse('mouseMoved',b,{pointerType:'pen',buttons:1});await mouse('mouseReleased',b,{pointerType:'pen',button:'left',buttons:0,clickCount:1});assert.equal(await order(),'bcad');
      await reset();await call('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:a.x,y:a.y,id:0}]});await call('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:b.x,y:b.y,id:0}]});await call('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});await sleep(100);assert.equal(await order(),'abcd');await clean();
    });
    await reset();await shot('default');
    await check(edition+' one add trigger, popover keyboard dismissal and capability gating',async()=>{
      assert.equal(await evaluate('document.querySelectorAll("#actions-heading > button").length'),1);
      await click('#actions-add');await shot('menu');
      if(edition==='pro'){
        assert.equal(await evaluate('getComputedStyle(document.getElementById("add-cli")).display'),'block');
        await click('#add-cli');assert.ok(await evaluate('cfg.actionItems.at(-1).cli'));assert.equal(await evaluate('cfg.actionItems.at(-1).enabled'),false);
        await reset();await evaluate('agents=false;document.getElementById("add-cli").hidden=true');await click('#actions-add');
        assert.equal(await evaluate('getComputedStyle(document.getElementById("add-cli")).display'),'none');await shot('menu-agents-off');
      }
      await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      assert.equal(await evaluate('document.getElementById("actions-add-menu").matches(":popover-open")'),false);
      await evaluate(`locale='en';I18n.refresh()`);await evaluate('I18n.apply()');
      if(edition==='pro')await evaluate('agents=true;document.getElementById("add-cli").hidden=false');
      await call('Emulation.setDeviceMetricsOverride',{width:420,height:760,deviceScaleFactor:1,mobile:false});
      await reset();await click('#actions-add');assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true);await shot('menu-narrow-en');
      const menu=await evaluate(`(()=>{const r=document.getElementById('actions-add-menu').getBoundingClientRect();return{left:r.left,right:r.right,bottom:r.bottom}})()`);assert.ok(menu.left>=0&&menu.right<=420&&menu.bottom<=760);
    });
    await browser.call('Target.closeTarget',{targetId:target.targetId});page.close();
  }
  report.passed=true;
})().catch(error=>{report.error=String(error.stack||error);console.error(error);process.exitCode=1}).finally(async()=>{
  fs.writeFileSync(path.join(out,'report.json'),JSON.stringify(report,null,2)+'\n');
  server.close();
  if(browser){await browser.call('Browser.close').catch(()=>{});browser.close()}else child.kill();
  await sleep(1500);
  if(child.exitCode===null)spawnSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true});
  for(let attempt=0;attempt<20;attempt++){try{fs.rmSync(profile,{recursive:true,force:true});break}catch(error){if(attempt===19)throw error;await sleep(500)}}
});
