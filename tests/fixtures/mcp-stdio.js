// Model-free stdio MCP fixture. No external service or model invocation.
const fs=require('node:fs');
const {spawn}=require('node:child_process');
const readline=require('node:readline');
const log=data=>{if(process.env.FIXTURE_LOG)fs.appendFileSync(process.env.FIXTURE_LOG,JSON.stringify(data)+'\n')};
const send=data=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n');
log({pid:process.pid});
readline.createInterface({input:process.stdin}).on('line',async line=>{
  const request=JSON.parse(line);log(request);
  if(!request.method || !request.id)return;
  if(request.method==='initialize'){send({id:request.id,result:{protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'local-fixture',version:'1'}}});return;}
  if(request.method==='tools/list'){send({id:request.id,result:{tools:[{name:'search',description:'Model-free answer fixture',inputSchema:{type:'object',properties:{query:{type:'string'}},required:['query']}}]}});return;}
  if(request.method!=='tools/call'){send({id:request.id,error:{code:-32601,message:'unknown method'}});return;}
  const query=request.params.arguments.query;
  if(query.includes('stdio-hang')){const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});log({descendant:child.pid});setInterval(()=>{},1000);return;}
  if(query.includes('stdio-malformed')){process.stdout.write('not-json\n');return;}
  if(query.includes('stdio-exit'))process.exit(7);
  if(query.includes('stdio-rpc-error')){send({id:request.id,error:{code:-32000,message:'fixture offline'}});return;}
  send({method:'notifications/message',params:{level:'info',data:'fixture notification'}});
  send({id:'unsupported-dialog',method:'elicitation/create',params:{}});
  await new Promise(resolve=>setTimeout(resolve,500));
  if(query.includes('stdio-auth-error')){send({id:request.id,result:{isError:true,content:[{type:'text',text:'fixture expired credentials'}]}});return;}
  send({id:request.id,result:{content:[{type:'text',text:'**夹具回答**：'+query},{type:'resource',resource:{uri:'https://example.org/evidence',text:'Synthetic evidence for this fixture.'}}]}});
});
