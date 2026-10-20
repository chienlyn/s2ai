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
assert.deepEqual(cfg.permissions,[{action:'*',resource:'*',effect:'deny'}]);
assert.ok(cfg.policies.some(p=>p.action==='tool.use'&&p.resource==='*'&&p.effect==='deny'));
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
  const history=[...prior,...messages], id='ses_fixture_'+process.pid+'_'+Date.now();
  log({pid:process.pid,parent,id,prompt,cwd:process.cwd()});
  let messageID='msg_initial';
  const record=(type,part={},sessionID=id)=>({type,timestamp:Date.now(),sessionID,part:{id:'part_'+type,sessionID,messageID,...part}});
  const send=(type,part)=>process.stdout.write(JSON.stringify(record(type,part))+'\r\n');
  send('step_start',{type:'step-start'});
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
  if(trigger.includes('oc-tool')){send('tool_use',{type:'tool',tool:'read',state:{status:'completed'}});return;}
  if(trigger.includes('oc-unfinished'))return;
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
