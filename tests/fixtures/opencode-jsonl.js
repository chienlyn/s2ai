// Model-free OpenCode v2 protocol fixture. No AI packages, models or network.
const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const args=process.argv.slice(2), profile=path.dirname(process.cwd());
assert.deepEqual(args.slice(0,6),['run','--standalone','--format','json','--model','fixture/text-only']);
assert.equal(args.length,args.includes('--session')?9:6,'prompt must be stdin, never argv');
assert.equal(path.resolve(process.env.OPENCODE_CONFIG),path.join(profile,'config','opencode.json'));
assert.equal(process.env.OPENCODE_CONFIG_PROJECT_DISABLE,'1');
assert.equal(process.env.OPENCODE_DISABLE_CLAUDE_CODE,'1');
assert.equal(process.env.NODE_OPTIONS,undefined);
const cfg=JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG,'utf8'));
assert.deepEqual(Object.keys(cfg.providers),['fixture']);
assert.deepEqual(Object.keys(cfg.providers.fixture.models),['text-only']);
assert.deepEqual(cfg.plugins,[]);assert.deepEqual(cfg.instructions,[]);
assert.deepEqual(cfg.skills,[]);
const tools=cfg.policies.some(p=>p.action==='tool.use'&&p.resource==='*'&&p.effect==='allow');
if(cfg.mcp){
  assert.equal(tools,true);
  assert.deepEqual(Object.keys(cfg.mcp.servers),['docs','remote']);
  assert.equal(cfg.mcp.servers.docs.type,'local');
  assert.equal(cfg.mcp.servers.docs.environment.USER,'{env:USERNAME}');
  assert.ok(process.env.USERNAME,'only referenced MCP environment is forwarded');
  assert.equal(cfg.mcp.servers.remote.oauth,false);
  assert.equal(cfg.websearch,false,'MCP-only search must not invoke Exa');
  assert.deepEqual(cfg.policies.filter(p=>p.action==='integration.use'),[
    {action:'integration.use',resource:'*',effect:'deny'},
    {action:'integration.use',resource:'mcp:docs',effect:'allow'},
    {action:'integration.use',resource:'mcp:remote',effect:'allow'}
  ]);
}else assert.deepEqual(cfg.websearch,tools?{provider:'exa'}:false,'legacy headless search default');
assert.deepEqual(cfg.permissions,tools?[
  {action:'*',resource:'*',effect:'allow'},
  {action:'external_directory',resource:'*',effect:'deny'},
  {action:'question',resource:'*',effect:'deny'}
]:[{action:'*',resource:'*',effect:'deny'}]);
assert.ok(cfg.policies.some(p=>p.action==='tool.use'&&p.resource==='*'&&p.effect===(tools?'allow':'deny')));
assert.ok(cfg.policies.some(p=>p.action==='integration.use'&&p.resource==='*'&&p.effect==='deny'));
assert.deepEqual(cfg.policies.filter(p=>p.action==='provider.use'),[
  {action:'provider.use',resource:'*',effect:'deny'},
  {action:'provider.use',resource:'fixture',effect:'allow'}
]);
for(const [key,folder] of [['HOME','home'],['USERPROFILE','home'],['XDG_DATA_HOME','data'],['XDG_CACHE_HOME','cache'],['XDG_STATE_HOME','state'],['ProgramData','program-data']])assert.equal(path.resolve(process.env[key]),path.join(profile,folder),key);
let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>prompt+=s);
process.stdin.on('end',async()=>{
  const parent=args.includes('--session')?args[args.indexOf('--session')+1]:null;
  if(parent)assert.equal(args.at(-1),'--fork');
  const nativeFile=id=>path.join(process.env.XDG_DATA_HOME,id+'.json');
  const log=row=>fs.appendFileSync(path.join(process.env.XDG_STATE_HOME,'fixture.jsonl'),JSON.stringify(row)+'\n');
  if(parent&&!fs.existsSync(nativeFile(parent))){process.stdout.write(JSON.stringify({type:'error',timestamp:Date.now(),sessionID:parent,error:{message:'Session not found'}})+'\n');process.exitCode=1;return;}
  const prior=parent?JSON.parse(fs.readFileSync(nativeFile(parent),'utf8')):[];
  const messages=prompt.startsWith('Unsynchronized conversation messages')?JSON.parse(prompt.slice(prompt.indexOf('\n')+1)):[{role:'user',content:prompt}];
  const trigger=messages.at(-1).content;
  require('./artifact-output')(trigger);
  if(trigger.includes('oc-mcp'))assert.ok(cfg.mcp,'selected native MCP must reach the process');
  const history=[...prior,...messages], id='ses_fixture_'+process.pid+'_'+Date.now();
  log({pid:process.pid,parent,id,prompt,cwd:process.cwd()});
  let messageID='msg_initial';
  const record=(type,part={},sessionID=id)=>({type,timestamp:Date.now(),sessionID,part:{id:'part_'+type,sessionID,messageID,...part}});
  const send=(type,part)=>process.stdout.write(JSON.stringify(record(type,part))+'\r\n');
  send('step_start',{type:'step-start'});
  if(trigger.includes('oc-mcp'))send('tool_use',{type:'tool',tool:'docs_lookup',state:{status:'completed',output:'PRIVATE-MCP'}});
  const line=Buffer.from(JSON.stringify(record('text',{type:'text',text:'# OpenCode 演示\n\n'}))+'\n');
  const split=line.indexOf(Buffer.from('演'))+1;
  process.stdout.write(line.subarray(0,split));await sleep(60);process.stdout.write(line.subarray(split));
  if(trigger.includes('oc-hang')||trigger.includes('oc-timeout')){
    const descendant=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
    log({descendant:descendant.pid,parent:process.pid});setInterval(()=>{},1000);return;
  }
  await sleep(350);
  if(trigger.includes('oc-error')){process.stderr.write('SECRET-FIXTURE-KEY must not be displayed');process.stdout.write(JSON.stringify({type:'error',timestamp:Date.now(),sessionID:id,error:{message:'SECRET-FIXTURE-KEY'}})+'\n');return;}
  if(trigger.includes('oc-malformed')){process.stdout.write('{not json}\n');return;}
  if(trigger.includes('oc-truncated')){process.stdout.write(JSON.stringify(record('step_finish',{reason:'stop'})));return;}
  if(trigger.includes('oc-utf8')){process.stdout.write(Buffer.from([0xff,10]));return;}
  if(trigger.includes('oc-large')){process.stdout.write('x'.repeat(2*1024*1024+1));return;}
  if(trigger.includes('oc-session')){process.stdout.write(JSON.stringify(record('text',{text:'wrong'},'ses_other'))+'\n');return;}
  if(trigger.includes('oc-tools-')){
    const state={status:trigger.includes('running')?'running':trigger.includes('pending')?'pending':trigger.includes('invalid')?'unknown':trigger.includes('error')?'error':'completed',input:{secret:'PRIVATE-TOOL-IO'},output:'PRIVATE-TOOL-IO'};
    send('tool_use',{type:'tool',tool:'read',state});
    send('step_finish',{reason:'tool-calls'});
    if(trigger.includes('many'))for(let n=0;n<60;n++)send('tool_use',{type:'tool',tool:'lookup-'+n,state});
    if(trigger.includes('progress')){
      await sleep(1000);send('tool_use',{type:'tool',tool:'grep',state});await sleep(1000);
    }
    if(trigger.includes('fail-after-tool')){process.stdout.write(JSON.stringify({type:'error',timestamp:Date.now(),sessionID:id,error:{message:'PRIVATE-TOOL-FAILURE'}})+'\n');return;}
    if(trigger.includes('only'))return;
    messageID='msg_final';send('step_start',{type:'step-start'});
    send('text',{type:'text',text:'最终工具回答。'});
    send('step_finish',{reason:trigger.includes('length')?'length':trigger.includes('calls')?'tool-calls':'stop'});
    if(trigger.includes('late'))send('tool_use',{messageID:'msg_initial',type:'tool',tool:'read',state});
    if(trigger.includes('exit'))process.exitCode=1;
    return;
  }
  if(trigger.includes('oc-tool')){send('tool_use',{type:'tool',tool:'read',state:{status:'completed'}});return;}
  if(trigger.includes('oc-unfinished'))return;
  if(trigger.includes('oc-reconcile')){
    // v2 reconciliation can emit final text without the live step_finish event.
    const {DatabaseSync}=require('node:sqlite');
    const dir=path.join(process.env.XDG_DATA_HOME,'opencode');fs.mkdirSync(dir,{recursive:true});
    const db=new DatabaseSync(path.join(dir,'opencode.db'));
    db.exec('CREATE TABLE IF NOT EXISTS session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, data TEXT)');
    const suffix='**已完成**：最终文本。';send('text',{type:'text',text:suffix});
    const insert=db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    const content=[{type:'text',text:'# OpenCode 演示\n\n'+suffix}];
    if(trigger.includes('wrong-text'))content[0].text+=' different';
    if(trigger.includes('tool-part'))content.push({type:'tool',tool:'read'});
    if(trigger.includes('native-tool'))content.push({type:'tool',name:'read',state:{
      status:trigger.includes('running')?'running':trigger.includes('pending')?'pending':trigger.includes('invalid')?'unknown':trigger.includes('error-tool')?'error':'completed',
      input:{secret:'PRIVATE-TOOL-IO'},output:'PRIVATE-TOOL-IO'
    }});
    const assistant={finish:trigger.includes('reconcile-length')?'length':'stop',time:{completed:Date.now()},content};
    if(trigger.includes('incomplete'))delete assistant.time.completed;
    if(trigger.includes('assistant-error'))assistant.error={name:'fixture failure'};
    insert.run(trigger.includes('wrong-message')?'msg_other':messageID,trigger.includes('wrong-session')?'ses_other':id,'assistant',2,JSON.stringify(assistant));
    insert.run('msg_idle',id,'idle',trigger.includes('stale')?1:3,JSON.stringify({outcome:trigger.includes('failed')?'failed':'succeeded'}));
    db.close();
    if(trigger.includes('explicit-length'))send('step_finish',{reason:'length'});
    if(trigger.includes('explicit-calls'))send('step_finish',{reason:'tool-calls'});
    fs.writeFileSync(nativeFile(id),JSON.stringify([...history,{role:'assistant',content:content[0].text}]));
    if(trigger.includes('reconcile-exit'))process.exitCode=7;
    return;
  }
  const marker=history.map(m=>m.content).join('\n').match(/TC-\d+/)?.[0]||'无';
  const count=history.filter(m=>m.role==='user').length;
  if(trigger.includes('oc-continuation')){
    send('text',{text:'**前半**'});send('step_finish',{reason:'length'});
    messageID='msg_continued';send('step_start',{type:'step-start'});send('text',{text:'与后半。'});
  }else send('text',{type:'text',text:'**最终回答**：语料与译法。\n\n原生用户轮数：'+count+' · 记忆：'+marker});
  send('step_finish',{type:'step-finish',reason:trigger.includes('oc-length')?'length':'stop'});
  // Reconciliation can emit a final suffix after step_finish.
  send('text',{type:'text',text:'\n\n完成。'});
  if(trigger.includes('oc-exit')){process.exitCode=7;return;}
  fs.writeFileSync(nativeFile(id),JSON.stringify([...history,{role:'assistant',content:'completed fixture answer'}]));
});
