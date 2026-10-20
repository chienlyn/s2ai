// Offline OpenCode v2 spike. No child processes, network, model or CLI execution.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

function inspect(bytes, exitCode, expectedSession) {
  if (!Number.isInteger(exitCode)) throw Error('An observed process exit code is required');
  if (bytes.length > 8 * 1024 * 1024) throw Error('Capture exceeds 8 MiB');
  const input = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
  if (!input.endsWith('\n')) throw Error('Truncated JSONL capture');
  const rows = input.split(/\r?\n/).filter(Boolean).map(line => {
    if (Buffer.byteLength(line) > 2 * 1024 * 1024) throw Error('Record exceeds 2 MiB');
    return JSON.parse(line);
  });
  let sessionID, step, finalReason;
  const steps = [], toolErrors = [], completedTools = [];
  for (const row of rows) {
    if (row.type === 'error') throw Error('OpenCode reported an execution error; inspect private stderr/capture');
    if (!['step_start','text','reasoning','tool_use','step_finish'].includes(row.type)) throw Error('Unknown event: '+row.type);
    if (!Number.isFinite(row.timestamp) || typeof row.sessionID !== 'string' || !row.sessionID) throw Error('Invalid event envelope');
    sessionID ??= row.sessionID;
    if (row.sessionID !== sessionID || (expectedSession && sessionID !== expectedSession)) throw Error('Session mismatch');
    const p = row.part;
    if (!p || p.sessionID !== sessionID || typeof p.messageID !== 'string') throw Error('Invalid part identity');
    if (row.type === 'step_start') {
      step = {messageID:p.messageID,text:''}; steps.push(step); finalReason = undefined;
    } else if (row.type === 'tool_use') {
      if (!step || !['completed','error'].includes(p.state?.status)) throw Error('Invalid completed tool event');
      if (p.state.status === 'error') toolErrors.push(String(p.tool));
      else completedTools.push(String(p.tool));
    } else if (row.type === 'text') {
      if (!step || step.messageID !== p.messageID || typeof p.text !== 'string') throw Error('Invalid text event');
      // v2 may emit a final reconciliation suffix, even after step_finish.
      step.text += p.text;
    } else if (row.type === 'step_finish') {
      if (!step || p.messageID !== step.messageID) throw Error('Invalid step boundary');
      finalReason = p.reason;
    }
  }
  if (exitCode !== 0) throw Error('Run did not succeed: exit '+exitCode);
  if (!sessionID || !['stop','length'].includes(finalReason) || !step?.text.trim()) throw Error('No completed final text step');
  return {sessionID, answer:step.text, truncated:finalReason === 'length', toolErrors, completedTools, steps:steps.length};
}

function prepare(directory) {
  const home = process.env.USERPROFILE;
  const packagePath = path.join(process.env.APPDATA,'npm/node_modules/@opencode/cli/package.json');
  const pkg = JSON.parse(fs.readFileSync(packagePath,'utf8'));
  if (pkg.name !== '@opencode/cli' || pkg.version !== '2.0.32') throw Error('Recheck source contract for installed OpenCode version');
  const executable = path.resolve(path.dirname(packagePath),'bin/opencode.exe');
  const binaryHash = crypto.createHash('sha256').update(fs.readFileSync(executable)).digest('hex');
  const pi = JSON.parse(fs.readFileSync(path.join(home,'.pi/agent/models.json'),'utf8'));
  const provider = pi.providers?.magpie;
  const model = provider?.models?.find(m=>m.id === 'devin/swe-2');
  if (!model || !provider.baseUrl || provider.api !== 'openai-completions') throw Error('Expected Magpie Chat Completions configuration');
  const endpoint = new URL(provider.baseUrl);
  if (!['http:','https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw Error('Endpoint must not contain credentials or query parameters');
  const config = {
    model:'magpie/devin/swe-2', update:'disable', share:'disabled', snapshots:false,
    warming:false, instructions:[], skills:[], plugins:[],
    providers:{magpie:{name:'Magpie spike',env:[],package:'@ai-sdk/openai-compatible',
      settings:{baseURL:provider.baseUrl,apiKey:'{env:MAGPIE_API_KEY}'},
      models:{'devin/swe-2':{modelID:'devin/swe-2',name:'SWE-2',
        limit:{context:model.contextWindow,output:model.maxTokens}}}}},
    permissions:[{action:'*',resource:'*',effect:'deny'}],
    policies:[{action:'provider.use',resource:'*',effect:'deny'},
      {action:'provider.use',resource:'magpie',effect:'allow'},
      {action:'integration.use',resource:'*',effect:'deny'}]
  };
  const root = path.resolve(directory);
  const folders = ['config','data','cache','state','temp','home','program-data','work','roaming','local'];
  const configPath = path.join(root,'config/opencode.json');
  const catalogPath = path.join(root,'models.json');
  const environment = {
    OPENCODE_CONFIG:configPath, OPENCODE_CONFIG_DIR:path.dirname(configPath),
    XDG_CONFIG_HOME:path.join(root,'config'), XDG_DATA_HOME:path.join(root,'data'),
    XDG_CACHE_HOME:path.join(root,'cache'), XDG_STATE_HOME:path.join(root,'state'),
    TEMP:path.join(root,'temp'), TMP:path.join(root,'temp'),
    HOME:path.join(root,'home'), USERPROFILE:path.join(root,'home'),
    APPDATA:path.join(root,'roaming'), LOCALAPPDATA:path.join(root,'local'),
    ProgramData:path.join(root,'program-data'), OPENCODE_TEST_HOME:path.join(root,'home'),
    OPENCODE_CONFIG_PROJECT_DISABLE:'1', OPENCODE_DISABLE_CLAUDE_CODE:'1',
    OPENCODE_DISABLE_MODELS_FETCH:'1', OPENCODE_MODELS_PATH:catalogPath,
    OPENCODE_FILEWATCHER_DISABLE:'1', OPENCODE_DISABLE_FFF:'1',
    PWD:path.join(root,'work')
  };
  const manifest = {status:'OFFLINE_PREPARED_NOT_LIVE_VERIFIED',version:pkg.version,executable,binaryHash,
    cwd:path.join(root,'work'), environment,
    arguments:['run','--standalone','--format','json','--model',config.model],
    source:'https://github.com/anomalyco/opencode/tree/v2.0.32',
    credential:'Set MAGPIE_API_KEY privately in the human-run child environment; never save it here.',
    warning:'Path/config isolation is not an OS sandbox. Real runtime, SDK, networking, session and cleanup checks remain manual.'};
  // Check before writing anything; this template must never serialize the key.
  const written = JSON.stringify({config,manifest});
  if (provider.apiKey && written.includes(provider.apiKey)) throw Error('Unexpected credential serialization; no profile written');
  fs.mkdirSync(root); // Deliberately refuse overwriting any existing profile.
  for (const name of folders) fs.mkdirSync(path.join(root,name));
  fs.writeFileSync(configPath,JSON.stringify(config,null,2)+'\n');
  fs.writeFileSync(catalogPath,'{}\n');
  fs.writeFileSync(path.join(root,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');
  fs.writeFileSync(path.join(root,'work/prompt.txt'),'Remember the marker TC-7391. Reply briefly in Chinese and include that marker. Do not call tools.\n');
  fs.writeFileSync(path.join(root,'work/fixture.txt'),'Read-only acceptance marker: TC-7391\n');
  console.log(JSON.stringify({profile:root,version:pkg.version,model:config.model,credentialsCopied:false,liveVerified:false},null,2));
}

function selfTest() {
  const record = (type, part, sessionID='ses_fixture') => ({type,timestamp:1730000000123,sessionID,
    part:{id:'part_'+type,sessionID,messageID:'msg_a',...part}});
  const start = record('step_start',{type:'step-start'});
  const text = value => record('text',{type:'text',text:value,time:{start:1,end:2}});
  const finish = reason => record('step_finish',{type:'step-finish',reason,cost:0,tokens:{}});
  const tool = status => record('tool_use',{type:'tool',tool:'read',state:{status,input:{filePath:'fixture.txt'},error:status==='error'?'denied':undefined,output:'fixture'}});
  const encode = (events, eol='\n') => Buffer.from(events.map(e=>JSON.stringify(e)).join(eol)+eol);
  const multi = [start,text('计划不是最终回答'),tool('completed'),finish('tool-calls'),start,text('结论：'),finish('stop'),text('中文 "quoted" {{prompt}} & | $')];
  for (const eol of ['\n','\r\n']) {
    const result = inspect(encode(multi,eol),0);
    assert.equal(result.answer,'结论：中文 "quoted" {{prompt}} & | $');
    assert.equal(result.steps,2);assert.equal(result.sessionID,'ses_fixture');
    assert.deepEqual(result.completedTools,['read']);
  }
  assert.deepEqual(inspect(encode([start,tool('error'),text('无法读取，不能声称已核查'),finish('stop')]),0).toolErrors,['read']);
  assert.deepEqual(inspect(encode([start,tool('error'),text('denied'),finish('stop')]),0).completedTools,[]);
  assert.equal(inspect(encode([start,text('limited'),finish('length')]),0).truncated,true);
  const good = encode([start,text('final'),finish('stop')]);
  assert.throws(()=>inspect(good,130),/exit 130/);
  assert.throws(()=>inspect(good,1),/exit 1/);
  assert.throws(()=>inspect(good,undefined),/exit code/);
  assert.throws(()=>inspect(good,0,'ses_other'),/Session mismatch/);
  assert.throws(()=>inspect(good.subarray(0,-1),0),/Truncated/);
  assert.throws(()=>inspect(Buffer.from([0xff,0x0a]),0));
  assert.throws(()=>inspect(Buffer.from('not-json\n'),0));
  assert.throws(()=>inspect(encode([start,text('preview'),finish('tool-calls')]),0),/No completed/);
  assert.throws(()=>inspect(encode([start,text('preview'),{type:'error',sessionID:'',error:{type:'unknown',message:'auth failed'}}]),0),/execution error/);
  assert.throws(()=>inspect(encode([start,text('preview'),record('unknown',{})]),0),/Unknown event/);
  assert.throws(()=>inspect(encode([start,{...text('wrong'),sessionID:'other'}]),0),/Session mismatch/);
  assert.throws(()=>inspect(encode([record('step_start',{},''),text('wrong')]),0),/envelope/);
  assert.throws(()=>inspect(encode([start,text('x'.repeat(2*1024*1024))]),0),/Record exceeds/);
  assert.throws(()=>inspect(Buffer.alloc(8*1024*1024+1),0),/Capture exceeds/);
  console.log('PASS: source-derived v2 JSONL: LF/CRLF, intermediate steps, final suffix, tool errors, exit/cancel/error rejection, session mismatch, malformed/truncated UTF-8/JSON, size bounds. No CLI or model executed.');
}

try {
  const [command, file, code, expected] = process.argv.slice(2);
  if (command === '--self-test') selfTest();
  else if (command === '--prepare' && file) prepare(file);
  else if (command === '--inspect' && file && code !== undefined) {
    const result = inspect(fs.readFileSync(file),Number(code),expected);
    console.log(JSON.stringify({...result,answer:undefined,answerCharacters:result.answer.length},null,2));
  } else throw Error('Usage: node scripts/opencode-spike.cjs --self-test | --prepare NEW_DIRECTORY | --inspect CAPTURE_JSONL OBSERVED_EXIT_CODE [EXPECTED_SESSION_ID]');
} catch (error) { console.error(error.message); process.exitCode=1; }
