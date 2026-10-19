// Model-free Pi RPC fixture: no Pi imports, model calls or network requests.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const assert = require('node:assert/strict');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
for (const flag of ['--no-session','--no-tools','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-themes','--no-context-files','--no-approve','--system-prompt']) assert.ok(process.argv.includes(flag), flag);
assert.equal(process.argv[process.argv.indexOf('--mode')+1], 'rpc');
const log = record => fs.appendFileSync(path.join(process.env.PI_CODING_AGENT_DIR,'fixture.jsonl'), JSON.stringify(record)+'\n');
const send = record => process.stdout.write(JSON.stringify(record)+'\n');
let hanging = false;
const input = readline.createInterface({input:process.stdin});
input.on('close', () => { if (!hanging) process.exit(0); });
input.on('line', async line => {
  const command = JSON.parse(line);
  if (command.type === 'abort') { log({aborted:true,pid:process.pid}); return; }
  assert.equal(command.type,'prompt');
  const history=JSON.parse(command.message.slice(command.message.indexOf('\n')+1));
  const last=history.at(-1).content;
  log({pid:process.pid,history,args:process.argv.slice(2),cwd:process.cwd()});
  if(last.includes('pi-reject')) { send({id:command.id,type:'response',command:'prompt',success:false,error:'fixture rejection'});return; }
  if(!last.includes('pi-unconfirmed')) send({id:command.id,type:'response',command:'prompt',success:true});
  if(last.includes('pi-exit')) { process.stderr.write('fixture unexpected exit');process.exit(7); }
  if(last.includes('pi-malformed')) { process.stdout.write('{not json}\n');return; }
  if(last.includes('pi-tool')) { send({type:'tool_execution_start',toolName:'bash'});return; }
  if(last.includes('pi-large')) { process.stdout.write('x'.repeat(1024*1024+2));return; }
  const delta={type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'# Pi 演示\n\n流式预览（不是最终文本）'}};
  // Split inside a multi-byte UTF-8 character, with a delay longer than polling.
  const bytes=Buffer.from(JSON.stringify(delta)+'\n'), split=bytes.indexOf(Buffer.from('演'))+1;
  process.stdout.write(bytes.subarray(0,split)); await sleep(100);process.stdout.write(bytes.subarray(split));
  if(last.includes('pi-hang') || last.includes('pi-timeout')) {
    hanging=true;
    const descendant=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
    log({descendant:descendant.pid,parent:process.pid});
    setInterval(()=>{},1000);return;
  }
  await sleep(500);
  if(last.includes('pi-model-error')) {
    send({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'fixture provider failure',content:[]}});
  } else {
    send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'# Pi 演示\n\n**最终回答**：语料与译法。\n\n历史消息数：'+history.length}]}});
  }
  send({type:'agent_end',messages:[],willRetry:false});
  await sleep(80);
  send({type:'agent_settled',aborted:false});
});
