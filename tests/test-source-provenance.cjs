'use strict';
// No live source mutations, private keys, APPDATA, Cargo compilation or Tauri.
// Unit fixtures simulate only --build-info process transport, not the validators.
// Optional --exe-core/--exe-pro exercise real already-built Windows binaries too.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const root = path.resolve(__dirname, '..');
const scratch = path.resolve(process.env.TAURI_TEST_SCRATCH_ROOT || process.env.TAURI_TEST_ARTIFACT_DIR || path.join(root, '.amp/in'));
fs.mkdirSync(scratch, {recursive:true});
const temp = fs.mkdtempSync(path.join(scratch, 'source-provenance-'));
const runtimes = new Map(), originalSpawn = cp.spawnSync;
cp.spawnSync = function(program, args, options) {
  const runtime = runtimes.get(path.resolve(program));
  if (runtime && args?.length === 1 && args[0] === '--build-info') return {status:0, stdout:JSON.stringify(runtime()), stderr:''};
  return originalSpawn(program, args, options);
};
const p = require('../scripts/source-provenance.cjs');
cp.spawnSync = originalSpawn; // The imported helper retains this fixture-aware transport.
const cases = [];
function test(name, action) { action(); cases.push(name); }
function put(root, relative, value) { const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), {recursive:true}); fs.writeFileSync(file, value); return file; }
function git(root, args) { return cp.execFileSync('git', ['-C', root, ...args], {encoding:'utf8', windowsHide:true}); }
function init(root, pro = false) {
  fs.mkdirSync(root, {recursive:true}); git(root, ['init','--quiet']);
  put(root, '.gitignore', 'target/\ndist/\n.amp/\n*.key\n*.pem\n.userdata/\n');
  put(root, 'src-tauri/Cargo.toml', '[package]\nname = "fixture"\nversion = "0.5.1"\nedition = "2021"\n\n[dependencies]\n' + (pro ? 'select2ai-core = { package = "select2ai-tauri", path = "../../core/src-tauri" }\n' : ''));
  put(root, 'src-tauri/tauri.conf.json', JSON.stringify({version:'0.5.1',productName:pro?'Hupomnema':'s2ai'}));
  put(root, 'README.md', 'Reviewed source including docs\n');
  put(root, 'scripts/provenance-tool-input.cjs', '// wrapper/tool input\n');
  if (!pro) for (const name of p.CONTRACT_FILES) put(root, name, '// contract fixture ' + name + '\n');
  else put(root, 'license-public.json', JSON.stringify({schemaVersion:1,keyId:'fixture-public',publicKey:Buffer.alloc(32,7).toString('base64url')}));
  put(root, 'dist/app.js', '// frontend\n');
  put(root, 'dist/build-variant.json', JSON.stringify({schemaVersion:1,edition:pro?'pro':'core',productName:pro?'Hupomnema':'s2ai',features:pro?['pro']:[],assets:[{path:'app.js',sha256:p.hashFile(path.join(root,'dist/app.js'))}]}));
  git(root, ['add','.']);
  git(root, ['-c','user.name=Provenance Fixture','-c','user.email=fixture@invalid','commit','--quiet','-m','fixture']);
}
const core = path.join(temp,'core'), pro = path.join(temp,'pro');
function record() {
  const pin = {...p.sourceSnapshot(core), repository:'../core', contractHash:p.contractHash(core)};
  put(pro,'core-source.json',JSON.stringify(pin,null,2)+'\n'); return pin;
}
const coreContext = {coreRoot:core,assemblyRoot:core,edition:'core',buildProfile:'release',development:false};
const proContext = {...coreContext,assemblyRoot:pro,edition:'pro'};
function identity(context) { return {...p.inspectSources(context), frontendManifestSha256:p.frontendIdentity(context)}; }
function executable(name, value) {
  const file = path.join(temp,name+'.exe');
  fs.writeFileSync(file, 'MZ fixture SELECT2AI_BUILD_IDENTITY_V2_'+Buffer.from(JSON.stringify(value)).toString('hex')+'_END');
  runtimes.set(file, () => value); return file;
}
function mutate(root, file, value, action) {
  const target = path.join(root,file), existed = fs.existsSync(target), old = existed ? fs.readFileSync(target) : null;
  try { if (value === null) fs.unlinkSync(target); else put(root,file,value); action(); }
  finally {
    if (existed) fs.writeFileSync(target,old);
    else {
      // Node 24/Windows rmSync(force) can silently retain non-BMP paths;
      // unlinkSync reliably removes the exact temporary file and fails loudly.
      try { fs.unlinkSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      assert.equal(fs.existsSync(target),false,'Temporary mutation must be fully removed: '+file);
    }
  }
}
try {
  init(core); init(pro,true); record();
  const coreInfo = identity(coreContext), proInfo = identity(proContext);
  const coreExe = executable('core',coreInfo), proExe = executable('pro',proInfo);
  test('valid current executable is independently source/frontend verified', () => { assert.equal(p.verifyBinary({...coreContext,exe:coreExe}).exeSha256,p.hashFile(coreExe)); p.verifyBinary({...proContext,exe:proExe}); });
  test('single ordinal algorithm includes Unicode paths and ignores generated outputs', () => {
    const before = p.sourceSnapshot(core);
    mutate(core,'新增-😀.txt','unicode',()=>{ const after=p.sourceSnapshot(core); assert.notEqual(before.sourceSha256,after.sourceSha256); assert.equal(after.sourceSha256,p.hashRecords(after.files)); });
    put(core,'target/ignored.json','ignored'); put(core,'build-provenance.json','obsolete generated');
    const afterGenerated = p.sourceSnapshot(core);
    assert.deepEqual(afterGenerated.files, before.files, 'Ignored/generated outputs must not change the exact source file records');
    assert.equal(before.sourceSha256,afterGenerated.sourceSha256);
    fs.rmSync(path.join(core,'build-provenance.json'));
  });
  for (const [name,file,value] of [['edit','README.md','edited docs'],['new','new-source.rs','//new'],['delete','README.md',null],['tool','scripts/provenance-tool-input.cjs','//changed wrapper']]) {
    test('post-compile '+name+' rejects actual verifyBinary and mandatory pin validator',()=>mutate(core,file,value,()=>{
      assert.throws(()=>p.verifyBinary({...coreContext,exe:coreExe}),/Source\/build context changed/);
      assert.throws(()=>p.verifyBinary({...proContext,exe:proExe}),/Core source differs/);
      const out=path.join(pro,'target','rejected-start-'+name+'.json');
      const result=originalSpawn(process.execPath,[path.join(root,'scripts/source-provenance.cjs'),'build-start','--core-root',core,'--assembly-root',pro,'--edition','pro','--output',out],{encoding:'utf8',windowsHide:true});
      assert.notEqual(result.status,0); assert.match(result.stderr,/Core source differs/); assert.ok(!fs.existsSync(out));
    }));
  }
  test('old EXE cannot be blessed by a newly matched sidecar',()=>mutate(core,'README.md','new accepted docs',()=>{
    record(); const current=identity(proContext);
    put(pro,'target/fake-sidecar.json',JSON.stringify({identity:current,exeSha256:p.hashFile(proExe)}));
    assert.throws(()=>p.verifyBinary({...proContext,exe:proExe}),/Source\/build context changed/);
  }));
  record();
  test('core/pro executable contexts cannot be mixed',()=>assert.throws(()=>p.verifyBinary({...coreContext,exe:proExe}),/Source\/build context changed/));
  test('assembly source and license public key cannot be mixed',()=>{
    mutate(pro,'README.md','wrong assembly',()=>assert.throws(()=>p.verifyBinary({...proContext,exe:proExe}),/Source\/build context changed/));
    mutate(pro,'license-public.json',JSON.stringify({schemaVersion:1,keyId:'other',publicKey:Buffer.alloc(32,9).toString('base64url')}),()=>assert.throws(()=>p.verifyBinary({...proContext,exe:proExe}),/Source\/build context changed/));
  });
  test('edition product brand is mandatory in source, frontend and executable identities',()=>{
    assert.throws(()=>p.validateIdentity({...identity(coreContext),productName:'Hupomnema'}),/product brand/);
    mutate(pro,'src-tauri/tauri.conf.json',JSON.stringify({version:'0.5.1',productName:'Hupomnema Pro'}),()=>assert.throws(()=>p.inspectSources(proContext),/Product brand/));
    const frontend=JSON.parse(fs.readFileSync(path.join(pro,'dist/build-variant.json'),'utf8'));
    mutate(pro,'dist/build-variant.json',JSON.stringify({...frontend,productName:'s2ai'}),()=>assert.throws(()=>p.frontendIdentity(proContext),/product brand/));
  });
  test('frontend manifest and asset mismatches fail even with unchanged source',()=>{
    mutate(pro,'dist/build-variant.json',fs.readFileSync(path.join(pro,'dist/build-variant.json'),'utf8')+'\n',()=>assert.throws(()=>p.verifyBinary({...proContext,exe:proExe}),/frontend build manifest hash/));
    mutate(pro,'dist/app.js','stale frontend',()=>assert.throws(()=>p.verifyBinary({...proContext,exe:proExe}),/Frontend asset changed/));
  });
  test('pin schema/files/contract and pin edits are never silently accepted',()=>{
    const pin=JSON.parse(fs.readFileSync(path.join(pro,'core-source.json')));
    mutate(pro,'core-source.json',null,()=>assert.throws(()=>p.verifyBinary({...proContext,exe:proExe}),/pin is mandatory/));
    for (const bad of [{...pin,schemaVersion:1},{...pin,sourceHashAlgorithm:'sorted-file-json-sha256-v1'},{...pin,files:pin.files.slice(1)},{...pin,contractHash:'0'.repeat(64)}]) mutate(pro,'core-source.json',JSON.stringify(bad),()=>assert.throws(()=>p.verifyBinary({...proContext,exe:proExe}),/pin|pinned/i));
    mutate(pro,'core-source.json',JSON.stringify(pin,null,4)+'\n',()=>assert.throws(()=>p.verifyBinary({...proContext,exe:proExe}),/assemblySourceSha256/));
  });
  test('Cargo pre/post frontend interval rejects build-time source changes',()=>{
    const start=path.join(pro,'target/start.json'), out=path.join(pro,'target/identity.json');
    p.cli(['build-start','--core-root',core,'--assembly-root',pro,'--edition','pro','--output',start]);
    mutate(pro,'README.md','changed while compiling',()=>assert.throws(()=>p.cli(['build-finish','--core-root',core,'--assembly-root',pro,'--edition','pro','--start',start,'--output',out]),/Source\/build context changed/));
    assert.ok(!fs.existsSync(out));
  });
  test('post-rustc expectedStart catches changed-and-reembedded assembly',()=>{
    const start=p.inspectSources(proContext);
    mutate(pro,'README.md','post-start source',()=>{
      const changedExe=executable('changed-build',identity(proContext));
      assert.throws(()=>p.verifyBinary({...proContext,exe:changedExe,expectedStart:start}),/Source\/build context changed/);
    });
  });
  test('release development and debug builds cannot pass release identity',()=>{
    assert.throws(()=>p.inspectSources({...proContext,development:true}),/forbidden/);
    const debug=executable('debug',{...proInfo,buildProfile:'debug'});
    assert.throws(()=>p.verifyBinary({...proContext,exe:debug}),/buildProfile/);
    const dev=executable('dev',{...proInfo,development:true});
    assert.throws(()=>p.verifyBinary({...proContext,exe:dev}),/development/);
  });
  test('missing/duplicate/runtime-mismatched identity is rejected without trusting labels',()=>{
    const old=path.join(temp,'old.exe');fs.writeFileSync(old,'MZ SELECT2AI_EDITION_PRO');assert.throws(()=>p.readBinaryInfo(old),/missing/);
    const duplicate=path.join(temp,'duplicate.exe');fs.writeFileSync(duplicate,Buffer.concat([fs.readFileSync(coreExe),fs.readFileSync(proExe)]));assert.throws(()=>p.readBinaryInfo(duplicate),/ambiguous/);
    runtimes.set(proExe,()=>coreInfo);try{assert.throws(()=>p.readBinaryInfo(proExe),/runtime metadata differs/);}finally{runtimes.set(proExe,()=>proInfo);}
  });
  test('receipt is bound to exact EXE bytes, cannot authorize tampering or stale source',()=>{
    const receiptPath=path.join(pro,'target/release/build-receipt.json');
    const receipt=p.createReceipt({...proContext,exe:proExe,receiptPath});
    p.verifyReceipt({...proContext,exe:proExe,receiptPath});
    mutate(pro,'target/release/build-receipt.json',JSON.stringify({...receipt,exeSha256:'0'.repeat(64)}),()=>assert.throws(()=>p.verifyReceipt({...proContext,exe:proExe,receiptPath}),/receipt/));
    const original=fs.readFileSync(proExe);fs.appendFileSync(proExe,'different exact bytes');
    try{assert.throws(()=>p.verifyReceipt({...proContext,exe:proExe,receiptPath}),/receipt/);}finally{fs.writeFileSync(proExe,original);}
    mutate(pro,'README.md','post-receipt edit',()=>assert.throws(()=>p.verifyReceipt({...proContext,exe:proExe,receiptPath}),/Source\/build context changed/));
    assert.throws(()=>p.createReceipt({...proContext,exe:proExe,receiptPath:path.join(pro,'unsafe-receipt.json')}),/ignored target/);
  });
  test('receipt/build-start/build-finish refuse linked output/parents without changing source bytes',()=>{
    const readme=path.join(pro,'README.md'), original=fs.readFileSync(readme);
    const start=path.join(pro,'target/unlinked-start.json');
    p.cli(['build-start','--core-root',core,'--assembly-root',pro,'--edition','pro','--output',start]);
    const output=path.join(pro,'target/linked-output.json');
    const parent=path.join(pro,'target/linked-parent');
    const actions=target=>[
      ()=>p.createReceipt({...proContext,exe:proExe,receiptPath:target}),
      ()=>p.cli(['build-start','--core-root',core,'--assembly-root',pro,'--edition','pro','--output',target]),
      ()=>p.cli(['build-finish','--core-root',core,'--assembly-root',pro,'--edition','pro','--start',start,'--output',target]),
    ];
    // Hard links need no Windows developer-mode privilege and must not be
    // followed either; atomic replacement is not an excuse to accept them.
    fs.linkSync(readme,output);
    try { for(const action of actions(output)){assert.throws(action,/unlinked|Linked/);assert.deepEqual(fs.readFileSync(readme),original);} }
    finally { fs.rmSync(output,{force:true}); }
    // Directory junctions are supported without Windows symlink privilege.
    fs.symlinkSync(pro,parent,process.platform==='win32'?'junction':'dir');
    try { for(const action of actions(path.join(parent,'README.md'))){assert.throws(action,/Linked/);assert.deepEqual(fs.readFileSync(readme),original);} }
    finally { fs.unlinkSync(parent); }
    let linked=false;
    try { fs.symlinkSync(readme,output,'file');linked=true; }
    catch(error){if(process.platform!=='win32'||!['EPERM','EACCES'].includes(error.code))throw error;}
    if(linked)try{for(const action of actions(output)){assert.throws(action,/Linked/);assert.deepEqual(fs.readFileSync(readme),original);}}
    finally{fs.rmSync(output,{force:true});}
    assert.deepEqual(fs.readFileSync(readme),original);
  });
  test('Cargo and Tauri versions are cross-asserted',()=>mutate(core,'src-tauri/tauri.conf.json',JSON.stringify({version:'9.9.9'}),()=>assert.throws(()=>p.inspectSources(coreContext),/version authority/)));
  test('source sensitive paths are rejected before reading and ignored private paths stay unread',()=>{
    put(core,'.userdata/live.txt','not an input'); put(core,'ignored.key','not an input');
    assert.equal(p.sourceSnapshot(core).sourceSha256,coreInfo.coreSourceSha256);
    mutate(core,'private-key.json','never read secret',()=>assert.throws(()=>p.sourceSnapshot(core),/Forbidden sensitive/));
  });
  const args=process.argv.slice(2), actual=[];
  for(let index=0;index<args.length;index+=2){
    assert.ok(['--exe-core','--exe-pro'].includes(args[index])&&args[index+1],'Usage: test-source-provenance.cjs [--exe-core path] [--exe-pro path]');
    const exe=path.resolve(args[index+1]), edition=args[index].slice(6);
    // Use a fresh require in a separate process for real runtime metadata, never
    // the fixture-aware transport retained above.
    const result=originalSpawn(process.execPath,['-e','const p=require(process.argv[1]);console.log(JSON.stringify(p.readBinaryInfo(process.argv[2])))',path.join(root,'scripts/source-provenance.cjs'),exe],{encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stderr);const info=JSON.parse(result.stdout);assert.equal(info.edition,edition);actual.push({exe,identity:info,exeSha256:p.hashFile(exe)});
    const bytes=fs.readFileSync(exe), prefix=Buffer.from('SELECT2AI_BUILD_IDENTITY_V2_');let marker=bytes.indexOf(prefix);assert.ok(marker>=0);
    const broken=Buffer.from(bytes);while(marker>=0){broken[marker]=88;marker=broken.indexOf(prefix,marker+prefix.length);}const copy=path.join(temp,'invalid-real-'+edition+'.exe');fs.writeFileSync(copy,broken);
    assert.throws(()=>p.readBinaryInfo(copy),/missing/);
    // The real binary in a different temporary source context must fail, even
    // with a generated sidecar matching its actual exact hash and metadata.
    const context=edition==='core'?coreContext:proContext;
    put(pro,'target/real-'+edition+'-sidecar.json',JSON.stringify({identity:info,exeSha256:p.hashFile(exe)}));
    assert.throws(()=>p.verifyBinary({...context,exe}),/Source\/build context changed/);
  }
  const report={passed:true,unitRuntimeTransport:'simulated-only-for-temporary-executables',cases,actualExecutables:actual};
  const reportRoot=process.env.TAURI_TEST_ARTIFACT_DIR;
  if(reportRoot){fs.mkdirSync(reportRoot,{recursive:true});fs.writeFileSync(path.join(reportRoot,'source-provenance-result.json'),JSON.stringify(report,null,2)+'\n');}
  console.log('PASS: source provenance '+cases.length+' fixture cases, '+actual.length+' actual executables');
  console.log(JSON.stringify(report,null,2));
} finally { fs.rmSync(temp,{recursive:true,force:true,maxRetries:20,retryDelay:100}); }
