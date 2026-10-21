// Model-free Pi RPC fixture: no Pi imports, model calls or network requests.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const assert = require('node:assert/strict');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const research=process.argv.includes('--append-system-prompt');
for (const flag of ['--no-session','--no-prompt-templates','--no-themes','--no-context-files','--no-approve']) assert.ok(process.argv.includes(flag), flag);
for (const flag of ['--no-tools','--no-extensions','--no-mcp','--no-skills','--system-prompt']) assert.equal(process.argv.includes(flag),!research,flag);
assert.equal(process.argv[process.argv.indexOf('--mode')+1], 'rpc');
const log = record => fs.appendFileSync(path.join(process.env.PI_CODING_AGENT_DIR,'fixture.jsonl'), JSON.stringify(record)+'\n');
const send = record => process.stdout.write(JSON.stringify(record)+'\n');
let hanging = false;
const ui=new Map();
// Persistent-process contract: the first prompt carries the labeled JSON
// transcript; later prompts on the live process carry only the new user turn.
// Accumulated history mirrors the application's saved session.
let messages=[];
const input = readline.createInterface({input:process.stdin});
input.on('close', () => { if (!hanging) process.exit(0); });
input.on('line', async line => {
  const command = JSON.parse(line);
  if (command.type === 'abort') { log({aborted:true,pid:process.pid}); return; }
  if(command.type==='extension_ui_response') {assert.equal(command.cancelled,true);assert.notEqual(command.confirmed,true);log({ui:command});ui.get(command.id)?.();return;}
  assert.equal(command.type,'prompt');
  const followup=!command.message.startsWith('Conversation transcript');
  if(followup) messages.push({role:'user',content:command.message});
  else messages=JSON.parse(command.message.slice(command.message.indexOf('\n')+1));
  const history=messages;
  const last=history.at(-1).content;
  require('./artifact-output')(last);
  log({pid:process.pid,followup,history,args:process.argv.slice(2),cwd:process.cwd()});
  if(last.includes('pi-handled')) {send({id:command.id,type:'response',success:true,disposition:'handled'});return;}
  if(last.includes('pi-reject')) { send({id:command.id,type:'response',command:'prompt',success:false,error:'fixture rejection'});return; }
  if(!last.includes('pi-unconfirmed')) send({id:command.id,type:'response',command:'prompt',success:true});
  if(last.includes('pi-exit')) { process.stderr.write('fixture unexpected exit');process.exit(7); }
  if(last.includes('pi-malformed')) { process.stdout.write('{not json}\n');return; }
  if(last.includes('pi-tool')) { send({type:'tool_execution_start',toolName:'bash'});return; }
  if(last.includes('pi-large')) { process.stdout.write('x'.repeat(1024*1024+2));return; }
  if(research) {
    send({type:'message_end',message:{role:'assistant',stopReason:'toolUse',content:[{type:'text',text:'not the final research answer'},{type:'toolCall',name:'search',id:'search-1',arguments:{}}]}});
    send({type:'tool_execution_start',toolCallId:'search-1',toolName:'search'});
    await sleep(500);
    send({type:'tool_execution_end',toolCallId:'search-1',toolName:'search',isError:false,result:{content:[{type:'text',text:'fixture evidence'}]}});
    send({type:'extension_ui_request',method:'notify',message:'夹具：来源已读取'});
    for(const method of ['confirm','input','select','editor']) {
      const id='ui-'+method, response=new Promise(resolve=>ui.set(id,resolve));
      send({type:'extension_ui_request',method,id,title:'Fixture approval must never be automatic'});
      await response;
    }
    send({type:'message_start',message:{role:'assistant'}});
  }
  const delta={type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'# Pi 演示\n\n流式预览（不是最终文本）'}};
  // Split inside a multi-byte UTF-8 character, with a delay longer than polling.
  const bytes=Buffer.from(JSON.stringify(delta)+'\n'), split=bytes.indexOf(Buffer.from('演'))+1;
  process.stdout.write(bytes.subarray(0,split)); await sleep(100);process.stdout.write(bytes.subarray(split));
  if(last.includes('pi-hang') || last.includes('pi-timeout') || last.includes('pi-research-hang')) {
    hanging=true;
    const descendant=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
    log({descendant:descendant.pid,parent:process.pid});
    setInterval(()=>{},1000);return;
  }
  await sleep(500);
  if(last.includes('pi-model-error')) {
    send({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'fixture provider failure',content:[]}});
  } else {
    send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:(research?'# 研究综述\n\n**结论**：夹具来源已核查。\n\n[来源](https://example.org/research)':'# Pi 演示\n\n**最终回答**：语料与译法。')+'\n\n历史消息数：'+history.length}]}});
  }
  send({type:'agent_end',messages:[],willRetry:false});
  await sleep(80);
  send({type:'agent_settled',aborted:false});
  if(!last.includes('pi-model-error')) messages.push({role:'assistant',content:'fixture answer'});
});
